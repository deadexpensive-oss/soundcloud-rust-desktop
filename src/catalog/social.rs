//! The NativeUi never gets a bearer token. Only the compiled-in HTTPS origin
//! receives credentials. A room wait never occupies the SoundCloud worker.
use super::{fail, network::Mode, reply};
use crate::account::{protect, replace_file};
use crate::desktop::RequestAsyncResponder;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        mpsc::{sync_channel, SyncSender},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use ureq::{
    http::Request,
    tls::{Certificate, RootCerts, TlsConfig, TlsProvider},
    Agent,
};
use url::Url;
use zeroize::Zeroizing;

mod connection;
mod secure;

pub(super) use connection::check_connection;

const PREFIX: &str = "/api/social/";
const UNAVAILABLE: &str = "service_unavailable";
type Secret = Zeroizing<String>;

struct Job {
    route: String,
    body: Zeroizing<Vec<u8>>,
    // Pin deferred private operations to the login that submitted them.
    owner: Option<Member>,
    sc: Option<(Member, Secret)>,
    responder: RequestAsyncResponder,
}

#[derive(Clone)]
pub(super) struct Client(Arc<Pool>);
struct Pool {
    directory: PathBuf,
    mode: Arc<Mutex<Mode>>,
    member: Arc<Mutex<Option<Member>>>,
    actions: OnceLock<SyncSender<Job>>,
    waits: OnceLock<SyncSender<Job>>,
    inbox: OnceLock<SyncSender<Job>>,
}

// Only the account server may select the local OAuth session. Never use a
// nickname, a NativeUi-supplied path, or a previous standalone account.dat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Member {
    id: String,
    namespace: String,
    generation: u64,
    pub(super) linked: Option<String>,
    premium_until: Option<Instant>,
}

impl Member {
    pub(super) fn premium(&self) -> bool {
        self.premium_until.is_some_and(|end| end > Instant::now())
    }

    pub(super) fn session(&self) -> (&str, u64) {
        (&self.namespace, self.generation)
    }

    pub(super) fn path(&self, directory: &Path) -> PathBuf {
        directory.join(format!("account-{}.dat", self.namespace))
    }

    fn from_response(
        origin: &str,
        user: &mut Value,
        generation: u64,
    ) -> Result<Option<Self>, &'static str> {
        if user.is_null() {
            return Ok(None);
        }
        let id = user["id"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 128)
            .ok_or(UNAVAILABLE)?
            .to_owned();
        let namespace = format!(
            "{:x}",
            Sha256::digest(format!("soundwave:account:v1:{origin}:{id}"))
        );
        let linked = if user["soundcloud"].is_null() {
            None
        } else {
            let profile = super::player_profile(&user["soundcloud"]);
            let scope = profile["waveScope"].as_str().ok_or(UNAVAILABLE)?.to_owned();
            user["soundcloud"]["waveScope"] = json!(scope);
            Some(scope)
        };
        let premium_until = user.get("vape").and_then(|plan| {
            let left = plan["until"]
                .as_u64()?
                .checked_sub(plan["serverTime"].as_u64()?)?;
            Instant::now().checked_add(Duration::from_millis(left))
        });
        Ok(Some(Self {
            id,
            namespace,
            generation,
            linked,
            premium_until,
        }))
    }
}

pub(super) fn required() -> bool {
    option_env!("SOUNDWAVE_SOCIAL_URL").is_some()
}

fn local_origin(origin: &str) -> bool {
    Url::parse(origin).ok().is_some_and(|url| match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        Some(url::Host::Domain("localhost")) => true,
        _ => false,
    })
}

fn login_file(origin: &str) -> &'static str {
    if local_origin(origin) {
        "soundwave-login.dat"
    } else {
        "soundwave-login-internet.dat"
    }
}

fn destination(value: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    (url.scheme() == "https"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then(|| url.origin().ascii_serialization())
}

fn route(request: &Request<Vec<u8>>) -> Option<String> {
    let key = request.uri().path().strip_prefix(PREFIX)?;
    if request.body().len() > 8192 {
        return None;
    }
    match (request.method().as_str(), key, request.uri().query()) {
        ("GET", "me" | "rooms/current" | "rooms/invite", None) if request.body().is_empty() => {
            Some(key.into())
        }
        ("GET", "rooms/current", Some(q)) if request.body().is_empty() => {
            let after = q.strip_prefix("after=")?.parse::<u64>().ok()?;
            Some(format!("rooms/current?after={after}&wait=18"))
        }
        (
            "POST",
            "registration-code" | "password-code" | "reset-password" | "register" | "login"
            | "logout" | "delete" | "unlink" | "rooms" | "rooms/join" | "rooms/leave"
            | "rooms/sync" | "rooms/visibility" | "rooms/kick" | "sessions/list"
            | "sessions/revoke" | "vape/checkout" | "profile/name" | "profile/avatar"
            | "direct/inbox" | "direct/search" | "direct/history" | "direct/send" | "direct/read"
            | "direct/watch" | "direct/block" | "direct/recipient" | "direct/friends"
            | "direct/friend" | "direct/setup" | "direct/export" | "direct/restore",
            None,
        ) if !request.body().is_empty() => Some(key.into()),
        _ => None,
    }
}

impl Client {
    pub(super) fn open(directory: PathBuf, mode: Arc<Mutex<Mode>>) -> Self {
        Self(Arc::new(Pool {
            directory,
            mode,
            member: Arc::new(Mutex::new(None)),
            actions: OnceLock::new(),
            waits: OnceLock::new(),
            inbox: OnceLock::new(),
        }))
    }

    pub(super) fn handle(&self, req: &Request<Vec<u8>>, responder: RequestAsyncResponder) {
        let Some(route) = route(req) else {
            fail(responder, 400, "invalid_request");
            return;
        };
        let owner = if route.starts_with("direct/")
            || route.starts_with("rooms/")
            || route.starts_with("sessions/")
            || matches!(route.as_str(), "profile/name" | "profile/avatar" | "rooms")
        {
            let Some(actor) = self.member() else {
                fail(responder, 401, "unauthorized");
                return;
            };
            Some(actor)
        } else {
            None
        };
        self.submit(Job {
            route,
            owner,
            body: Zeroizing::new(req.body().clone()),
            sc: None,
            responder,
        });
    }

    pub(super) fn member(&self) -> Option<Member> {
        self.0.member.lock().ok()?.clone()
    }

    pub(super) fn link(&self, owner: Member, header: Secret, responder: RequestAsyncResponder) {
        self.submit(Job {
            route: "link".into(),
            owner: None,
            body: Zeroizing::new(b"{}".to_vec()),
            sc: Some((owner, header)),
            responder,
        });
    }

    fn submit(&self, job: Job) {
        let Some(origin) = option_env!("SOUNDWAVE_SOCIAL_URL").and_then(destination) else {
            fail(job.responder, 503, "unconfigured");
            return;
        };
        // Room sync, inbox notifications and short requests never wait for
        // each other. Each long poll has just one slot for the next request.
        let inbox = job.route == "direct/watch";
        let wait = inbox || job.route.starts_with("rooms/current?");
        let queue = if inbox {
            &self.0.inbox
        } else if wait {
            &self.0.waits
        } else {
            &self.0.actions
        };
        let tx = queue.get_or_init(|| {
            let (tx, rx) = sync_channel::<Job>(if wait { 1 } else { 4 });
            let directory = self.0.directory.clone();
            let path = directory.join(login_file(&origin));
            let member = self.0.member.clone();
            let mode = self.0.mode.clone();
            let _ = std::thread::Builder::new()
                .name(
                    if inbox {
                        "inbox-wait"
                    } else if wait {
                        "room-wait"
                    } else {
                        "soundwave-account"
                    }
                    .into(),
                )
                .spawn(move || {
                    let mut connection = None;
                    // The catalog worker can sleep through logout and a new login
                    // of the very same user. Never reuse its in-memory OAuth state.
                    let mut generation = 0u64;
                    while let Ok(job) = rx.recv() {
                        let same_session = || {
                            job.owner.as_ref().is_none_or(|owner| {
                                member.lock().ok().is_some_and(|m| {
                                    m.as_ref()
                                        .is_some_and(|entry| entry.session() == owner.session())
                                })
                            })
                        };
                        if !same_session() {
                            fail(job.responder, 409, "account_changed");
                            continue;
                        }
                        if let Some((owner, _)) = &job.sc {
                            let same_owner = member.lock().ok().is_some_and(|m| {
                                m.as_ref().is_some_and(|entry| {
                                    entry.session() == owner.session() && entry.linked.is_none()
                                })
                            });
                            if !same_owner {
                                fail(job.responder, 409, "soundcloud_mismatch");
                                continue;
                            }
                        }
                        let selected = *mode.lock().unwrap();
                        let Some(agent) =
                            connection::Channel::for_job(&mut connection, selected, &origin)
                        else {
                            fail(job.responder, 503, "service_tls");
                            continue;
                        };
                        let result = if job.route == "rooms/invite" {
                            Ok((200, json!({"available": invitation_available()})))
                        } else if secure::local(&job.route) {
                            let Some(owner) = job.owner.as_ref() else {
                                fail(job.responder, 401, "unauthorized");
                                continue;
                            };
                            secure::dispatch(
                                &directory,
                                owner,
                                &job.route,
                                &job.body,
                                |route, body| run(agent, &origin, &path, route, body, None),
                            )
                        } else {
                            run(
                                agent,
                                &origin,
                                &path,
                                &job.route,
                                &job.body,
                                job.sc.as_ref().map(|(_, secret)| secret.as_str()),
                            )
                        }
                        .and_then(|(code, mut data)| {
                            if wait && !same_session() {
                                return Ok((409, json!({"error":"account_changed"})));
                            }
                            // Only the serialized actions queue can update the identity.
                            if !wait {
                                let mut current = member.lock().map_err(|_| UNAVAILABLE)?;
                                if (200..300).contains(&code) {
                                    if matches!(
                                        job.route.as_str(),
                                        "login" | "register" | "delete" | "logout" | "unlink"
                                    ) {
                                        generation = generation.wrapping_add(1);
                                    }
                                    if matches!(job.route.as_str(), "logout" | "delete" | "unlink")
                                    {
                                        if let Some(previous) = current.take() {
                                            let _ = fs::remove_file(previous.path(&directory));
                                            if job.route == "delete" {
                                                let _ = fs::remove_file(secure::path(
                                                    &directory, &previous,
                                                ));
                                            }
                                        }
                                    }
                                    if matches!(
                                        job.route.as_str(),
                                        "me" | "login" | "register" | "link" | "unlink"
                                    ) {
                                        *current = None;
                                        *current = Member::from_response(
                                            &origin,
                                            &mut data["user"],
                                            generation,
                                        )?;
                                    }
                                } else if code == 401 && data["error"] == "unauthorized" {
                                    generation = generation.wrapping_add(1);
                                    *current = None;
                                }
                            }
                            Ok((code, data))
                        });
                        match result {
                            Ok((code, data)) => reply(job.responder, code, data),
                            Err(error) => fail(job.responder, 503, error),
                        }
                    }
                });
            tx
        });
        if let Err(err) = tx.try_send(job) {
            let job = match err {
                std::sync::mpsc::TrySendError::Full(j)
                | std::sync::mpsc::TrySendError::Disconnected(j) => j,
            };
            fail(job.responder, 503, "busy");
        }
    }
}

// A weak handle, scoped to this player's profile. Network workers cannot
// keep a login alive, cache a credential or supply an arbitrary origin.
#[derive(Clone, Default)]
pub(super) struct CatalogAccess(std::sync::Weak<Pool>);

impl CatalogAccess {
    pub(super) fn available(&self) -> bool {
        self.0
            .upgrade()
            .is_some_and(|pool| pool.member.lock().is_ok_and(|member| member.is_some()))
    }

    pub(super) fn login(&self, origin: &str) -> Option<Secret> {
        let pool = self.0.upgrade()?;
        let owner = pool.member.lock().ok()?.clone()?;
        let expected = destination(option_env!("SOUNDWAVE_SOCIAL_URL")?)?;
        if expected != origin || local_origin(origin) {
            return None;
        }
        let path = pool.directory.join(login_file(origin));
        let key = load(&path, origin).ok()??;
        let current = pool.member.lock().ok()?;
        (current.as_ref()?.session() == owner.session()).then_some(key)
    }
}

pub(super) fn catalog_endpoint(
    ip: std::net::Ipv4Addr,
    port: u16,
) -> Option<(String, ureq::config::Config)> {
    // Use the very same pinned trust store and fixed service as login.
    // Never use the platform trust fallback for an authenticated CONNECT.
    option_env!("SOUNDWAVE_SOCIAL_CA_DER")?;
    let origin = destination(option_env!("SOUNDWAVE_SOCIAL_URL")?)?;
    if origin != format!("https://{ip}:{port}") || local_origin(&origin) {
        return None;
    }
    Some((origin, client(None)?.config().clone()))
}

impl Client {
    pub(super) fn catalog_access(&self) -> CatalogAccess {
        CatalogAccess(Arc::downgrade(&self.0))
    }
}

fn client(proxy: Option<ureq::Proxy>) -> Option<Agent> {
    // Keep the compiled trust roots on every transport. Never disable verification
    // or add anything to Windows' machine-wide trust store.
    let roots = match option_env!("SOUNDWAVE_SOCIAL_CA_DER") {
        None => RootCerts::PlatformVerifier,
        Some(ca) => RootCerts::from([Certificate::from_der(&STANDARD.decode(ca).ok()?).to_owned()]),
    };
    Some(Agent::new_with_config(
        Agent::config_builder()
            .proxy(proxy)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(26)))
            .timeout_connect(Some(Duration::from_secs(6)))
            .tls_config(
                TlsConfig::builder()
                    .provider(TlsProvider::NativeTls)
                    .root_certs(roots)
                    .build(),
            )
            .build(),
    ))
}

// Only when someone selects "Copy link". This is a separate, public TLS
// connection. No session headers, fragment, cookies or private CA are used.
fn invitation_available() -> bool {
    let page = crate::links::room_page();
    if page.is_empty() {
        return false;
    }
    // Test the same system connection a browser uses for the public page.
    super::agent_for(page, &super::Matcher::from_system())
        .get(page)
        .config()
        .timeout_global(Some(Duration::from_millis(2200)))
        .build()
        .call()
        .is_ok_and(|mut reply| {
            reply.status() == 200
                && reply
                    .body_mut()
                    .with_config()
                    .limit(16384)
                    .read_to_string()
                    .is_ok_and(|html| {
                        html.contains(r#"<meta name="soundwave-invite" content="1">"#)
                    })
        })
}

fn valid_key(token: &str) -> bool {
    token.len() == 43
        && token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

// A temporarily unreadable Windows vault is distinct from a signed-out
// account. Don't send the UI down the new-registration path on an I/O error.
fn load(path: &Path, origin: &str) -> Result<Option<Secret>, &'static str> {
    let Some(encrypted) = crate::account::read_vault(path).map_err(|_| "login_locked")? else {
        return Ok(None);
    };
    let data = protect(&encrypted, false).map_err(|_| "login_locked")?;
    let (to, token) = std::str::from_utf8(&data)
        .ok()
        .and_then(|v| v.split_once('\n'))
        .ok_or("login_locked")?;
    if to != origin {
        return Ok(None);
    }
    if !valid_key(token) {
        return Err("login_locked");
    }
    Ok(Some(Zeroizing::new(token.to_owned())))
}

// Only an explicit sign-out/deletion or a definitive profile check may
// retire this login. A response to an earlier request cannot retire its replacement.
fn retire(
    path: &Path,
    origin: &str,
    used: &str,
    route: &str,
    status: u16,
    error: Option<&str>,
) -> Result<(), &'static str> {
    let logout = matches!(route, "logout" | "delete") && (200..300).contains(&status);
    let expired = route == "me" && status == 401 && error == Some("unauthorized");
    if (logout || expired) && load(path, origin)?.as_deref().map(String::as_str) == Some(used) {
        if let Err(e) = fs::remove_file(path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err("storage_error");
            }
        }
    }
    Ok(())
}

fn save(path: &Path, origin: &str, token: &str) -> std::io::Result<()> {
    let data = Zeroizing::new(format!("{origin}\n{token}"));
    let encrypted = protect(data.as_bytes(), true)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    crate::account::write_vault(path, &encrypted)
}

// Accept only the hosted cashier returned by our authenticated account server.
// The NativeUi supplies neither the browser URL nor the subscription outcome.
fn checkout_url(address: &str) -> bool {
    const BASE: &str = "https://auth.robokassa.ru/Merchant/Index.aspx?";
    if !address.starts_with(BASE)
        || address.len() > 2048
        || !address.bytes().all(|b| b.is_ascii_graphic())
        || address.contains(['#', '"', '\\'])
    {
        return false;
    }
    let Ok(url) = Url::parse(address) else {
        return false;
    };
    let mut keys = std::collections::HashSet::new();
    for (key, value) in url.query_pairs() {
        if value.is_empty() || !keys.insert(key.clone()) {
            return false;
        }
        let valid = match key.as_ref() {
            "OutSum" => value == "199.00",
            "InvId" => value.len() <= 15 && value.bytes().all(|b| b.is_ascii_digit()),
            "SignatureValue" => value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()),
            "Shp_order" => value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit()),
            "IsTest" => value == "1",
            "Description" | "MerchantLogin" | "Receipt" | "Encoding" | "Culture" => true,
            _ => false,
        };
        if !valid {
            return false;
        }
    }
    keys.len() == 9 + usize::from(keys.contains("IsTest"))
}

fn run(
    agent: &connection::Channel,
    origin: &str,
    path: &Path,
    route: &str,
    body: &[u8],
    sc: Option<&str>,
) -> Result<(u16, Value), &'static str> {
    // These are strictly local commands. Never post drafts or recovery codes,
    // even if the native dispatcher is bypassed by a future call site.
    if route.starts_with("admin/") {
        return Err("invalid_request");
    }
    if matches!(
        route,
        "direct/send" | "direct/export" | "direct/restore" | "direct/setup" | "rooms/invite"
    ) {
        return Err("invalid_request");
    }
    let get = route == "me" || route.starts_with("rooms/current");
    let login = matches!(route, "register" | "login");
    let mut builder = Request::builder()
        .method(if get { "GET" } else { "POST" })
        .uri(format!("{origin}/v1/{route}"))
        .header("X-Soundwave-Chat", "2")
        .header("X-Soundwave-Version", env!("CARGO_PKG_VERSION"))
        .header("X-Soundwave-Platform", std::env::consts::OS)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json");
    let mut credential = None;
    if !login
        && !matches!(
            route,
            "registration-code" | "password-code" | "reset-password"
        )
    {
        let Some(key) = load(path, origin)? else {
            if route == "me" {
                return Ok((200, json!({"user":null})));
            }
            return Ok((401, json!({"error":"unauthorized"})));
        };
        let auth = Zeroizing::new(format!("Bearer {}", key.as_str()));
        credential = Some(key);
        let mut header =
            ureq::http::HeaderValue::from_str(auth.as_str()).map_err(|_| UNAVAILABLE)?;
        header.set_sensitive(true);
        builder = builder.header("Authorization", header);
    }
    if route == "link" {
        let token = sc
            .and_then(|v| v.strip_prefix("OAuth "))
            .ok_or("soundcloud_required")?;
        let mut header =
            ureq::http::HeaderValue::from_str(token).map_err(|_| "soundcloud_required")?;
        header.set_sensitive(true);
        builder = builder.header("X-SoundCloud-Token", header);
    }
    let req = builder.body(body).map_err(|_| "invalid_request")?;
    let mut res = agent.send(origin, req)?;
    let status = res.status().as_u16();
    if !(200..300).contains(&status) && !(400..600).contains(&status) {
        return Err(UNAVAILABLE);
    }
    let mut value: Value = res
        .body_mut()
        .with_config()
        .limit(if matches!(route, "direct/history" | "direct/inbox") {
            192 * 1024
        } else {
            128 * 1024
        })
        .read_json()
        .map_err(|_| UNAVAILABLE)?;
    let obj = value.as_object_mut().ok_or(UNAVAILABLE)?;
    let key = obj.remove("token");
    // Never serialize a privileged credential to the NativeUi or to disk.
    obj.remove("adminToken");
    if let Some(user) = obj.get_mut("user").and_then(Value::as_object_mut) {
        user.remove("admin");
    }
    if route == "vape/checkout" && (200..300).contains(&status) {
        let address = obj
            .get("checkout")
            .and_then(Value::as_str)
            .filter(|s| checkout_url(s))
            .ok_or("invalid_checkout")?;
        if !crate::account::open_browser(address) {
            return Err("browser_failed");
        }
        return Ok((status, json!({"opened":true})));
    }
    if login && (200..300).contains(&status) {
        let Some(Value::String(key)) = key else {
            return Err(UNAVAILABLE);
        };
        let key = Zeroizing::new(key);
        if !valid_key(&key) || !obj.get("user").is_some_and(Value::is_object) {
            return Err(UNAVAILABLE);
        }
        save(path, origin, &key).map_err(|_| "storage_error")?;
    }
    if let Some(used) = credential {
        retire(
            path,
            origin,
            &used,
            route,
            status,
            obj.get("error").and_then(Value::as_str),
        )?;
    }
    Ok((status, value))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "explicit public HTTPS check, no account, token or room code"]
    fn public_invitation_page() {
        assert!(invitation_available());
    }

    #[test]
    fn addresses_and_commands_are_closed() {
        for value in [
            "http://localhost:8790",
            "https://u@evil.test/",
            "https://a.test/d",
            "https://a.test/?next=host",
            "file:///tmp/",
        ] {
            assert!(destination(value).is_none());
        }
        assert_eq!(
            destination("https://127.0.0.1:8790/").as_deref(),
            Some("https://127.0.0.1:8790")
        );
        let get = |q: &str| route(&Request::get(format!("{PREFIX}{q}")).body(vec![]).unwrap());
        for v in [
            "link",
            "logout",
            "registration-code",
            "password-code",
            "reset-password",
            "registration-code?email=test",
            "rooms/current?after=1&wait=999",
            "rooms/current?after=../",
            "rooms/invite?code=AB12CD34",
            "me?password=empty",
        ] {
            assert!(get(v).is_none());
        }
        let post = |q: &str| {
            route(
                &Request::post(format!("{PREFIX}{q}"))
                    .body(b"{}".to_vec())
                    .unwrap(),
            )
        };
        assert_eq!(get("rooms/invite").as_deref(), Some("rooms/invite"));
        assert!(post("rooms/invite").is_none());
        assert!(post("rooms/visibility?visibility=friends").is_none());
        assert_eq!(
            post("registration-code").as_deref(),
            Some("registration-code")
        );
        assert!(post("registration-code?email=test").is_none());
        assert!(get("vape/checkout").is_none());
        assert!(post("vape/activate").is_none());
        for endpoint in ["admin/", "admin/unknown", "restricted/unknown"] {
            assert!(get(endpoint).is_none());
            assert!(post(&format!("{endpoint}?extra")).is_none());
            assert!(post(endpoint).is_none());
        }
        for endpoint in [
            "rooms/visibility",
            "rooms/kick",
            "rooms/join",
            "sessions/list",
            "sessions/revoke",
            "password-code",
            "reset-password",
            "vape/checkout",
            "profile/name",
            "profile/avatar",
            "direct/inbox",
            "direct/search",
            "direct/recipient",
            "direct/friends",
            "direct/friend",
            "direct/history",
            "direct/send",
            "direct/setup",
            "direct/restore",
            "direct/export",
            "direct/read",
            "direct/watch",
            "direct/block",
        ] {
            assert!(get(endpoint).is_none());
            assert_eq!(post(endpoint).as_deref(), Some(endpoint));
            assert!(post(&format!("{endpoint}?email=test")).is_none());
        }
        assert_eq!(
            get("rooms/current?after=123").unwrap(),
            "rooms/current?after=123&wait=18"
        );
        for private in [
            "direct",
            "direct/other",
            "direct/identity",
            "direct/secure",
            "direct/prove",
            "direct/send?to=123",
            "profile/role",
        ] {
            assert!(post(private).is_none());
        }
    }
    #[test]
    fn icon_access_uses_the_verified_profile_clock() {
        let profile = |end: u64| {
            Member::from_response(
                "https://example.com",
                &mut json!({"id":"user","vape":{"until":end,"serverTime":123456}}),
                1,
            )
            .unwrap()
            .unwrap()
        };
        assert!(!profile(1000).premium());
        assert!(!profile(123456).premium());
        assert!(profile(3_000_000).premium());
        assert!(profile(253_402_214_400_000).premium());
    }
    #[test]
    fn checkout_is_limited_to_the_robokassa_payment_page() {
        let valid = format!(
            "https://auth.robokassa.ru/Merchant/Index.aspx?MerchantLogin=shop&OutSum=199.00&InvId=23&Description=test&Receipt=%257B%257D&Shp_order={}&Encoding=utf-8&Culture=ru&SignatureValue={}",
            "a".repeat(32), "b".repeat(64)
        );
        assert!(checkout_url(&valid));
        assert!(checkout_url(&format!("{valid}&IsTest=1")));
        for bad in [
            valid.replace("https:", "http:"),
            valid.replace(".ru/", ".ru@example.test/"),
            valid.replace(".ru/", ".ru.fake/"),
            valid.replace("Index.aspx", "redirect"),
            valid.replace("199.00", "999.00"),
            format!("{valid}&OutSum=199.00"),
            format!("{valid}&Recurring=true"),
            format!("{valid}#x"),
            format!("{valid}\0"),
        ] {
            assert!(!checkout_url(&bad));
        }
    }
    #[test]
    fn account_sessions_are_isolated_by_server_and_soundwave_id() {
        let directory = Path::new("test");
        let profile = |id: &str, origin: &str, linked: Value| {
            Member::from_response(
                origin,
                &mut json!({"id":id, "username":"same", "soundcloud":linked}),
                1,
            )
            .unwrap()
            .unwrap()
        };
        let host = "https://example.com";
        let first = profile("one", host, Value::Null);
        assert_ne!(first.path(directory), directory.join("account.dat"));
        assert_eq!(first.linked, None);
        let second = profile("two", host, Value::Null);
        assert_ne!(first.path(directory), second.path(directory));
        assert_ne!(
            first.path(directory),
            profile("one", "https://other.example", Value::Null).path(directory)
        );
        let mut user =
            json!({"id":"one","soundcloud":{"urn":"soundcloud:users:42","username":"SC"}});
        let linked = Member::from_response(host, &mut user, 1).unwrap().unwrap();
        let again = Member::from_response(host, &mut user, 2).unwrap().unwrap();
        let other_track_profile = profile("one", host, json!({"id":43, "username":"SC"}));
        let other_user = profile("two", host, json!({"id":42, "username":"SC"}));
        let can_read_stream = |member| super::super::streams::same_owner(Some(&linked), member);
        assert!(can_read_stream(Some(&linked)));
        assert!(!can_read_stream(None));
        assert!(!can_read_stream(Some(&first)));
        assert!(!can_read_stream(Some(&other_user)));
        assert!(!can_read_stream(Some(&other_track_profile)));
        assert!(!can_read_stream(Some(&again)));
        assert_eq!(first.session(), linked.session());
        assert_ne!(again.session(), linked.session());
        assert_eq!(again.path(directory), linked.path(directory));
        assert_eq!(first.path(directory), linked.path(directory));
        assert_eq!(
            linked.linked.unwrap(),
            super::super::player_profile(&json!({"id":42}))["waveScope"]
        );
        assert!(Member::from_response(
            host,
            &mut json!({"id":"user","soundcloud":{"username":"SC"}}),
            1
        )
        .is_err());
        assert!(Member::from_response(host, &mut Value::Null, 1)
            .unwrap()
            .is_none());
        assert_ne!(login_file(host), login_file("https://127.0.0.1:8790"));
        assert_eq!(login_file(host), "soundwave-login-internet.dat");
    }

    #[test]
    fn login_survives_storage_contention_and_stale_responses() {
        use std::os::windows::fs::OpenOptionsExt;
        let path = std::env::temp_dir().join(format!("sw-login-test-{}", std::process::id()));
        let origin = "https://accounts.example";
        let a = "a".repeat(43);
        let b = "b".repeat(43);
        save(&path, origin, &a).unwrap();
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        assert!(matches!(load(&path, origin), Err("login_locked")));
        drop(lock);
        for route in [
            "register",
            "login",
            "direct/inbox",
            "direct/watch",
            "rooms/current",
            "link",
            "password-code",
            "sessions/list",
        ] {
            retire(&path, origin, &a, route, 401, Some("unauthorized")).unwrap();
        }
        retire(&path, origin, &a, "me", 503, Some("unauthorized")).unwrap();
        retire(&path, origin, &a, "me", 401, Some("forbidden")).unwrap();
        assert!(load(&path, origin).unwrap().is_some());
        save(&path, origin, &b).unwrap();
        retire(&path, origin, &a, "me", 401, Some("unauthorized")).unwrap();
        retire(&path, origin, &a, "logout", 200, None).unwrap();
        assert!(load(&path, origin)
            .unwrap()
            .is_some_and(|v| v.as_str() == b));
        retire(&path, origin, &b, "me", 401, Some("unauthorized")).unwrap();
        assert!(load(&path, origin).unwrap().is_none());
    }
    #[test]
    fn login_is_protected_and_bound_to_origin() {
        let path =
            std::env::temp_dir().join(format!("soundwave-social-{}.test", std::process::id()));
        let secret = "t".repeat(43);
        save(&path, "https://rooms.example", &secret).unwrap();
        assert_eq!(
            load(&path, "https://rooms.example")
                .unwrap()
                .unwrap()
                .as_str(),
            secret
        );
        assert!(load(&path, "https://other.example").unwrap().is_none());
        assert!(!fs::read(&path)
            .unwrap()
            .windows(43)
            .any(|x| x == secret.as_bytes()));
        fs::remove_file(path).unwrap();
    }
}
