//! The WebView never gets a bearer token. Only the compiled-in HTTPS origin
//! receives credentials. A room wait never occupies the SoundCloud worker.
use super::{fail, reply};
use crate::account::{protect, replace_file};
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
use wry::RequestAsyncResponder;
use zeroize::Zeroizing;

const PREFIX: &str = "/api/social/";
const UNAVAILABLE: &str = "service_unavailable";
type Secret = Zeroizing<String>;
type AdminLease = Option<(Secret, Instant)>;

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
    member: Arc<Mutex<Option<Member>>>,
    actions: OnceLock<SyncSender<Job>>,
    waits: OnceLock<SyncSender<Job>>,
    inbox: OnceLock<SyncSender<Job>>,
}

// Only the account server may select the local OAuth session. Never use a
// nickname, a WebView-supplied path, or a previous standalone account.dat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Member {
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
            .ok_or(UNAVAILABLE)?;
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

fn login_file(origin: &str) -> &'static str {
    let local = Url::parse(origin).ok().is_some_and(|url| match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        Some(url::Host::Domain("localhost")) => true,
        _ => false,
    });
    if local {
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
        ("GET", "me" | "rooms/current", None) if request.body().is_empty() => Some(key.into()),
        ("GET", "rooms/current", Some(q)) if request.body().is_empty() => {
            let after = q.strip_prefix("after=")?.parse::<u64>().ok()?;
            Some(format!("rooms/current?after={after}&wait=18"))
        }
        (
            "POST",
            "registration-code" | "password-code" | "reset-password" | "register" | "login"
            | "logout" | "delete" | "unlink" | "rooms" | "rooms/join" | "rooms/leave"
            | "rooms/sync" | "vape/checkout" | "admin/unlock" | "admin/lock" | "admin/users"
            | "admin/edit" | "admin/history" | "profile/name" | "direct/inbox" | "direct/search"
            | "direct/history" | "direct/send" | "direct/read" | "direct/watch" | "direct/block",
            None,
        ) if !request.body().is_empty() => Some(key.into()),
        _ => None,
    }
}

impl Client {
    pub(super) fn open(directory: PathBuf) -> Self {
        Self(Arc::new(Pool {
            directory,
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
        let owner = if route.starts_with("direct/") || route == "profile/name" {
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
                    let Some(agent) = client() else { return };
                    // The catalog worker can sleep through logout and a new login
                    // of the very same user. Never reuse its in-memory OAuth state.
                    let mut generation = 0u64;
                    // Separate from the saved account session. A single timed wait
                    // clears a dormant lease even when no more commands arrive.
                    let mut admin: AdminLease = None;
                    loop {
                        let job = if let Some((_, end)) = &admin {
                            match rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
                                Ok(job) => job,
                                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                                    admin = None;
                                    continue;
                                }
                                Err(_) => break,
                            }
                        } else if let Ok(job) = rx.recv() {
                            job
                        } else {
                            break;
                        };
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
                        let result = run(
                            &agent,
                            &origin,
                            &path,
                            &job.route,
                            &job.body,
                            job.sc.as_ref().map(|(_, secret)| secret.as_str()),
                            &mut admin,
                        )
                        .and_then(|(code, mut data)| {
                            if inbox && !same_session() {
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

fn client() -> Option<Agent> {
    // A private test CA may be supplied at build time. Never disable verification
    // or add anything to Windows' machine-wide trust store.
    let roots = match option_env!("SOUNDWAVE_SOCIAL_CA_DER") {
        None => RootCerts::PlatformVerifier,
        Some(ca) => RootCerts::from([Certificate::from_der(&STANDARD.decode(ca).ok()?).to_owned()]),
    };
    Some(Agent::new_with_config(
        Agent::config_builder()
            .proxy(None)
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

fn valid_key(token: &str) -> bool {
    token.len() == 43
        && token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn load(path: &Path, origin: &str) -> Option<Secret> {
    let data = protect(&fs::read(path).ok()?, false).ok()?;
    let (to, token) = std::str::from_utf8(&data).ok()?.split_once('\n')?;
    (to == origin && valid_key(token)).then(|| Zeroizing::new(token.to_owned()))
}

fn save(path: &Path, origin: &str, token: &str) -> std::io::Result<()> {
    let data = Zeroizing::new(format!("{origin}\n{token}"));
    let encrypted = protect(data.as_bytes(), true)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    replace_file(path, &encrypted)
}

// Accept only the hosted cashier returned by our authenticated account server.
// The WebView supplies neither the browser URL nor the subscription outcome.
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
    agent: &Agent,
    origin: &str,
    path: &Path,
    route: &str,
    body: &[u8],
    sc: Option<&str>,
    admin: &mut AdminLease,
) -> Result<(u16, Value), &'static str> {
    if matches!(
        route,
        "logout" | "login" | "register" | "unlink" | "delete" | "admin/unlock"
    ) || admin
        .as_ref()
        .is_some_and(|(_, end)| *end <= Instant::now())
    {
        *admin = None;
    }
    let get = route == "me" || route.starts_with("rooms/current");
    let login = matches!(route, "register" | "login");
    let mut builder = Request::builder()
        .method(if get { "GET" } else { "POST" })
        .uri(format!("{origin}/v1/{route}"))
        .header("Accept", "application/json")
        .header("Content-Type", "application/json");
    if !login
        && !matches!(
            route,
            "registration-code" | "password-code" | "reset-password"
        )
    {
        let Some(key) = load(path, origin) else {
            if route == "me" {
                return Ok((200, json!({"user":null})));
            }
            return Ok((401, json!({"error":"unauthorized"})));
        };
        let auth = Zeroizing::new(format!("Bearer {}", key.as_str()));
        builder = builder.header("Authorization", auth.as_str());
    }
    if route == "link" {
        let token = sc
            .and_then(|v| v.strip_prefix("OAuth "))
            .ok_or("soundcloud_required")?;
        builder = builder.header("X-SoundCloud-Token", token);
    }
    if route.starts_with("admin/") && route != "admin/unlock" {
        let Some((key, _)) = admin.as_ref() else {
            return Ok((403, json!({"error":"admin_locked"})));
        };
        builder = builder.header("X-Soundwave-Admin", key.as_str());
        if route == "admin/lock" {
            *admin = None;
        }
    }
    let req = builder.body(body).map_err(|_| "invalid_request")?;
    let mut res = agent.run(req).map_err(|_| UNAVAILABLE)?;
    let status = res.status().as_u16();
    if !(200..300).contains(&status) && !(400..600).contains(&status) {
        return Err(UNAVAILABLE);
    }
    let mut value: Value = res
        .body_mut()
        .with_config()
        .limit(128 * 1024)
        .read_json()
        .map_err(|_| UNAVAILABLE)?;
    let obj = value.as_object_mut().ok_or(UNAVAILABLE)?;
    let key = obj.remove("token");
    // Never serialize a privileged credential to the WebView or to disk.
    let lease = obj.remove("adminToken");
    if route == "admin/unlock" && (200..300).contains(&status) {
        let Some(Value::String(proof)) = lease else {
            return Err(UNAVAILABLE);
        };
        let proof = Zeroizing::new(proof);
        let duration = obj
            .get("expiresAt")
            .and_then(Value::as_u64)
            .zip(obj.get("serverTime").and_then(Value::as_u64))
            .and_then(|(end, start)| end.checked_sub(start))
            .filter(|ms| (1..=600_000).contains(ms))
            .ok_or(UNAVAILABLE)?;
        if !valid_key(&proof) {
            return Err(UNAVAILABLE);
        }
        *admin = Some((proof, Instant::now() + Duration::from_millis(duration)));
    } else if matches!(
        obj.get("error").and_then(Value::as_str),
        Some("admin_locked" | "forbidden" | "unauthorized")
    ) || (route == "me"
        && (200..300).contains(&status)
        && obj
            .get("user")
            .and_then(|user| user.get("admin"))
            .and_then(Value::as_bool)
            != Some(true))
    {
        *admin = None;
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
    // Only the serialized actions queue can invalidate a login. Late replies to a
    // previous session's long poll must never delete a freshly saved session.
    if (matches!(route, "logout" | "delete") && (200..300).contains(&status))
        || (status == 401
            && !login
            && !route.starts_with("rooms/current?")
            && route != "direct/watch"
            && obj.get("error").and_then(Value::as_str) == Some("unauthorized"))
    {
        if let Err(err) = fs::remove_file(path) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err("storage_error");
            }
        }
    }
    Ok((status, value))
}

#[cfg(test)]
mod tests {
    use super::*;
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
        assert_eq!(
            post("registration-code").as_deref(),
            Some("registration-code")
        );
        assert!(post("registration-code?email=test").is_none());
        assert!(get("vape/checkout").is_none());
        assert!(post("vape/activate").is_none());
        assert!(post("admin/promote").is_none());
        assert!(post("admin/delete").is_none());
        for endpoint in [
            "password-code",
            "reset-password",
            "vape/checkout",
            "admin/unlock",
            "admin/lock",
            "admin/users",
            "admin/edit",
            "admin/history",
            "profile/name",
            "direct/inbox",
            "direct/search",
            "direct/history",
            "direct/send",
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
            "direct/send?to=123",
            "admin/messages",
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
    fn login_is_protected_and_bound_to_origin() {
        let path =
            std::env::temp_dir().join(format!("soundwave-social-{}.test", std::process::id()));
        let secret = "t".repeat(43);
        save(&path, "https://rooms.example", &secret).unwrap();
        assert_eq!(
            load(&path, "https://rooms.example").unwrap().as_str(),
            secret
        );
        assert!(load(&path, "https://other.example").is_none());
        assert!(!fs::read(&path)
            .unwrap()
            .windows(43)
            .any(|x| x == secret.as_bytes()));
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn admin_proof_stays_in_the_worker_and_is_only_sent_for_approved_actions() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;

        // Isolated fixture. The application still only accepts its compiled HTTPS origin.
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", socket.local_addr().unwrap());
        let path = std::env::temp_dir().join(format!("sw-access-{}.test", std::process::id()));
        save(&path, &origin, &"s".repeat(43)).unwrap();
        let before = fs::read(&path).unwrap();
        let server = std::thread::spawn(move || {
            let proof = "q".repeat(43);
            for (endpoint, privileged, result) in [
                (
                    "admin/unlock",
                    false,
                    json!({"adminToken":proof,"serverTime":1,"expiresAt":600001}),
                ),
                ("me", false, json!({"user":{"admin":true}})),
                ("admin/users", true, json!({"users":[]})),
                ("admin/lock", true, json!({"ok":true})),
                (
                    "admin/unlock",
                    false,
                    json!({"adminToken":proof,"serverTime":1,"expiresAt":600002}),
                ),
            ] {
                let (stream, _) = socket.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut input = BufReader::new(stream);
                let mut header = String::new();
                while !header.ends_with("\r\n\r\n") {
                    assert!(input.read_line(&mut header).unwrap() > 0 && header.len() < 4096);
                }
                assert!(header
                    .lines()
                    .next()
                    .unwrap()
                    .contains(&format!("/v1/{endpoint} ")));
                assert_eq!(header.contains(&proof), privileged);
                let mut body = vec![0; if endpoint == "me" { 0 } else { 2 }];
                input.read_exact(&mut body).unwrap();
                let payload = result.to_string();
                write!(input.get_mut(), "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",payload.len(),payload).unwrap();
            }
        });
        let agent = client().unwrap();
        let mut lease = None;
        let send = |route: &str, lease: &mut AdminLease| {
            let data: &[u8] = if route == "me" { b"" } else { b"{}" };
            run(&agent, &origin, &path, route, data, None, lease)
        };
        assert_eq!(send("admin/users", &mut lease).unwrap().0, 403);
        let (status, response) = send("admin/unlock", &mut lease).unwrap();
        assert_eq!(status, 200);
        assert_eq!(response, json!({"serverTime":1,"expiresAt":600001}));
        assert!(lease.is_some());
        assert_eq!(send("me", &mut lease).unwrap().0, 200);
        assert_eq!(send("admin/users", &mut lease).unwrap().0, 200);
        assert_eq!(send("admin/lock", &mut lease).unwrap().0, 200);
        assert!(lease.is_none());
        assert_eq!(send("admin/users", &mut lease).unwrap().0, 403);
        assert_eq!(send("admin/unlock", &mut lease).unwrap_err(), UNAVAILABLE);
        assert!(lease.is_none());
        lease = Some((Zeroizing::new("x".repeat(43)), Instant::now()));
        assert_eq!(send("admin/users", &mut lease).unwrap().0, 403);
        assert!(lease.is_none());
        server.join().unwrap();
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::remove_file(path).unwrap();
    }

    #[test]
    #[ignore = "requires isolated social-server on localhost with dedicated test CA"]
    fn local_tls_roundtrip() {
        let origin = "https://127.0.0.1:8790";
        assert_eq!(option_env!("SOUNDWAVE_SOCIAL_URL"), Some(origin));
        assert!(option_env!("SOUNDWAVE_SOCIAL_CA_DER").is_some());
        let agent = client().unwrap();
        let host = std::env::temp_dir().join(format!("sw-host-{}.test", std::process::id()));
        let guest = host.with_extension("guest.test");
        let mut bytes = [0u8; 24];
        getrandom::fill(&mut bytes).unwrap();
        let password = STANDARD.encode(bytes);
        let send = |path: &Path, route: &str, data: Value| {
            let body = if data.is_null() {
                Vec::new()
            } else {
                serde_json::to_vec(&data).unwrap()
            };
            let (code, data) = run(&agent, origin, path, route, &body, None, &mut None).unwrap();
            assert!((200..300).contains(&code), "{route} failed: {code}");
            assert!(data.get("token").is_none());
            data
        };
        let outbox =
            PathBuf::from(std::env::var_os("SOUNDWAVE_TEST_OUTBOX").expect("local mail fixture"));
        let valid_test_challenge = |challenge: &str| {
            challenge.len() == 32
                && challenge
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        };
        for (i, p) in [&host, &guest].iter().enumerate() {
            let username = ["TestHost", "TestGuest"][i];
            let email = format!("listener-{i}-{}@example.test", std::process::id());
            let receipt = send(p, "registration-code", json!({"email":email}));
            assert!(receipt.get("code").is_none());
            let challenge = receipt["challenge"].as_str().unwrap();
            assert!(valid_test_challenge(challenge));
            let path = outbox.join(challenge);
            let code = fs::read_to_string(&path).unwrap();
            fs::remove_file(path).unwrap();
            assert!(code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()));
            send(
                p,
                "register",
                json!({"email":email, "username":username, "password":password, "challenge":challenge, "code":code}),
            );
            send(p, "logout", json!({}));
            assert!(!p.exists());
            send(p, "login", json!({"email":email,"password":password}));
            assert!(send(p, "me", Value::Null)["user"]["id"].is_string());
        }
        // Exercise the same native HTTPS transport, saved per-user credential
        // and response size limit as the desktop. Do not contact SoundCloud.
        let recipients = send(&host, "direct/search", json!({"query":"testgu"}));
        let peer = &recipients["people"][0]["id"];
        assert!(peer.is_string());
        let watch = send(&guest, "direct/watch", json!({"cursor":""}));
        assert_eq!(watch["unread"], 0);
        let content = "🌊".repeat(1000);
        for index in 0..24 {
            let item = send(
                &host,
                "direct/send",
                json!({"peer":peer, "text":content, "nonce":format!("{index:032x}")}),
            );
            assert_eq!(item["message"]["text"], content);
        }
        let notice = send(&guest, "direct/watch", json!({"cursor":watch["cursor"]}));
        assert_eq!(notice["unread"], 24);
        let inbox = send(&guest, "direct/inbox", json!({"before":0}));
        let sender = &inbox["dialogs"][0]["peer"];
        assert_eq!(sender["username"], "TestHost");
        assert!(sender.get("soundcloud").is_none());
        let rows = send(
            &guest,
            "direct/history",
            json!({"peer":sender["id"],"before":0,"after":0}),
        );
        assert_eq!(rows["messages"].as_array().unwrap().len(), 24);
        assert_eq!(rows["messages"][23]["text"], content);
        let read = send(
            &guest,
            "direct/read",
            json!({"peer":sender["id"],"through":rows["messages"][23]["id"]}),
        );
        assert_eq!(read["unread"], 0);
        let start = send(&host, "rooms", json!({}));
        let joined = send(&guest, "rooms/join", json!({"code":start["room"]["code"]}));
        let track = json!({"urn":"soundcloud:tracks:1","title":"A","artist":"B"});
        send(
            &host,
            "rooms/sync",
            json!({"revision":joined["room"]["revision"],"playing":true,"positionMs":3500,"track":track}),
        );
        let updated = send(&guest, "rooms/current", Value::Null);
        assert_eq!(updated["room"]["track"], track);
        assert_eq!(updated["room"]["members"].as_array().unwrap().len(), 2);
        send(&host, "rooms/leave", json!({}));
        let failed = run(
            &agent,
            origin,
            &host,
            "delete",
            br#"{"password":"wrong-password"}"#,
            None,
            &mut None,
        )
        .unwrap();
        assert_eq!(failed.0, 401);
        assert!(send(&host, "me", Value::Null)["user"]["id"].is_string());
        assert!(send(&guest, "rooms/current", Value::Null)["room"].is_null());
        let email = format!("listener-0-{}@example.test", std::process::id());
        let recovery = host.with_extension("recover.test");
        let receipt = send(&recovery, "password-code", json!({"email":email}));
        let challenge = receipt["challenge"].as_str().unwrap();
        assert!(valid_test_challenge(challenge));
        let proof = outbox.join(challenge);
        for _ in 0..50 {
            if proof.is_file() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let code = fs::read_to_string(&proof).unwrap();
        fs::remove_file(proof).unwrap();
        let next = format!("{password}next");
        let result = send(
            &recovery,
            "reset-password",
            json!({"email":email, "challenge":challenge, "code":code, "password":next}),
        );
        assert_eq!(result, json!({"ok":true}));
        assert!(!recovery.exists());
        let revoked = run(&agent, origin, &host, "me", &[], None, &mut None).unwrap();
        assert_eq!(revoked.0, 401);
        assert!(!host.exists());
        send(&host, "login", json!({"email":email,"password":next}));
        send(&host, "delete", json!({"password":next}));
        let remaining = send(&guest, "direct/inbox", json!({"before":0}));
        assert_eq!(remaining["dialogs"], json!([]));
        send(&guest, "delete", json!({"password":password}));
        assert!(!host.exists() && !guest.exists());
    }
}
