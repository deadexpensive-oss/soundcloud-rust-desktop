//! Select only the TCP destination. Host, SNI and certificate verification
//! continue to use api.soundcloud.com. No application request is sent to the
//! intermediary in plaintext. Never accept a destination from the WebView.
use std::{
    cell::Cell,
    net::{Ipv4Addr, SocketAddr},
    time::{Duration, Instant},
};
use ureq::{
    config::Config,
    http::Uri,
    unversioned::{
        resolver::{ResolvedSocketAddrs, Resolver},
        transport::{DefaultConnector, NextTimeout},
    },
    Agent, Error,
};

use super::super::request_config;
use super::{new_agent, Matcher, Mode};

pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_millis(2500);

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
        mut send: impl FnMut(&Agent) -> Result<ureq::http::Response<ureq::Body>, Error>,
    ) -> Result<ureq::http::Response<ureq::Body>, Error> {
        let backup_first = self.active();
        let first = if backup_first { &self.agent } else { primary };
        match send(first) {
            Err(Error::ConnectionFailed | Error::Io(_) | Error::Timeout(_)) => {}
            // Includes policy and rate-limit responses, certificate errors
            // and authentication failures. A different route cannot fix them.
            response => return response,
        }
        self.until.set(None);
        if backup_first {
            return send(primary);
        }
        let response = send(&self.agent)?;
        if response.status().is_success() || response.status().is_redirection() {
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

pub(super) fn client() -> Agent {
    Agent::with_parts(
        request_config(None),
        DefaultConnector::default(),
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
        let primary = client();
        let backup = Backup::new(&Matcher::builder().build());
        let mut routes = vec![];
        let result = backup.get(&primary, |agent| {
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
            .get(&primary, |agent| {
                count += 1;
                assert!(std::ptr::eq(agent, &primary));
                Ok(reply(200))
            })
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn never_retry_http_responses_or_tls_validation_errors() {
        let primary = client();
        let backup = Backup::new(&Matcher::builder().build());
        for status in [200, 302, 401, 403, 429, 451, 503] {
            let mut attempts = 0;
            let result = backup.get(&primary, |_| {
                attempts += 1;
                Ok(reply(status))
            });
            assert_eq!(result.unwrap().status(), status);
            assert_eq!(attempts, 1);
        }
        let mut attempts = 0;
        let result = backup.get(&primary, |_| {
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
        assert!(client().config().proxy().is_none());
        assert_eq!(client().config().max_redirects(), 0);
    }
}
