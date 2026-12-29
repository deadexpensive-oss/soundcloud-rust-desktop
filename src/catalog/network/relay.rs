//! Select only the TCP destination. Host, SNI and certificate verification
//! continue to use api.soundcloud.com. No application request is sent to the
//! intermediary in plaintext. Never accept a destination from the NativeUi.
use std::{
    cell::Cell,
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use ureq::{
    config::Config,
    http::Uri,
    unversioned::{
        resolver::{ResolvedSocketAddrs, Resolver},
        transport::NextTimeout,
    },
    Agent, Error,
};

mod ports;
use super::super::request_config;
use super::{new_agent, Matcher, Mode};

// The first TLS handshake can take longer than a warm request. Keep
// metadata within its original total budget and leave stream limits alone.
pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_millis(2500);
pub(super) const CATALOG_CONNECT: Duration = Duration::from_millis(3500);
pub(super) const CATALOG_FIRST: Duration = Duration::from_millis(3800);
// Leave room for the second path even with the four-second stream budget.
pub(super) const FIRST_CONNECT: Duration = Duration::from_millis(1500);
pub(super) const FIRST_RESPONSE: Duration = Duration::from_millis(2200);

struct CheckedRoute {
    at: Instant,
    proxy: Option<ureq::Proxy>,
}

/// Bridge the explicit settings or sign-in check and the catalog worker.
/// A recent check can only influence the next GET with explicit fallback enabled.
/// No URL, headers, account or response body are passed between the workers.
#[derive(Clone, Default)]
pub(super) struct Hint(Arc<Mutex<Option<CheckedRoute>>>);

impl Hint {
    pub(super) fn remember(&self, system: &Matcher) {
        *self.0.lock().unwrap() = Some(CheckedRoute {
            at: Instant::now(),
            proxy: Mode::System.proxy(system),
        });
    }

    pub(super) fn clear(&self) {
        *self.0.lock().unwrap() = None;
    }

    pub(super) fn take(&self, backup: &Backup) -> bool {
        self.0.lock().unwrap().take().is_some_and(|route| {
            route.at.elapsed() < Duration::from_secs(30)
                && route.proxy.as_ref() == backup.agent.config().proxy()
        })
    }
}

/// Opt-in for the Windows route. Keep the last working connection for one
/// minute after an outage, then try the relay on demand. No background polling.
pub(super) struct Backup {
    agent: Agent,
    until: Cell<Option<Instant>>,
}

impl Backup {
    pub(super) fn new(system: &Matcher) -> Self {
        Self {
            agent: new_agent(Mode::System.proxy(system)),
            until: Cell::new(None),
        }
    }

    pub(super) fn refresh(&mut self, system: &Matcher) {
        let proxy = Mode::System.proxy(system);
        if self.agent.config().proxy() != proxy.as_ref() {
            self.agent = new_agent(proxy);
            self.until.set(None);
        }
    }

    pub(super) fn active(&self) -> bool {
        self.until.get().is_some_and(|until| until > Instant::now())
    }

    pub(super) fn current<'a>(&'a self, primary: &'a Agent) -> &'a Agent {
        if self.active() {
            &self.agent
        } else {
            primary
        }
    }

    pub(super) fn get(
        &self,
        primary: &Agent,
        prefer_backup: bool,
        mut send: impl FnMut(&Agent) -> Result<ureq::http::Response<ureq::Body>, Error>,
    ) -> Result<ureq::http::Response<ureq::Body>, Error> {
        let active = self.active();
        let backup_first = active || prefer_backup;
        if !backup_first {
            match send(primary) {
                Err(Error::ConnectionFailed | Error::Io(_) | Error::Timeout(_)) => {}
                // Never retry HTTP responses or certificate errors on another path.
                other => return other,
            }
        }
        let response = match send(&self.agent) {
            Err(Error::ConnectionFailed | Error::Io(_) | Error::Timeout(_)) if backup_first => {
                self.until.set(None);
                return send(primary);
            }
            other => other?,
        };
        // A probe never switches writes. Confirm with a real read first.
        // Do not keep extending the minute on every catalog request.
        if !active && (response.status().is_success() || response.status().is_redirection()) {
            self.until
                .set(Some(Instant::now() + Duration::from_secs(60)));
        }
        Ok(response)
    }
}

fn public_ip(value: &str) -> Option<Ipv4Addr> {
    let addr: Ipv4Addr = value.parse().ok()?;
    let [a, b, c, _] = addr.octets();
    if addr.is_private()
        || addr.is_loopback()
        || addr.is_link_local()
        || addr.is_documentation()
        || a == 0
        || a >= 224
        || (a == 100 && (64..=127).contains(&b))
        || (a == 192 && matches!((b, c), (0, 0) | (88, 99)))
        || (a == 198 && matches!(b, 18 | 19))
    {
        return None;
    }
    Some(addr)
}

pub(super) fn ip() -> Option<Ipv4Addr> {
    option_env!("SOUNDWAVE_CATALOG_IP").and_then(public_ip)
}

#[derive(Debug)]
struct Destination(Option<Ipv4Addr>);

impl Destination {
    fn address(&self, uri: &Uri) -> Result<SocketAddr, Error> {
        if uri.scheme_str() != Some("https")
            || !matches!(
                uri.authority().map(|a| a.as_str()),
                Some("api.soundcloud.com" | "api.soundcloud.com:443")
            )
        {
            return Err(Error::HostNotFound);
        }
        let ip = self.0.ok_or(Error::HostNotFound)?;
        Ok(SocketAddr::new(ip.into(), 443))
    }
}

impl Resolver for Destination {
    fn resolve(&self, uri: &Uri, _: &Config, _: NextTimeout) -> Result<ResolvedSocketAddrs, Error> {
        let mut addresses = self.empty();
        addresses.push(self.address(uri)?);
        Ok(addresses)
    }
}

pub(super) fn client(access: &crate::catalog::social::CatalogAccess) -> Agent {
    Agent::with_parts(
        request_config(None),
        ports::CatalogConnector::with_access(access.clone()),
        Destination(ip()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(status: u16) -> ureq::http::Response<ureq::Body> {
        ureq::http::Response::builder()
            .status(status)
            .body(ureq::Body::builder().data(""))
            .unwrap()
    }

    #[test]
    fn backup_expires_and_returns_to_the_relay_on_demand() {
        let primary = client(&Default::default());
        let backup = Backup::new(&Matcher::builder().build());
        let mut routes = vec![];
        let result = backup.get(&primary, false, |agent| {
            let first = std::ptr::eq(agent, &primary);
            routes.push(first);
            if first {
                Err(Error::Timeout(ureq::Timeout::Connect))
            } else {
                Ok(reply(200))
            }
        });
        assert_eq!(result.unwrap().status(), 200);
        assert_eq!(routes, [true, false]);
        assert!(backup.active());
        assert!(std::ptr::eq(backup.current(&primary), &backup.agent));
        backup
            .until
            .set(Some(Instant::now() - Duration::from_secs(1)));
        assert!(std::ptr::eq(backup.current(&primary), &primary));
        let mut count = 0;
        backup
            .get(&primary, false, |agent| {
                count += 1;
                assert!(std::ptr::eq(agent, &primary));
                Ok(reply(200))
            })
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn anonymous_check_only_warms_the_next_real_read() {
        let system = Matcher::builder().build();
        let hint = Hint::default();
        let primary = client(&Default::default());
        let backup = Backup::new(&system);
        hint.remember(&system);
        // A write that arrives first must still use the original route.
        assert!(std::ptr::eq(backup.current(&primary), &primary));
        let mut routes = vec![];
        backup
            .get(&primary, hint.take(&backup), |agent| {
                routes.push(std::ptr::eq(agent, &primary));
                Ok(reply(200))
            })
            .unwrap();
        assert_eq!(routes, [false]);
        assert!(!hint.take(&backup));
        assert!(backup.active());
        let until = backup.until.get();
        backup
            .get(&primary, false, |agent| {
                assert!(!std::ptr::eq(agent, &primary));
                Ok(reply(200))
            })
            .unwrap();
        assert_eq!(until, backup.until.get());
        let mut calls = 0;
        backup
            .get(&primary, false, |agent| {
                calls += 1;
                if std::ptr::eq(agent, &primary) {
                    Ok(reply(200))
                } else {
                    Err(Error::ConnectionFailed)
                }
            })
            .unwrap();
        assert_eq!(calls, 2);
        assert!(!backup.active());
    }

    #[test]
    fn hint_expires_and_cannot_confirm_a_denied_or_changed_route() {
        let system = Matcher::builder().build();
        let hint = Hint::default();
        let primary = client(&Default::default());
        let mut backup = Backup::new(&system);
        hint.remember(&system);
        hint.0.lock().unwrap().as_mut().unwrap().at -= Duration::from_secs(31);
        assert!(!hint.take(&backup));
        for status in [401, 403, 429, 503] {
            let mut attempts = 0;
            hint.remember(&system);
            backup
                .get(&primary, hint.take(&backup), |agent| {
                    assert!(!std::ptr::eq(agent, &primary));
                    attempts += 1;
                    Ok(reply(status))
                })
                .unwrap();
            assert_eq!(attempts, 1);
            assert!(!backup.active());
        }
        hint.remember(&system);
        let changed = match backup.agent.config().proxy() {
            Some(_) => None,
            None => Some(ureq::Proxy::new("http://127.0.0.1:42").unwrap()),
        };
        backup.agent = new_agent(changed);
        assert!(!hint.take(&backup));
    }

    #[test]
    fn stalled_profile_does_not_spend_the_budget_before_fallback() {
        check_stalled_response(4);
    }

    #[test]
    fn stalled_catalog_still_reaches_windows_within_probe_budget() {
        check_stalled_response(12);
    }

    fn check_stalled_response(seconds: u64) {
        use super::super::{Transport, WindowsFallback};
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let peer = std::thread::spawn(move || {
            let mut stalled = None;
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                match listener.accept() {
                    Ok((socket, _)) if stalled.is_none() => stalled = Some(socket),
                    Ok((mut socket, _)) => {
                        // Winsock can inherit non-blocking mode from the listener.
                        socket.set_nonblocking(false).unwrap();
                        socket
                            .set_read_timeout(Some(Duration::from_secs(1)))
                            .unwrap();
                        let mut buf = [0; 1024];
                        let mut len = 0;
                        while !buf[..len].ends_with(b"\r\n\r\n") {
                            let read = socket.read(&mut buf[len..]).unwrap();
                            assert_ne!(read, 0);
                            len += read;
                        }
                        assert!(buf[..len].starts_with(b"GET /me "));
                        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                        return;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => panic!("Local fixture failed: {e}"),
                }
            }
            panic!("Backup was not attempted");
        });
        // Both agents stay on loopback. Only the server's first response stalls.
        let transport = Transport {
            access: Default::default(),
            mode: Arc::new(Mutex::new(Mode::RelayBackup)),
            active: Mode::RelayBackup,
            agent: new_agent(None),
            backup: Some(Backup {
                agent: new_agent(None),
                until: Cell::new(None),
            }),
            checked_backup: Hint::default(),
            zapret: Default::default(),
        };
        let request = ureq::http::Request::get(format!("http://{address}/me"))
            .body(())
            .unwrap();
        let result = transport.run(request, seconds);
        peer.join().unwrap();
        assert!(result
            .unwrap()
            .extensions()
            .get::<WindowsFallback>()
            .is_some());
        assert!(transport.backup.unwrap().active());
    }

    #[test]
    fn never_retry_http_responses_or_tls_validation_errors() {
        let primary = client(&Default::default());
        let backup = Backup::new(&Matcher::builder().build());
        for status in [200, 302, 401, 403, 429, 451, 503] {
            let mut attempts = 0;
            let result = backup.get(&primary, false, |_| {
                attempts += 1;
                Ok(reply(status))
            });
            assert_eq!(result.unwrap().status(), status);
            assert_eq!(attempts, 1);
        }
        let mut attempts = 0;
        let result = backup.get(&primary, false, |_| {
            attempts += 1;
            Err(Error::Tls("certificate validation failed"))
        });
        assert!(result.is_err());
        assert_eq!(attempts, 1);
        assert!(!backup.active());
    }

    #[test]
    fn only_a_public_build_address_is_accepted() {
        for input in [
            "0.0.0.0",
            "127.1.1.1",
            "10.1.2.3",
            "172.20.1.1",
            "192.168.1.1",
            "169.254.169.254",
            "192.0.2.1",
            "192.0.0.1",
            "100.64.13.1",
            "198.18.6.1",
            "224.1.2.3",
            "255.255.255.255",
            "[::1]",
            "name.example",
            "1.1.1.1:8080",
        ] {
            assert_eq!(public_ip(input), None);
        }
        assert!(public_ip("1.1.1.1").is_some());
    }

    #[test]
    fn transport_is_pinned_to_the_catalog_and_has_no_system_fallback() {
        let destination = Destination(Some(Ipv4Addr::new(192, 0, 2, 1)));
        for bad in [
            "http://api.soundcloud.com/",
            "https://api.soundcloud.com:444/",
            "https://api.soundcloud.com.other.example/",
            "https://other.example@api.soundcloud.com/",
            "https://i1.sndcdn.com/art.jpg",
            "https://secure.soundcloud.com/oauth/token",
        ] {
            assert!(destination.address(&bad.parse().unwrap()).is_err());
        }
        let uri = "https://api.soundcloud.com/me".parse().unwrap();
        assert_eq!(
            destination.address(&uri).unwrap(),
            "192.0.2.1:443".parse().unwrap()
        );
        assert!(Destination(None).address(&uri).is_err());
        assert!(client(&Default::default()).config().proxy().is_none());
        assert_eq!(client(&Default::default()).config().max_redirects(), 0);
    }
}
