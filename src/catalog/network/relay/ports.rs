//! Choose a route *before* writing the API request. Never re-send a
//! SoundCloud command. A route is only warm after the full API handshake.
use super::{Duration, Error, Instant, Mutex};
use ureq::unversioned::transport::{ConnectionDetails, Connector, DefaultConnector, Transport};
mod tunnel;

const ORIGIN: u16 = 443;
// A standalone build has no relay address. The distinct defaults are only
// labels for the offline routing tests and cannot select a destination.
const fn configured_port(setting: Option<&str>, offline: u16) -> u16 {
    if option_env!("SOUNDWAVE_CATALOG_IP").is_none() {
        return offline;
    }
    match setting {
        Some(text) => match u16::from_str_radix(text, 10) {
            Ok(value) if value != 0 && value != ORIGIN => value,
            _ => panic!("invalid catalog port"),
        },
        None => panic!("missing catalog port"),
    }
}
const MAIN: u16 = configured_port(option_env!("SOUNDWAVE_CATALOG_PORT"), 1);
const HTTPS: u16 = configured_port(option_env!("SOUNDWAVE_TUNNEL_PORT"), 2);
const _: () = assert!(MAIN != HTTPS);
const SECOND: u16 = ORIGIN;
const STICKY: Duration = Duration::from_secs(5 * 60);

// Only the last working port is shared between checks and catalog workers.
// No user data, account headers, or sockets in this cache.
static LAST_GOOD: Preference = Preference(Mutex::new(None));
struct Preference(Mutex<Option<(u16, Instant)>>);

impl Preference {
    fn open<T>(
        &self,
        budget: Duration,
        signed_in: bool,
        mut connect: impl FnMut(u16, Duration) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let start = Instant::now();
        let mut order = [MAIN, HTTPS, SECOND];
        let ports = if signed_in {
            &mut order[..]
        } else {
            order[1] = SECOND;
            &mut order[..2]
        };
        let warm = *self.0.lock().unwrap();
        if let Some((port, until)) = warm {
            if until > start {
                if let Some(i) = ports.iter().position(|p| *p == port) {
                    ports[..=i].rotate_right(1);
                }
            }
        }
        let count = ports.len();
        for (index, port) in ports.iter().copied().enumerate() {
            let left = budget.saturating_sub(start.elapsed());
            if left.is_zero() {
                return Err(Error::Timeout(ureq::Timeout::Connect));
            }
            let limit = match (index, count) {
                (0, 3) if port == HTTPS => (left * 3 / 5).min(Duration::from_millis(1900)),
                (0, 3) => (left / 3).min(Duration::from_millis(850)),
                (1, 3) => left - (left / 4).min(Duration::from_millis(500)),
                (0, 2) => (left / 2).min(Duration::from_millis(1100)),
                _ => left,
            };
            if limit.is_zero() {
                return Err(Error::Timeout(ureq::Timeout::Connect));
            }
            match connect(port, limit) {
                Ok(stream) => {
                    if index != 0 {
                        *self.0.lock().unwrap() =
                            (port != MAIN).then(|| (port, Instant::now() + STICKY));
                    }
                    return Ok(stream);
                }
                Err(Error::ConnectionFailed | Error::Io(_) | Error::Timeout(_))
                    if index + 1 < count => {}
                Err(error) => return Err(error),
            }
        }
        unreachable!()
    }
}

#[derive(Default)]
pub(super) struct CatalogConnector {
    direct: DefaultConnector,
    tunnel: tunnel::Tunnel,
}
impl std::fmt::Debug for CatalogConnector {
    fn fmt(&self, out: &mut std::fmt::Formatter) -> std::fmt::Result {
        out.write_str("CatalogConnector")
    }
}

impl CatalogConnector {
    pub(super) fn with_access(access: crate::catalog::social::CatalogAccess) -> Self {
        Self {
            direct: DefaultConnector::default(),
            tunnel: tunnel::Tunnel::new(access),
        }
    }
}

impl Connector for CatalogConnector {
    type Out = Box<dyn Transport>;
    fn connect(
        &self,
        details: &ConnectionDetails,
        _: Option<()>,
    ) -> Result<Option<Self::Out>, Error> {
        let source = details.addrs.first().ok_or(Error::HostNotFound)?;
        if details.addrs.len() != 1
            || details.config.proxy().is_some()
            || *source != super::Destination(super::ip()).address(details.uri)?
        {
            return Err(Error::HostNotFound);
        }
        let budget = (*details.timeout.after).min(super::CATALOG_CONNECT);
        LAST_GOOD.open(budget, self.tunnel.available(), |port, limit| {
            if port == HTTPS {
                return self.tunnel.open(details, limit).map(Some);
            }
            let mut addr = *source;
            addr.set_port(port);
            let mut addrs = details.resolver.empty();
            addrs.push(addr);
            let mut timeout = details.timeout;
            timeout.after = limit.into();
            let next = ConnectionDetails {
                uri: details.uri,
                addrs,
                config: details.config,
                request_level: details.request_level,
                resolver: details.resolver,
                now: (details.current_time)(),
                timeout,
                current_time: details.current_time.clone(),
                run_connector: details.run_connector.clone(),
                register_shutdown: details.register_shutdown.clone(),
            };
            self.direct.connect(&next, None)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prefer_verified_port_then_recover_and_expire() {
        let pref = Preference(Mutex::new(None));
        let budget = Duration::from_millis(1500);
        let mut seen = Vec::new();
        pref.open(budget, false, |port, left| {
            seen.push(port);
            if port == MAIN {
                assert!(left <= budget / 2);
                return Err(Error::Timeout(ureq::Timeout::Connect));
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(seen, [MAIN, SECOND]);
        assert_eq!(pref.open(budget, false, |p, _| Ok(p)).unwrap(), SECOND);
        pref.open(budget, false, |p, _| {
            if p == SECOND {
                Err(Error::ConnectionFailed)
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(pref.open(budget, false, |p, _| Ok(p)).unwrap(), MAIN);
        *pref.0.lock().unwrap() = Some((SECOND, Instant::now()));
        assert_eq!(pref.open(budget, false, |p, _| Ok(p)).unwrap(), MAIN);
    }
    #[test]
    fn only_a_signed_in_profile_can_use_the_https_carrier() {
        let pref = Preference(Mutex::new(None));
        let time = Duration::from_millis(2500);
        let mut visited = Vec::new();
        pref.open(time, true, |port, left| {
            assert!(left > Duration::ZERO && left <= time);
            visited.push(port);
            if port == MAIN {
                Err(Error::Timeout(ureq::Timeout::Connect))
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(visited, [MAIN, HTTPS]);
        assert_eq!(pref.open(time, true, |port, _| Ok(port)).unwrap(), HTTPS);
        assert_eq!(pref.open(time, false, |port, _| Ok(port)).unwrap(), MAIN);
        visited.clear();
        pref.open(time, true, |port, _| {
            visited.push(port);
            if port != SECOND {
                Err(Error::ConnectionFailed)
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(visited, [HTTPS, MAIN, SECOND]);
        assert_eq!(pref.open(time, true, |port, _| Ok(port)).unwrap(), SECOND);
        assert_eq!(pref.open(time, false, |port, _| Ok(port)).unwrap(), SECOND);
    }
    #[test]
    fn never_retry_certificate_errors_or_exceed_the_budget() {
        let pref = Preference(Mutex::new(None));
        let mut attempts = 0;
        let result: Result<(), _> = pref.open(Duration::from_secs(3), false, |_, _| {
            attempts += 1;
            Err(Error::Tls("certificate validation failed"))
        });
        assert!(result.is_err());
        assert_eq!(attempts, 1);
        let result: Result<(), _> =
            pref.open(Duration::ZERO, false, |_, _| panic!("deadline passed"));
        assert!(result.is_err());
    }
}
