//! The account API is distinct from SoundCloud. Only the transport changes.
//! The caller always owns the destination, the CA and the session namespace.
use super::{client, destination, Mode, UNAVAILABLE};
use crate::catalog::{proxy_for, Matcher};
use serde_json::{json, Value};
use std::{
    cell::Cell,
    time::{Duration, Instant},
};
use ureq::{
    http::{Method, Request, Response},
    Agent, Body, Error, Proxy,
};

const QUICK: Duration = Duration::from_millis(1800);
const CHECK: Duration = Duration::from_millis(3500);
const WINDOWS_WINDOW: Duration = Duration::from_secs(60);

pub(super) struct Channel {
    primary: Agent,
    windows: Option<Agent>,
    // Each worker is serial. No worker holds the settings lock during I/O.
    primary_ok: Cell<bool>,
    backup_until: Cell<Option<Instant>>,
}

fn transport_error(error: &Error) -> &'static str {
    match error {
        Error::NativeTls(_) | Error::Tls(_) => "service_tls",
        Error::Timeout(_) => "service_timeout",
        Error::ConnectProxyFailed(_) | Error::InvalidProxyUrl => "service_proxy",
        _ => UNAVAILABLE,
    }
}

fn disconnected(error: &Error) -> bool {
    matches!(
        error,
        Error::ConnectionFailed | Error::HostNotFound | Error::Io(_) | Error::Timeout(_)
    )
}

impl Channel {
    fn new(primary: Option<Proxy>, windows: Option<Proxy>) -> Option<Self> {
        Some(Self {
            primary: client(primary)?,
            windows: match windows {
                Some(p) => Some(client(Some(p))?),
                None => None,
            },
            primary_ok: Cell::new(false),
            backup_until: Cell::new(None),
        })
    }

    #[cfg(test)]
    pub(super) fn direct() -> Self {
        Self::new(None, None).unwrap()
    }

    pub(super) fn for_job<'a>(
        cache: &'a mut Option<Self>,
        mode: Mode,
        origin: &str,
    ) -> Option<&'a Self> {
        let mode = mode.account_mode();
        // Never send a developer's local fixture through a configured external proxy.
        let (primary, backup) = if super::local_origin(origin)
            || matches!(
                mode,
                Mode::Direct | Mode::Zapret | Mode::Relay | Mode::Gateway
            ) {
            (None, None)
        } else {
            let system = Matcher::from_system();
            let primary = mode.service_proxy(origin, &system);
            let backup = if mode == Mode::RelayBackup {
                proxy_for(origin, &system)
            } else {
                None
            };
            (primary, backup)
        };
        if cache.as_ref().is_none_or(|c| {
            c.primary.config().proxy() != primary.as_ref()
                || c.windows.as_ref().and_then(|a| a.config().proxy()) != backup.as_ref()
        }) {
            *cache = Self::new(primary, backup);
        }
        cache.as_ref()
    }

    fn use_backup(&self) -> bool {
        self.windows.is_some()
            && self
                .backup_until
                .get()
                .is_some_and(|until| until > Instant::now())
    }

    fn confirmed(&self, backup: bool) {
        self.primary_ok.set(!backup);
        if !backup {
            self.backup_until.set(None);
        } else if !self.use_backup() {
            self.backup_until.set(Some(Instant::now() + WINDOWS_WINDOW));
        }
    }

    /// Probe with an empty, unauthenticated GET. A failed check must never
    /// duplicate registration, credentials, account changes, messages or orders.
    fn health(agent: &Agent, origin: &str, budget: Duration) -> Result<(), Error> {
        let mut response = agent
            .get(format!("{origin}/health"))
            .header("Accept", "application/json")
            .config()
            .timeout_global(Some(budget))
            .timeout_connect(Some(budget))
            .build()
            .call()?;
        if response.status() != 200 {
            return Err(Error::StatusCode(response.status().as_u16()));
        }
        let value: Value = response.body_mut().with_config().limit(1024).read_json()?;
        if value.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(Error::StatusCode(502));
        }
        Ok(())
    }

    fn probe(&self, origin: &str) -> Result<bool, Error> {
        // Retry only transport failures, never HTTP denials, quota or trust
        // errors. A single-route retry stays on the explicitly chosen path.
        let backup = match Self::health(&self.primary, origin, QUICK) {
            Ok(()) => false,
            Err(error) if disconnected(&error) => {
                Self::health(
                    self.windows.as_ref().unwrap_or(&self.primary),
                    origin,
                    CHECK,
                )?;
                self.windows.is_some()
            }
            Err(error) => return Err(error),
        };
        self.confirmed(backup);
        Ok(backup)
    }

    pub(super) fn send(
        &self,
        origin: &str,
        request: Request<&[u8]>,
    ) -> Result<Response<Body>, &'static str> {
        let read = request.method() == Method::GET;
        let short = request.uri().path() == "/v1/me";
        if self.windows.is_some() && !read && !self.primary_ok.get() && !self.use_backup() {
            self.probe(origin).map_err(|e| transport_error(&e))?;
        }
        let backup = self.use_backup();
        let send = |via_windows: bool, retrying: bool, req| {
            let agent = if via_windows {
                self.windows.as_ref().unwrap()
            } else {
                &self.primary
            };
            let mut configured = agent.configure_request(req);
            if short {
                let budget = if read && !retrying && !via_windows {
                    QUICK
                } else {
                    Duration::from_secs(6)
                };
                configured = configured
                    .timeout_global(Some(budget))
                    .timeout_connect(Some(budget));
            }
            agent.run(configured.build())
        };
        // A fresh connection can also recover a short session read on a
        // single route. A POST is never replayed, even after a lost reply.
        let retry = (read && (short || self.windows.is_some())).then(|| request.clone());
        let mut used = backup;
        let response = match send(backup, false, request) {
            Err(error) if disconnected(&error) && retry.is_some() => {
                used = !backup && self.windows.is_some();
                send(used, true, retry.unwrap())
            }
            other => other,
        };
        match response {
            Ok(r) => {
                if r.status().is_success() {
                    self.confirmed(used);
                }
                Ok(r)
            }
            Err(e) => {
                self.primary_ok.set(false);
                self.backup_until.set(None);
                Err(transport_error(&e))
            }
        }
    }
}

pub(in crate::catalog) fn check_connection(mode: Mode) -> Value {
    let Some(origin) = option_env!("SOUNDWAVE_SOCIAL_URL").and_then(destination) else {
        return json!({"result":"error","message":"Сервер аккаунтов не настроен."});
    };
    let mut slot = None;
    let Some(channel) = Channel::for_job(&mut slot, mode, &origin) else {
        return json!({"result":"error","message":"Не удалось настроить проверку сертификата."});
    };
    let started = Instant::now();
    let result = channel.probe(&origin);
    let elapsed = started.elapsed().as_millis();
    let (state, message) = match result {
        Ok(true) => ("ok", "Есть связь через резерв Windows."),
        Ok(false) if mode == Mode::System && channel.primary.config().proxy().is_some() => {
            ("ok", "Есть связь через настройки Windows.")
        }
        Ok(false) if channel.primary.config().proxy().is_some() => {
            ("ok", "Есть связь через прокси.")
        }
        Ok(false) => ("ok", "Есть прямая связь."),
        Err(Error::StatusCode(429)) => ("limited", "Сервер ограничил проверку. Повтори позже."),
        Err(Error::StatusCode(_)) => ("error", "Сервер ответил с ошибкой. Повтори позже."),
        Err(Error::NativeTls(_) | Error::Tls(_)) => (
            "error",
            "Не удалось проверить защищённое соединение с сервером.",
        ),
        Err(_) if mode == Mode::System && channel.primary.config().proxy().is_some() => (
            "error",
            "Системный прокси Windows не отвечает. Проверь, запущена ли программа VPN, и повтори проверку.",
        ),
        Err(_) if channel.primary.config().proxy().is_some() => (
            "error",
            "Прокси не подключился к серверу аккаунтов. Проверь порт или оставь прокси только для SoundCloud.",
        ),
        Err(_) => (
            "error",
            "Нет связи с сервером аккаунтов. Проверь подключение к сети.",
        ),
    };
    // Offer a change only on a transport failure. A check never probes
    // account endpoints through an unapproved proxy or changes preferences.
    let offer = match result {
        Err(ref e) if disconnected(e) || matches!(e, Error::ConnectProxyFailed(_)) => match mode {
            Mode::Http { account: false, .. } | Mode::Socks5 { account: false, .. } => {
                Some("proxy")
            }
            Mode::Http { account: true, .. } | Mode::Socks5 { account: true, .. } => Some("direct"),
            Mode::Relay | Mode::Zapret | Mode::ZapretAuto | Mode::Direct
                if proxy_for(&origin, &Matcher::from_system()).is_some() =>
            {
                Some("windows")
            }
            _ => None,
        },
        _ => None,
    };
    json!({"result":state,"message":message,"ms":elapsed,"offer":offer})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    type Fixture = thread::JoinHandle<(Vec<String>, TcpListener)>;
    // Keep the listener alive until the client's response or error. This also
    // detects a stray retry that would otherwise just see a refused connection.
    fn observed_calls(server: Fixture) -> Vec<String> {
        let (calls, listener) = server.join().unwrap();
        assert!(
            matches!(listener.accept(),Err(e) if e.kind()==std::io::ErrorKind::WouldBlock),
            "unexpected extra request"
        );
        calls
    }

    fn fixture(replies: Vec<Option<(u16, &'static str)>>) -> (String, Fixture) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let handle = thread::spawn(move || {
            let mut observed = vec![];
            let deadline = Instant::now() + Duration::from_secs(3);
            for reply in replies {
                let mut stream = loop {
                    if let Ok((stream, _)) = listener.accept() {
                        break stream;
                    }
                    assert!(
                        Instant::now() < deadline,
                        "timed out waiting for expected request"
                    );
                    thread::sleep(Duration::from_millis(5));
                };
                // Winsock can inherit non-blocking mode on an accepted socket.
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut buffer = vec![];
                while !buffer.ends_with(b"\r\n\r\n") {
                    assert!(buffer.len() < 4096);
                    let mut byte = [0];
                    stream.read_exact(&mut byte).unwrap();
                    buffer.push(byte[0]);
                }
                observed.push(String::from_utf8(buffer).unwrap());
                if let Some((code, body)) = reply {
                    write!(stream, "HTTP/1.1 {code} Reply\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len()).unwrap();
                }
            }
            (observed, listener)
        });
        (url, handle)
    }

    fn dual() -> Channel {
        let mut channel = Channel::direct();
        channel.windows = Some(Agent::new_with_config(
            Agent::config_builder()
                .user_agent("fixture-backup")
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(2)))
                .proxy(None)
                .build(),
        ));
        channel
    }

    fn req(origin: &str, method: Method) -> Request<&'static [u8]> {
        Request::builder()
            .method(method)
            .uri(format!("{origin}/v1/me"))
            .body(&b""[..])
            .unwrap()
    }

    #[test]
    fn profile_read_recovers_once_after_a_dropped_connection() {
        let (origin, server) = fixture(vec![None, Some((200, "{}")), Some((200, "{}"))]);
        let channel = dual();
        for _ in 0..2 {
            assert_eq!(
                channel
                    .send(&origin, req(&origin, Method::GET))
                    .unwrap()
                    .status(),
                200
            );
            assert!(channel.use_backup());
        }
        let traffic = observed_calls(server);
        assert!(!traffic[0].contains("fixture-backup"));
        assert!(traffic[1..].iter().all(|r| r.contains("fixture-backup")));
    }

    #[test]
    fn single_route_recovers_health_and_profile_once_without_replaying_writes() {
        let (origin, server) = fixture(vec![
            None,
            Some((200, r#"{"ok":true}"#)),
            None,
            Some((200, "{}")),
            None,
        ]);
        let channel = Channel::direct();
        assert!(!channel.probe(&origin).unwrap());
        assert!(channel.send(&origin, req(&origin, Method::GET)).is_ok());
        assert!(channel.send(&origin, req(&origin, Method::POST)).is_err());
        let calls = observed_calls(server);
        assert_eq!(calls.len(), 5);
        assert!(calls[..2].iter().all(|s| s.starts_with("GET /health ")));
        assert!(calls[2..4].iter().all(|s| s.starts_with("GET /v1/me ")));
        assert!(calls[4].starts_with("POST /v1/me "));
    }

    #[test]
    fn account_http_errors_never_switch_routes() {
        for status in [401, 403, 429, 503] {
            let (origin, server) = fixture(vec![Some((status, "{}"))]);
            let channel = dual();
            assert_eq!(
                channel
                    .send(&origin, req(&origin, Method::GET))
                    .unwrap()
                    .status(),
                status
            );
            assert!(!channel.use_backup());
            assert_eq!(observed_calls(server).len(), 1);
        }
    }

    #[test]
    fn health_check_rejects_unexpected_responses_and_carries_no_session() {
        for reply in [
            (200, r#"{"ok":false}"#),
            (200, "<html>login</html>"),
            (302, "{}"),
            (429, "{}"),
        ] {
            let (origin, server) = fixture(vec![Some(reply)]);
            assert!(dual().probe(&origin).is_err());
            let calls = observed_calls(server);
            assert!(calls[0].starts_with("GET /health "));
            assert!(!calls[0].to_ascii_lowercase().contains("authorization"));
        }
    }

    #[test]
    fn posting_checks_health_but_never_replays_a_lost_response() {
        let (origin, server) = fixture(vec![Some((200, r#"{"ok":true}"#)), None]);
        let channel = dual();
        assert!(channel.send(&origin, req(&origin, Method::POST)).is_err());
        let calls = observed_calls(server);
        assert!(calls[0].starts_with("GET /health "));
        assert!(calls[1].starts_with("POST /v1/me "));
        assert!(!channel.use_backup());
    }
}
