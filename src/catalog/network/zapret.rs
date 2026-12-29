//! Zapret runs outside the player. Pick a path for the catalog only, using
//! a credential-free GET to the fixed API origin before sending user data.
use super::{blocked, check_result, new_agent, relay, Issue, Mode, API, PROBE_BUDGET};
use std::{
    cell::Cell,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use ureq::{
    http::{Method, Request, Response},
    Agent, Body, Error,
};

type Reply = Result<Response<Body>, Error>;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Path {
    Direct,
    Regional,
    Offline,
}

impl Path {
    fn lifetime(self) -> Duration {
        match self {
            Self::Offline => Duration::from_secs(60),
            Self::Direct | Self::Regional => Duration::from_secs(15 * 60),
        }
    }
}

// Only a successful settings probe can warm a new selection. No account data,
// URLs or machine addresses in the hint. It cannot enable the relay by itself.
#[derive(Clone, Default)]
pub(super) struct Hint(Arc<Mutex<Option<(Instant, Path)>>>);

impl Hint {
    pub(super) fn clear(&self) {
        *self.0.lock().unwrap() = None;
    }

    fn recent(&self) -> Option<Path> {
        self.0
            .lock()
            .unwrap()
            .filter(|(at, _)| at.elapsed() < Duration::from_secs(30))
            .map(|(_, path)| path)
    }

    fn remember(&self, path: Path) {
        *self.0.lock().unwrap() = Some((Instant::now(), path));
    }
}

fn disconnected(error: &Error) -> bool {
    matches!(
        error,
        Error::Timeout(_) | Error::ConnectionFailed | Error::HostNotFound | Error::Io(_)
    )
}

fn probe(client: &Agent, budget: Duration) -> Reply {
    if budget.is_zero() {
        return Err(Error::Timeout(ureq::Timeout::Global));
    }
    client
        .get(format!("{API}/me"))
        .header("Accept", "application/json")
        .config()
        .http_status_as_error(false)
        .timeout_global(Some(budget))
        .timeout_connect(Some(relay::CONNECT_TIMEOUT.min(budget)))
        .build()
        .call()
}

// Only the public /me diagnostic can identify a distribution-wide refusal.
// Never apply this rule to track availability, a user denial or a rate limit.
fn classify(result: Reply) -> Result<(Path, Option<Response<Body>>), Error> {
    match result {
        Ok(mut r) => {
            let geographic = r.status() == 403
                && r.headers().contains_key("x-amz-cf-id")
                && r.headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| {
                        v.split(';')
                            .next()
                            .unwrap_or("")
                            .trim()
                            .eq_ignore_ascii_case("text/html")
                    })
                && blocked(&mut r);
            if geographic {
                Ok((Path::Regional, None))
            } else {
                Ok((Path::Direct, Some(r)))
            }
        }
        Err(error) if disconnected(&error) => Ok((Path::Offline, None)),
        Err(error) => Err(error),
    }
}

fn report(path: Path, result: Reply, hint: &Hint) -> (&'static str, &'static str) {
    let status = result.as_ref().ok().map(|r| r.status().as_u16());
    if matches!(status, Some(401 | 429)) {
        hint.remember(path);
    }
    match (path, status) {
        (Path::Direct, _) => check_result(Mode::Zapret, false, result),
        (Path::Regional, Some(401)) => ("ok", "Напрямую получен региональный отказ (403). Каталог доступен через soundwave."),
        (Path::Regional, Some(429)) => ("limited", "Напрямую получен региональный отказ (403). Через soundwave есть связь, проверка без входа ограничена (429)."),
        (Path::Offline, Some(401)) => ("ok", "Прямого соединения нет. Каталог доступен через soundwave."),
        (Path::Offline, Some(429)) => ("limited", "Прямого соединения нет. Через soundwave есть связь, проверка без входа ограничена (429)."),
        _ => check_result(Mode::Relay, false, result),
    }
}

pub(super) fn check(
    hint: &Hint,
    access: &crate::catalog::social::CatalogAccess,
) -> (&'static str, &'static str) {
    let start = Instant::now();
    let direct = new_agent(None);
    match classify(probe(&direct, relay::FIRST_RESPONSE)) {
        Ok((path, Some(reply))) => report(path, Ok(reply), hint),
        Ok((path, None)) => {
            let reply = probe(
                &relay::client(access),
                PROBE_BUDGET.saturating_sub(start.elapsed()),
            );
            report(path, reply, hint)
        }
        Err(error) => check_result(Mode::Zapret, false, Err(error)),
    }
}

#[derive(Clone, Copy)]
pub(super) struct ViaRelay;

#[derive(Default)]
pub(super) struct Router {
    access: crate::catalog::social::CatalogAccess,
    pub(super) hint: Hint,
    active: Cell<Option<(Instant, Path)>>,
    relay: OnceLock<Agent>,
}

impl Router {
    pub(super) fn new(hint: Hint, access: crate::catalog::social::CatalogAccess) -> Self {
        Self {
            hint,
            access,
            ..Self::default()
        }
    }

    pub(super) fn reset(&mut self) {
        self.active.set(None);
        self.relay.take();
    }

    pub(super) fn invalidate(&self) {
        self.active.set(None);
        self.hint.clear();
    }

    fn select(&self, measure: impl FnOnce() -> Reply) -> Result<Path, Error> {
        if let Some((until, path)) = self.active.get() {
            if until > Instant::now() {
                return Ok(path);
            }
        }
        let path = match self.hint.recent() {
            Some(path) => path,
            None => classify(measure())?.0,
        };
        self.active
            .set(Some((Instant::now() + path.lifetime(), path)));
        Ok(path)
    }

    pub(super) fn run(
        &self,
        direct: &Agent,
        request: Request<impl ureq::AsSendBody + Clone>,
        budget: Duration,
    ) -> Reply {
        let start = Instant::now();
        let path = self.select(|| probe(direct, relay::FIRST_RESPONSE.min(budget)))?;
        let read = request.method() == Method::GET;
        let send = |path: Path| {
            let via_relay = path != Path::Direct;
            let client = if via_relay {
                self.relay.get_or_init(|| relay::client(&self.access))
            } else {
                direct
            };
            let remaining = budget.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                return Err(Error::Timeout(ureq::Timeout::Global));
            }
            let connect = if via_relay {
                relay::CONNECT_TIMEOUT
            } else {
                relay::FIRST_CONNECT
            };
            let mut config = client
                .configure_request(request.clone())
                .http_status_as_error(false)
                .timeout_global(Some(remaining))
                .timeout_connect(Some(connect.min(remaining)));
            if read && !via_relay {
                config = config.timeout_recv_response(Some(remaining / 2));
            }
            let mut response = client.run(config.build())?;
            if via_relay {
                response.extensions_mut().insert(ViaRelay);
            }
            Ok(response)
        };
        self.dispatch(path, read, send)
    }

    fn dispatch(&self, path: Path, read: bool, mut send: impl FnMut(Path) -> Reply) -> Reply {
        let mut result = send(path);
        // A network change after selection may interrupt a read. Never replay a
        // write or an HTTP response. Next attempt re-evaluates a dead path.
        let failed_over =
            read && path == Path::Direct && result.as_ref().is_err_and(|e| disconnected(e));
        if failed_over {
            result = send(Path::Offline);
            if result
                .as_ref()
                .is_ok_and(|r| r.status().is_success() || r.status().is_redirection())
            {
                self.active.set(Some((
                    Instant::now() + Path::Offline.lifetime(),
                    Path::Offline,
                )));
            } else {
                self.invalidate();
            }
        }
        if result.as_ref().is_err_and(|e| disconnected(e)) {
            self.invalidate();
            if path != Path::Direct || failed_over {
                return Err(Issue::Gateway.into());
            }
        }
        result
    }
}
