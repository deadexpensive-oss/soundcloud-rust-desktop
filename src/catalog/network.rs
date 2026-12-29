//! Per-profile transport for the SoundCloud catalog. No listener or system proxy changes.
use std::{
    fs,
    io::{self, Read},
    num::NonZeroU16,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

use crate::desktop::RequestAsyncResponder;
use http::Request;
use hyper_util::client::proxy::matcher::Matcher;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use ureq::http::{Method, Response};
use url::Url;

use super::{fail, new_agent, proxy_for, reply, API};
mod artwork;
mod relay;
#[cfg(test)]
mod tests;
mod zapret;

// Only an operator-supplied production host can receive an access token.
// Never trust a hostname from NativeUi, a runtime environment variable or the profile.
fn valid_gateway(value: &str) -> bool {
    let Some(name) = value
        .strip_prefix("https://")
        .and_then(|v| v.strip_suffix(".deno.net/"))
    else {
        return false;
    };
    name.split('.').count() == 2
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

fn gateway() -> Option<&'static str> {
    if relay::ip().is_some() {
        return None;
    }
    static BASE: OnceLock<Option<&str>> = OnceLock::new();
    *BASE.get_or_init(|| option_env!("SOUNDWAVE_CATALOG_URL").filter(|base| valid_gateway(base)))
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Mode {
    #[default]
    System,
    Direct,
    Zapret,
    ZapretAuto,
    Relay,
    RelayBackup,
    Gateway,
    Http {
        port: NonZeroU16,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        account: bool,
    },
    Socks5 {
        port: NonZeroU16,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        account: bool,
    },
}

impl Mode {
    // Older local proxy selections only applied to SoundCloud. Some CONNECT
    // servers disallow other HTTPS ports. Keep the existing account route
    // unless the user explicitly requests both services.
    pub(super) fn account_mode(self) -> Self {
        match self {
            Self::ZapretAuto => Self::Direct,
            Self::Http { account: false, .. } | Self::Socks5 { account: false, .. } => Self::Direct,
            other => other,
        }
    }

    fn is_relay(self) -> bool {
        matches!(self, Self::Relay | Self::RelayBackup)
    }

    fn needs_relay(self) -> bool {
        self.is_relay() || self == Self::ZapretAuto
    }

    fn parse(body: &[u8]) -> Option<Self> {
        if body.len() > 128 {
            return None;
        }
        let value: Value = serde_json::from_slice(body).ok()?;
        let mode: Self = serde_json::from_value(value.clone()).ok()?;
        (json!(mode) == value
            && (mode != Self::Gateway || gateway().is_some())
            && (!mode.needs_relay() || relay::ip().is_some()))
        .then_some(mode)
    }

    pub(super) fn profile_check(body: &[u8]) -> Option<Self> {
        // This one-off action can only reach the real API over end-to-end TLS.
        // A catalog gateway that terminates TLS is not eligible.
        Self::parse(body).filter(|mode| *mode != Self::Gateway)
    }

    fn stored(self) -> Value {
        if self.needs_relay() {
            let mut selected = json!(self);
            selected["approved"] = json!(relay::ip());
            selected
        } else if self == Self::Gateway {
            json!({"mode":"gateway", "approved":gateway()})
        } else {
            json!(self)
        }
    }

    fn restore(body: &[u8]) -> Option<Self> {
        if let Some(mode) = Self::parse(body) {
            return (!mode.needs_relay() && mode != Self::Gateway).then_some(mode);
        }
        let value: Value = serde_json::from_slice(body).ok()?;
        if relay::ip().is_some() {
            return [Self::Relay, Self::RelayBackup, Self::ZapretAuto]
                .into_iter()
                .find(|candidate| value == candidate.stored());
        }
        (gateway().is_some() && value == Self::Gateway.stored()).then_some(Self::Gateway)
    }

    fn catalog_agent(
        self,
        proxy: Option<ureq::Proxy>,
        access: &super::social::CatalogAccess,
    ) -> ureq::Agent {
        if self.is_relay() {
            return relay::client(access);
        }
        new_agent(proxy)
    }

    // Login services have their own HTTPS destinations. Never pass their
    // messages through the catalog relay or the optional catalog gateway.
    pub(super) fn service_proxy(self, target: &str, system: &Matcher) -> Option<ureq::Proxy> {
        match self {
            Self::System => proxy_for(target, system),
            Self::Http { .. } | Self::Socks5 { .. } => self.proxy(system),
            Self::Relay
            | Self::RelayBackup
            | Self::Gateway
            | Self::Direct
            | Self::Zapret
            | Self::ZapretAuto => None,
        }
    }

    fn proxy(self, system: &Matcher) -> Option<ureq::Proxy> {
        let (scheme, port) = match self {
            Self::System => return proxy_for(API, system),
            Self::Direct
            | Self::Zapret
            | Self::ZapretAuto
            | Self::Relay
            | Self::RelayBackup
            | Self::Gateway => return None,
            Self::Http { port, .. } => ("http", port),
            Self::Socks5 { port, .. } => ("socks5h", port),
        };
        // The UI can select a port only. SOCKS5h and CONNECT resolve the remote hostname.
        Some(
            ureq::Proxy::new(&format!("{scheme}://127.0.0.1:{port}"))
                .expect("fixed protocol, IPv4 loopback and nonzero u16"),
        )
    }
}

// Snapshot the current route at track start. Neither a catalog host nor an
// OAuth header is used for fetching signed media or public artwork.
pub(crate) struct MediaRoute {
    mode: Arc<Mutex<Mode>>,
    pool: Option<(Mode, ureq::Agent)>,
}

impl MediaRoute {
    fn new(mode: Arc<Mutex<Mode>>) -> Self {
        Self { mode, pool: None }
    }

    pub(crate) fn is_system(&self) -> bool {
        *self.mode.lock().unwrap() == Mode::System
    }

    pub(crate) fn agent(&mut self) -> Option<ureq::Agent> {
        let mode = *self.mode.lock().unwrap();
        if mode == Mode::System {
            self.pool = None;
            return None;
        }
        // Clone the CDN-only connection pool across consecutive tracks on the
        // same route. Never reuse it across a proxy switch or for the catalog.
        if let Some((active, client)) = &self.pool {
            if *active == mode {
                return Some(client.clone());
            }
        }
        let client = new_agent(mode.proxy(&Matcher::from_system()));
        self.pool = Some((mode, client.clone()));
        Some(client)
    }
}

pub(super) struct Settings {
    pub(super) access: super::social::CatalogAccess,
    path: PathBuf,
    mode: Arc<Mutex<Mode>>,
    checking: Arc<AtomicBool>,
    checked_backup: relay::Hint,
    checked_zapret: zapret::Hint,
    images: OnceLock<artwork::Queue>,
}

impl Settings {
    pub(super) fn account_route(&self) -> Arc<Mutex<Mode>> {
        self.mode.clone()
    }

    pub(super) fn media_route(&self) -> MediaRoute {
        MediaRoute::new(self.mode.clone())
    }

    pub(super) fn open(directory: &Path) -> Self {
        let path = directory.join("soundcloud-network.json");
        let mode = fs::File::open(&path)
            .ok()
            .and_then(|f| {
                let mut data = Vec::new();
                f.take(256).read_to_end(&mut data).ok()?;
                Mode::restore(&data)
            })
            .unwrap_or_default();
        Self {
            path,
            mode: Arc::new(Mutex::new(mode)),
            checking: Arc::default(),
            checked_backup: relay::Hint::default(),
            access: Default::default(),
            checked_zapret: zapret::Hint::default(),
            images: OnceLock::new(),
        }
    }

    pub(super) fn artwork(&self, path: &str, responder: RequestAsyncResponder) {
        self.images
            .get_or_init(|| artwork::Queue::new(self.mode.clone()))
            .request(path, responder);
    }

    fn save(&self, mode: Mode) -> io::Result<()> {
        let mut current = self.mode.lock().unwrap();
        fs::create_dir_all(self.path.parent().unwrap())?;
        crate::account::replace_file(&self.path, &serde_json::to_vec(&mode.stored())?)?;
        if mode != Mode::RelayBackup {
            self.checked_backup.clear();
        }
        if mode != Mode::ZapretAuto {
            self.checked_zapret.clear();
        }
        *current = mode;
        Ok(())
    }

    pub(super) fn transport(&self, system: &Matcher) -> Transport {
        Transport::new(
            self.mode.clone(),
            self.checked_backup.clone(),
            self.checked_zapret.clone(),
            self.access.clone(),
            system,
        )
    }

    pub(super) fn handle(&self, request: &Request<Vec<u8>>, responder: RequestAsyncResponder) {
        let route = request.uri().path();
        if route == "/api/network" && request.method() == "GET" {
            // Only disclose whether Windows has a different API route to try.
            // Never send the endpoint or proxy credentials into the NativeUi.
            let selected = *self.mode.lock().unwrap();
            let windows_proxy =
                matches!(selected, Mode::Direct | Mode::Relay)
                    && proxy_for(API, &Matcher::from_system()).is_some();
            reply(
                responder,
                200,
                json!({"selected": selected, "gateway": gateway(), "relay": relay::ip().is_some(),
                    "windowsProxy": windows_proxy}),
            );
            return;
        }
        let Some(mode) = Mode::parse(request.body()).filter(|_| request.method() == "POST") else {
            fail(responder, 400, "Проверьте режим подключения и номер порта.");
            return;
        };
        if route == "/api/network" {
            match self.save(mode) {
                Ok(()) => reply(responder, 200, json!({"selected": mode})),
                Err(_) => fail(
                    responder,
                    500,
                    "Не удалось сохранить настройки подключения.",
                ),
            }
            return;
        }
        if self.checking.swap(true, Ordering::AcqRel) {
            fail(responder, 409, "Проверка уже идёт.");
            return;
        }
        // A change to the account checkbox does not change the catalog
        // route. In particular do not repeat a quota-limited SoundCloud call.
        let account_only = route == "/api/network/account";
        // A slow probe must never occupy the single playback / catalog queue.
        let busy = self.checking.clone();
        let checked_backup = self.checked_backup.clone();
        let checked_zapret = self.checked_zapret.clone();
        let access = self.access.clone();
        let launch = std::thread::Builder::new()
            .name("catalog-check".into())
            .spawn(move || {
                if account_only {
                    let account = super::social::check_connection(mode);
                    busy.store(false, Ordering::Release);
                    reply(responder, 200, json!({"account": account}));
                    return;
                }
                // Probe independently without any SoundCloud credentials.
                // Only the pinned soundwave fallback may require its own session.
                // The account check stays off the login and long-poll workers.
                let account = super::social::required().then(|| {
                    std::thread::Builder::new()
                        .name("account-check".into())
                        .spawn(move || super::social::check_connection(mode))
                });
                let ((result, message), offer_backup) = check(mode, &checked_backup, &checked_zapret, &access);
                let account = account.map(|worker| {
                    worker.ok().and_then(|job| job.join().ok()).unwrap_or_else(||
                        json!({"result":"error","message":"Не удалось проверить сервер soundwave."}))
                });
                busy.store(false, Ordering::Release);
                reply(
                    responder,
                    200,
                    json!({"result":result, "message":message, "account":account, "offerBackup":offer_backup}),
                );
            });
        if launch.is_err() {
            self.checking.store(false, Ordering::Release);
        }
    }
}

pub(super) struct Transport {
    access: super::social::CatalogAccess,
    mode: Arc<Mutex<Mode>>,
    active: Mode,
    agent: ureq::Agent,
    checked_backup: relay::Hint,
    backup: Option<relay::Backup>,
    zapret: zapret::Router,
}

impl Transport {
    // This hint is consumed only if the user subsequently enables RelayBackup
    // and Windows still points to the connection that answered /me.
    pub(super) fn reserve_checked(&self, system: &Matcher) {
        self.checked_backup.remember(system);
    }

    fn new(
        mode: Arc<Mutex<Mode>>,
        checked_backup: relay::Hint,
        checked_zapret: zapret::Hint,
        access: super::social::CatalogAccess,
        system: &Matcher,
    ) -> Self {
        let active = *mode.lock().unwrap();
        Self {
            mode,
            active,
            agent: active.catalog_agent(active.proxy(system), &access),
            checked_backup,
            backup: (active == Mode::RelayBackup).then(|| relay::Backup::new(system)),
            zapret: zapret::Router::new(checked_zapret, access.clone()),
            access,
        }
    }

    pub(super) fn mode(&self) -> Mode {
        self.active
    }
    // Snapshot one mode per catalog operation, including all steps of a playlist edit.
    pub(super) fn refresh(&mut self, system: &Matcher) {
        let selected = *self.mode.lock().unwrap();
        let proxy = selected.proxy(system);
        if self.active != selected || self.agent.config().proxy() != proxy.as_ref() {
            self.active = selected;
            self.agent = selected.catalog_agent(proxy, &self.access);
            self.backup = (selected == Mode::RelayBackup).then(|| relay::Backup::new(system));
            self.zapret.reset();
        } else if let Some(backup) = &mut self.backup {
            backup.refresh(system);
        }
    }

    pub(super) fn request(
        &self,
        method: Method,
        url: &str,
        auth: &str,
        body: Option<Value>,
    ) -> Result<Response<ureq::Body>, ureq::Error> {
        let target = Url::parse(url).map_err(|_| ureq::Error::StatusCode(400))?;
        if target.scheme() != "https"
            || target.host_str() != Some("api.soundcloud.com")
            || target.port().is_some()
            || !target.username().is_empty()
            || target.password().is_some()
            || target.fragment().is_some()
        {
            return Err(ureq::Error::StatusCode(400));
        }
        let timeout = if target.path().contains("/streams/") {
            4
        } else {
            12
        };
        if self.active == Mode::Gateway {
            let base = gateway().ok_or(Issue::Gateway)?;
            // Routing information, search terms and private links stay out of request URLs.
            let payload = json!({
                "method":method.as_str(), "resource":&target[url::Position::BeforePath..], "body":body
            });
            let req = ureq::http::Request::post(format!("{base}v1/catalog"))
                .header("Content-Type", "application/json")
                .header("Authorization", auth)
                .body(serde_json::to_vec(&payload)?)?;
            let response = self.run(req, timeout).map_err(|_| Issue::Gateway)?;
            return validate_gateway_reply(response);
        }
        let request = ureq::http::Request::builder()
            .method(method.clone())
            .uri(target.as_str())
            .header("Accept", "application/json")
            .header("Authorization", auth);
        let result = if let Some(value) = body {
            let req = request
                .header("Content-Type", "application/json")
                .body(serde_json::to_vec(&value)?)?;
            self.run(req, timeout)
        } else if method == Method::POST {
            self.run(request.body(&[] as &[u8])?, timeout)
        } else {
            self.run(request.body(())?, timeout)
        };
        let response = match result {
            Err(ureq::Error::NativeTls(_) | ureq::Error::Tls(_)) => return Err(Issue::Tls.into()),
            Err(_) if self.active.is_relay() => return Err(Issue::Gateway.into()),
            Err(_) if matches!(self.active, Mode::Http { .. } | Mode::Socks5 { .. }) => {
                return Err(Issue::Local.into())
            }
            Err(
                ureq::Error::Timeout(_)
                | ureq::Error::ConnectionFailed
                | ureq::Error::HostNotFound
                | ureq::Error::Io(_)
                | ureq::Error::ConnectProxyFailed(_)
                | ureq::Error::InvalidProxyUrl,
            ) => return Err(Issue::Offline.into()),
            other => other?,
        };
        let result = validate_api_reply(response);
        // The user may have changed networks since the last public probe.
        // Re-evaluate on the next operation, never repeat a signed denial.
        if self.active == Mode::ZapretAuto
            && matches!(&result, Err(ureq::Error::Other(error))
            if matches!(error.downcast_ref::<Issue>(), Some(Issue::Network)))
        {
            self.zapret.invalidate();
        }
        result
    }

    fn run(
        &self,
        req: ureq::http::Request<impl ureq::AsSendBody + Clone>,
        timeout: u64,
    ) -> Result<Response<ureq::Body>, ureq::Error> {
        if self.active == Mode::ZapretAuto {
            return self
                .zapret
                .run(&self.agent, req, Duration::from_secs(timeout));
        }
        let start = Instant::now();
        let read = req.method() == Method::GET;
        let profile = self.active.is_relay() && read && req.uri().path() == "/me";
        let failover = self.backup.is_some() && read;
        let budget = if profile && !failover {
            PROBE_BUDGET
        } else {
            Duration::from_secs(timeout)
        };
        let send = |agent: &ureq::Agent, request| {
            let first = failover && std::ptr::eq(agent, &self.agent);
            let limit = if first && timeout == 4 {
                relay::FIRST_RESPONSE
            } else if first && profile {
                relay::CATALOG_FIRST
            } else {
                budget
            };
            let remaining = budget.saturating_sub(start.elapsed()).min(limit);
            if remaining.is_zero() {
                return Err(ureq::Error::Timeout(ureq::Timeout::Global));
            }
            let mut configured = agent
                .configure_request(request)
                .http_status_as_error(false)
                .timeout_global(Some(remaining));
            if self.active.is_relay() {
                let connect = match (timeout == 4, first) {
                    (true, true) => relay::FIRST_CONNECT,
                    (true, false) => relay::CONNECT_TIMEOUT,
                    (false, _) => relay::CATALOG_CONNECT,
                };
                configured = configured.timeout_connect(Some(connect.min(remaining)));
                if first {
                    configured =
                        configured.timeout_recv_response(Some((budget / 2).min(remaining)));
                }
            }
            agent.run(configured.build())
        };
        if let Some(backup) = &self.backup {
            if read {
                return backup.get(&self.agent, self.checked_backup.take(backup), |agent| {
                    if std::ptr::eq(agent, &self.agent) {
                        return send(agent, req.clone());
                    }
                    let mut response = send(agent, req.clone())?;
                    response.extensions_mut().insert(WindowsFallback);
                    Ok(response)
                });
            }
            // A write might already have reached the API. Never replay it.
            return send(backup.current(&self.agent), req);
        }
        if profile {
            return relay_probe(|_| send(&self.agent, req.clone()));
        }
        send(&self.agent, req)
    }
}

fn validate_gateway_reply(
    response: Response<ureq::Body>,
) -> Result<Response<ureq::Body>, ureq::Error> {
    // Platform errors must never invalidate a user's session or skip their queue.
    if response.status() == 429 {
        return Err(rate_limit(&response));
    }
    if !response
        .headers()
        .get("X-Soundwave-Catalog")
        .is_some_and(|h| h == "1")
        || response.status().is_server_error()
    {
        return Err(Issue::Gateway.into());
    }
    validate_api_reply(response)
}

#[derive(Clone, Copy)]
struct WindowsFallback;

// Anonymous connectivity checks are never used to infer a user's quota.
fn retry_seconds(headers: &ureq::http::HeaderMap, now: u64) -> Option<u64> {
    let seconds = |name| {
        let value = headers.get(name)?.to_str().ok()?.trim();
        if !value.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        value.parse::<u64>().ok()
    };
    seconds("retry-after")
        .filter(|seconds| *seconds <= 86400)
        .or_else(|| seconds("x-ratelimit-reset")?.checked_sub(now))
        .filter(|seconds| *seconds <= 86400)
        .map(|seconds| seconds.max(1))
}

fn rate_limit(response: &Response<ureq::Body>) -> ureq::Error {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    if let Some(seconds) = retry_seconds(response.headers(), now) {
        return Issue::Limited(seconds).into();
    }
    ureq::Error::StatusCode(429)
}

pub(super) fn retry_after(error: &ureq::Error) -> Option<u64> {
    match error {
        ureq::Error::StatusCode(429) => Some(60),
        ureq::Error::Other(inner) => match inner.downcast_ref::<Issue>() {
            Some(Issue::Limited(seconds)) => Some(*seconds),
            _ => None,
        },
        _ => None,
    }
}

fn validate_api_reply(
    mut response: Response<ureq::Body>,
) -> Result<Response<ureq::Body>, ureq::Error> {
    if response.status() == 429 {
        return Err(rate_limit(&response));
    }
    if response.status() == 403 && blocked(&mut response) {
        if response.extensions().get::<WindowsFallback>().is_some() {
            return Err(Issue::BackupBlocked.into());
        }
        return Err(Issue::Network.into());
    }
    if response.status().is_client_error() || response.status().is_server_error() {
        return Err(ureq::Error::StatusCode(response.status().as_u16()));
    }
    Ok(response)
}

const PROBE_BUDGET: Duration = Duration::from_secs(6);

// A restart or a single dropped connection must not strand the user at sign-in.
// Retry a read-only probe on the same route at most once within its original budget.
// TLS errors, HTTP refusals, rate limits and writes never enter this retry path.
fn relay_probe(
    mut send: impl FnMut(Duration) -> Result<Response<ureq::Body>, ureq::Error>,
) -> Result<Response<ureq::Body>, ureq::Error> {
    let budget = PROBE_BUDGET;
    let start = Instant::now();
    match send(budget) {
        Err(ureq::Error::ConnectionFailed | ureq::Error::Io(_) | ureq::Error::Timeout(_))
            if start.elapsed() < budget - Duration::from_millis(500) =>
        {
            std::thread::sleep(Duration::from_millis(200));
            send(budget.saturating_sub(start.elapsed()))
        }
        result => result,
    }
}

impl Transport {
    pub(super) fn profile_using(
        &self,
        mode: Mode,
        header: &str,
        system: &Matcher,
    ) -> Result<(Value, bool), ureq::Error> {
        if mode == Mode::Gateway || (mode.needs_relay() && relay::ip().is_none()) {
            return Err(Issue::Gateway.into());
        }
        let temp = Transport::new(
            Arc::new(Mutex::new(mode)),
            relay::Hint::default(),
            self.zapret.hint.clone(),
            self.access.clone(),
            system,
        );
        let mut response = temp.request(Method::GET, &format!("{API}/me"), header, None)?;
        let backup = response.extensions().get::<WindowsFallback>().is_some()
            || response.extensions().get::<zapret::ViaRelay>().is_some();
        let profile = response
            .body_mut()
            .with_config()
            .limit(512 * 1024)
            .read_json()?;
        Ok((profile, backup))
    }
}

fn blocked(response: &mut Response<ureq::Body>) -> bool {
    let mut bytes = Vec::new();
    let _ = response
        .body_mut()
        .as_reader()
        .take(8192)
        .read_to_end(&mut bytes);
    bytes.make_ascii_lowercase();
    String::from_utf8_lossy(&bytes)
        .contains("distribution is configured to block access from your country")
}

#[derive(Debug)]
pub(super) enum Issue {
    Network,
    Offline,
    Tls,
    Broker,
    Limited(u64),
    BackupBlocked,
    Local,
    Gateway,
}

impl Issue {
    pub(super) fn describe(&self) -> (u16, &'static str) {
        match self {
            Self::Offline => (504, "Нет соединения с API SoundCloud. Проверь выбранный режим подключения."),
            Self::Tls => (502, "Не удалось установить защищённое соединение с SoundCloud. Проверь дату и время и настройки сети."),
            Self::Broker => (502, "Не удалось обновить вход в SoundCloud. Проверь подключение к серверу входа и повтори попытку."),
            Self::Limited(_) => (429, "SoundCloud временно ограничил запросы."),
            Self::BackupBlocked => (
                504,
                "Сервер soundwave не ответил, а SoundCloud ограничил подключение через Windows. Повтори проверку через минуту.",
            ),
            Self::Gateway => (
                504,
                "Сервер каталога недоступен. Проверьте подключение в настройках.",
            ),
            Self::Network => (
                451,
                "API SoundCloud недоступен в этой сети. Проверьте подключение в настройках.",
            ),
            Self::Local => (
                504,
                "Нет связи через локальный прокси. Проверьте его порт в настройках.",
            ),
        }
    }
}

impl std::fmt::Display for Issue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.describe().1)
    }
}
impl std::error::Error for Issue {}
impl From<Issue> for ureq::Error {
    fn from(issue: Issue) -> Self {
        ureq::Error::Other(Box::new(issue))
    }
}

fn check(
    mode: Mode,
    checked_backup: &relay::Hint,
    checked_zapret: &zapret::Hint,
    access: &super::social::CatalogAccess,
) -> ((&'static str, &'static str), bool) {
    checked_backup.clear();
    checked_zapret.clear();
    if mode == Mode::ZapretAuto {
        return (zapret::check(checked_zapret, access), false);
    }
    // A locally managed connection is judged by the actual response.
    // Process names say nothing about whether a particular host is reachable.
    // No OAuth token, account, cookies, or stored client credentials in this request.
    let system = Matcher::from_system();
    let agent = mode.catalog_agent(mode.proxy(&system), access);
    let target = if mode == Mode::Gateway {
        let Some(base) = gateway() else {
            return (("error", Issue::Gateway.describe().1), false);
        };
        format!("{base}v1/check")
    } else {
        format!("{API}/me")
    };
    let mut via_windows = false;
    let start = Instant::now();
    let mut probe = |client: &ureq::Agent| {
        via_windows = !std::ptr::eq(client, &agent);
        let mut remaining = PROBE_BUDGET.saturating_sub(start.elapsed());
        let first = mode == Mode::RelayBackup && !via_windows;
        if first {
            remaining = remaining.min(relay::CATALOG_FIRST);
        }
        if remaining.is_zero() {
            return Err(ureq::Error::Timeout(ureq::Timeout::Global));
        }
        let mut req = client
            .get(target.as_str())
            .header("Accept", "application/json")
            .config()
            .timeout_global(Some(remaining))
            .http_status_as_error(false);
        if mode.is_relay() {
            req = req.timeout_connect(Some(relay::CATALOG_CONNECT.min(remaining)));
        }
        req.build().call()
    };
    let result = match mode {
        Mode::RelayBackup => relay::Backup::new(&system).get(&agent, false, probe),
        Mode::Relay => relay_probe(|_| probe(&agent)),
        _ => probe(&agent),
    };
    if via_windows
        && result
            .as_ref()
            .is_ok_and(|r| matches!(r.status().as_u16(), 401 | 429))
    {
        checked_backup.remember(&system);
    }
    let offer_backup = mode == Mode::Relay
        && matches!(
            &result,
            Err(ureq::Error::ConnectionFailed | ureq::Error::Io(_) | ureq::Error::Timeout(_))
        );
    (check_result(mode, via_windows, result), offer_backup)
}

fn check_result(
    mode: Mode,
    via_windows: bool,
    result: Result<Response<ureq::Body>, ureq::Error>,
) -> (&'static str, &'static str) {
    match result {
        Ok(mut response) => match response.status().as_u16() {
            401 if via_windows => (
                "ok",
                "Резерв через Windows работает. Плеер сам повторит подключение через soundwave.",
            ),
            429 if via_windows => (
                "limited",
                "Есть связь через Windows. SoundCloud ограничил проверку без входа (429).",
            ),
            401 if mode.is_relay() => (
                "ok",
                "Подключение через soundwave работает. Сертификат SoundCloud проверен.",
            ),
            401 if mode != Mode::Gateway => ("ok", "Есть соединение с API SoundCloud."),
            204 if mode == Mode::Gateway
                && response
                    .headers()
                    .get("X-Soundwave-Catalog")
                    .is_some_and(|h| h == "1") =>
            {
                ("ok", "Сервер подключился к API SoundCloud.")
            }
            403 if via_windows && blocked(&mut response) => ("error", Issue::BackupBlocked.describe().1),
            403 if via_windows => ("error", "Сервер soundwave не ответил, а SoundCloud отклонил проверку через Windows."),
            403 if mode.is_relay() && blocked(&mut response) => (
                "error",
                "Сервер soundwave доступен, но SoundCloud отклонил запрос из сети сервера.",
            ),
            403 if mode.is_relay() => ("error", "SoundCloud отклонил проверку через soundwave."),
            403 if mode == Mode::Zapret && blocked(&mut response) => (
                "error",
                "SoundCloud ограничил прямое подключение по региону (403). Zapret не меняет внешний IP.",
            ),
            403 if blocked(&mut response) => (
                "error",
                "SoundCloud ограничил доступ к API из этой сети. Выбери другое подключение.",
            ),
            429 if mode.is_relay() => (
                "limited",
                "Сервер soundwave доступен. SoundCloud ограничил проверку без входа (429).",
            ),
            429 if mode != Mode::Gateway
                || response
                    .headers()
                    .get("X-Soundwave-Catalog")
                    .is_some_and(|h| h == "1") =>
            {
                (
                    "limited",
                    "Связь есть. SoundCloud ограничил проверку без входа (429).",
                )
            }
            _ => ("error", "Не удалось подтвердить доступ к API SoundCloud."),
        },
        Err(ureq::Error::NativeTls(_) | ureq::Error::Tls(_)) => ("error", Issue::Tls.describe().1),
        Err(_) if via_windows => (
            "error",
            "Не удалось подключиться ни через soundwave, ни через Windows. Проверь сеть и повтори проверку.",
        ),
        Err(ureq::Error::Timeout(_)) if mode.is_relay() => (
            "error",
            "Сервер soundwave не ответил вовремя. Повтори проверку через минуту или выбери другое подключение.",
        ),
        Err(_) if mode.is_relay() || mode == Mode::Gateway => (
            "error",
            "Нет соединения с сервером каталога. Повтори проверку позже или выбери другое подключение.",
        ),
        Err(_) if matches!(mode, Mode::Http { .. } | Mode::Socks5 { .. }) => {
            ("error", "Прокси не ответил. Проверьте тип и порт.")
        }
        Err(_) => ("error", "Нет соединения с API SoundCloud. Проверьте сеть."),
    }
}
