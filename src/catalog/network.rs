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

use hyper_util::client::proxy::matcher::Matcher;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use ureq::http::{Method, Response};
use url::Url;
use wry::{http::Request, RequestAsyncResponder};

use super::{fail, new_agent, proxy_for, reply, API};
mod artwork;
mod relay;
#[cfg(test)]
mod tests;

// Only an operator-supplied production host can receive an access token.
// Never trust a hostname from WebView, a runtime environment variable or the profile.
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
enum Mode {
    #[default]
    System,
    Direct,
    Zapret,
    Relay,
    RelayBackup,
    Gateway,
    Http {
        port: NonZeroU16,
    },
    Socks5 {
        port: NonZeroU16,
    },
}

impl Mode {
    fn is_relay(self) -> bool {
        matches!(self, Self::Relay | Self::RelayBackup)
    }

    fn parse(body: &[u8]) -> Option<Self> {
        if body.len() > 128 {
            return None;
        }
        let value: Value = serde_json::from_slice(body).ok()?;
        let mode: Self = serde_json::from_value(value.clone()).ok()?;
        (json!(mode) == value
            && (mode != Self::Gateway || gateway().is_some())
            && (!mode.is_relay() || relay::ip().is_some()))
        .then_some(mode)
    }

    fn stored(self) -> Value {
        if self.is_relay() {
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
            return (!mode.is_relay() && mode != Self::Gateway).then_some(mode);
        }
        let value: Value = serde_json::from_slice(body).ok()?;
        if relay::ip().is_some() {
            return [Self::Relay, Self::RelayBackup]
                .into_iter()
                .find(|candidate| value == candidate.stored());
        }
        (gateway().is_some() && value == Self::Gateway.stored()).then_some(Self::Gateway)
    }

    fn catalog_agent(self, proxy: Option<ureq::Proxy>) -> ureq::Agent {
        if self.is_relay() {
            return relay::client();
        }
        new_agent(proxy)
    }

    fn proxy(self, system: &Matcher) -> Option<ureq::Proxy> {
        let (scheme, port) = match self {
            Self::System => return proxy_for(API, system),
            Self::Direct | Self::Zapret | Self::Relay | Self::RelayBackup | Self::Gateway => {
                return None
            }
            Self::Http { port } => ("http", port),
            Self::Socks5 { port } => ("socks5h", port),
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
pub(crate) struct MediaRoute(Arc<Mutex<Mode>>);

impl MediaRoute {
    pub(crate) fn is_system(&self) -> bool {
        *self.0.lock().unwrap() == Mode::System
    }

    pub(crate) fn agent(&self) -> Option<ureq::Agent> {
        let mode = *self.0.lock().unwrap();
        if mode == Mode::System {
            return None;
        }
        Some(new_agent(mode.proxy(&Matcher::from_system())))
    }
}

pub(super) struct Settings {
    path: PathBuf,
    mode: Arc<Mutex<Mode>>,
    checking: Arc<AtomicBool>,
    images: OnceLock<artwork::Queue>,
}

impl Settings {
    pub(super) fn media_route(&self) -> MediaRoute {
        MediaRoute(self.mode.clone())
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
        *current = mode;
        Ok(())
    }

    pub(super) fn transport(&self, system: &Matcher) -> Transport {
        let active = *self.mode.lock().unwrap();
        Transport {
            mode: self.mode.clone(),
            active,
            agent: active.catalog_agent(active.proxy(system)),
            backup: (active == Mode::RelayBackup).then(|| relay::Backup::new(system)),
        }
    }

    pub(super) fn handle(&self, request: &Request<Vec<u8>>, responder: RequestAsyncResponder) {
        let route = request.uri().path();
        if route == "/api/network" && request.method() == "GET" {
            reply(
                responder,
                200,
                json!({"selected": *self.mode.lock().unwrap(), "gateway": gateway(), "relay": relay::ip().is_some()}),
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
        // A slow probe must never occupy the single playback / catalog queue.
        let busy = self.checking.clone();
        let launch = std::thread::Builder::new()
            .name("catalog-check".into())
            .spawn(move || {
                let (result, message) = check(mode);
                busy.store(false, Ordering::Release);
                reply(
                    responder,
                    200,
                    json!({"result": result, "message": message}),
                );
            });
        if launch.is_err() {
            self.checking.store(false, Ordering::Release);
        }
    }
}

pub(super) struct Transport {
    mode: Arc<Mutex<Mode>>,
    active: Mode,
    agent: ureq::Agent,
    backup: Option<relay::Backup>,
}

impl Transport {
    // Snapshot one mode per catalog operation, including all steps of a playlist edit.
    pub(super) fn refresh(&mut self, system: &Matcher) {
        let selected = *self.mode.lock().unwrap();
        let proxy = selected.proxy(system);
        if self.active != selected || self.agent.config().proxy() != proxy.as_ref() {
            self.active = selected;
            self.agent = selected.catalog_agent(proxy);
            self.backup = (selected == Mode::RelayBackup).then(|| relay::Backup::new(system));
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
            Err(_) if self.active.is_relay() => return Err(Issue::Gateway.into()),
            Err(_) if matches!(self.active, Mode::Http { .. } | Mode::Socks5 { .. }) => {
                return Err(Issue::Local.into())
            }
            other => other?,
        };
        validate_api_reply(response)
    }

    fn run(
        &self,
        req: ureq::http::Request<impl ureq::AsSendBody + Clone>,
        timeout: u64,
    ) -> Result<Response<ureq::Body>, ureq::Error> {
        let start = Instant::now();
        let budget = Duration::from_secs(timeout);
        let send = |agent: &ureq::Agent, request| {
            let remaining = budget.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                return Err(ureq::Error::Timeout(ureq::Timeout::Global));
            }
            let mut configured = agent
                .configure_request(request)
                .http_status_as_error(false)
                .timeout_global(Some(remaining));
            if self.active.is_relay() {
                configured =
                    configured.timeout_connect(Some(relay::CONNECT_TIMEOUT.min(remaining)));
            }
            agent.run(configured.build())
        };
        if let Some(backup) = &self.backup {
            if req.method() == Method::GET {
                return backup.get(&self.agent, |agent| send(agent, req.clone()));
            }
            // A write might already have reached the API. Never replay it.
            return send(backup.current(&self.agent), req);
        }
        send(&self.agent, req)
    }
}

fn validate_gateway_reply(
    response: Response<ureq::Body>,
) -> Result<Response<ureq::Body>, ureq::Error> {
    // Platform errors must never invalidate a user's session or skip their queue.
    if response.status() == 429 {
        return Err(ureq::Error::StatusCode(429));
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

fn validate_api_reply(
    mut response: Response<ureq::Body>,
) -> Result<Response<ureq::Body>, ureq::Error> {
    if response.status() == 403 && blocked(&mut response) {
        return Err(Issue::Network.into());
    }
    if response.status().is_client_error() || response.status().is_server_error() {
        return Err(ureq::Error::StatusCode(response.status().as_u16()));
    }
    Ok(response)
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
    Local,
    Gateway,
}

impl Issue {
    pub(super) fn describe(&self) -> (u16, &'static str) {
        match self {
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

fn zapret_running() -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };
    // Read names only when the user requests this check. Never start, install
    // or reconfigure any service or process.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = Process32FirstW(snapshot, &mut entry) != 0;
        while found {
            let name = entry
                .szExeFile
                .split(|&c| c == 0)
                .next()
                .unwrap_or_default();
            let name = String::from_utf16_lossy(name);
            if name.eq_ignore_ascii_case("winws.exe") || name.eq_ignore_ascii_case("winws2.exe") {
                break;
            }
            found = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        found
    }
}

fn check(mode: Mode) -> (&'static str, &'static str) {
    if mode == Mode::Zapret && !zapret_running() {
        return (
            "error",
            "Zapret не запущен. Запусти его и повтори проверку.",
        );
    }
    // No OAuth token, account, cookies, or stored client credentials in this request.
    let system = Matcher::from_system();
    let agent = mode.catalog_agent(mode.proxy(&system));
    let target = if mode == Mode::Gateway {
        let Some(base) = gateway() else {
            return ("error", Issue::Gateway.describe().1);
        };
        format!("{base}v1/check")
    } else {
        format!("{API}/me")
    };
    let mut via_windows = false;
    let start = Instant::now();
    let mut probe = |client: &ureq::Agent| {
        via_windows = !std::ptr::eq(client, &agent);
        let remaining = Duration::from_secs(6).saturating_sub(start.elapsed());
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
            req = req.timeout_connect(Some(relay::CONNECT_TIMEOUT.min(remaining)));
        }
        req.build().call()
    };
    let result = if mode == Mode::RelayBackup {
        relay::Backup::new(&system).get(&agent, probe)
    } else {
        probe(&agent)
    };
    match result {
        Ok(mut response) => match response.status().as_u16() {
            401 | 429 if via_windows => (
                "limited",
                "Сервер soundwave не ответил. Резерв через Windows доступен. Режим можно сохранить.",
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
            403 if blocked(&mut response) => (
                "error",
                "SoundCloud ограничил доступ к API из этой сети. Выбери другое подключение.",
            ),
            429 if mode != Mode::Gateway
                || response
                    .headers()
                    .get("X-Soundwave-Catalog")
                    .is_some_and(|h| h == "1") =>
            {
                (
                    "limited",
                    "Связь есть. SoundCloud ограничил проверку без входа. Режим можно сохранить и проверить в библиотеке.",
                )
            }
            _ => ("error", "Не удалось подтвердить доступ к API SoundCloud."),
        },
        Err(_) if mode.is_relay() || mode == Mode::Gateway => {
            ("error", Issue::Gateway.describe().1)
        }
        Err(_) if matches!(mode, Mode::Http { .. } | Mode::Socks5 { .. }) => {
            ("error", "Прокси не ответил. Проверьте тип и порт.")
        }
        Err(_) => ("error", "Нет соединения с API SoundCloud. Проверьте сеть."),
    }
}
