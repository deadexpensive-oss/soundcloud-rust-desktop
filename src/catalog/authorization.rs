use std::{io, path::Path, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use hyper_util::client::proxy::matcher::Matcher;
use serde::Deserialize;
use serde_json::json;
use url::Url;
use zeroize::Zeroizing;

use super::{agent_for, network::Mode, new_agent};
use crate::account::{Callback, Credentials, Token, REDIRECT};

const TOKEN_URL: &str = "https://secure.soundcloud.com/oauth/token";
const BROKER_ENV: &str = "SOUNDWAVE_AUTH_URL";

#[derive(Clone)]
pub(super) enum Authorization {
    Local {
        credentials: Credentials,
        agent: ureq::Agent,
    },
    Hosted {
        url: Url,
        mode: Mode,
        public_id: Option<&'static str>,
        session_origin: Option<&'static str>,
    },
}

#[derive(Deserialize)]
struct BrokerConfig {
    client_id: String,
    redirect_uri: String,
}

impl Authorization {
    pub(super) fn load(directory: &Path, proxy: &Matcher) -> io::Result<Option<Self>> {
        if let Some(credentials) = Credentials::load(directory) {
            return Ok(Some(Self::Local {
                credentials,
                agent: agent_for(TOKEN_URL, proxy),
            }));
        }
        let compiled_url = option_env!("SOUNDWAVE_AUTH_URL");
        let override_url = std::env::var(BROKER_ENV).ok();
        let Some(value) = override_url.as_deref().or(compiled_url) else {
            return Ok(None);
        };
        Self::hosted_config(
            value,
            compiled_url,
            option_env!("SOUNDWAVE_AUTH_CLIENT_ID"),
            option_env!("SOUNDWAVE_AUTH_SESSION_URL"),
        )
        .map(Some)
    }

    fn hosted_config(
        value: &str,
        compiled_url: Option<&str>,
        compiled_id: Option<&'static str>,
        previous: Option<&'static str>,
    ) -> io::Result<Self> {
        let url = parse_broker_url(value)?;
        let compiled_origin = compiled_url.and_then(|value| parse_broker_url(value).ok());
        let public_id =
            compiled_id.filter(|id| compiled_origin.as_ref() == Some(&url) && valid_client_id(id));
        // A broker migration for the same OAuth app can keep the original
        // DPAPI session key. A runtime URL override must never inherit it.
        // Only `url` is used for network requests, including token refresh.
        let session_origin = previous.filter(|old| {
            public_id.is_some() && parse_broker_url(old).is_ok_and(|base| base.as_str() == *old)
        });
        Ok(Self::Hosted {
            url,
            mode: Mode::System,
            public_id,
            session_origin,
        })
    }

    pub(super) fn hosted(&self) -> bool {
        matches!(self, Self::Hosted { .. })
    }

    pub(super) fn update_network(&mut self, selected: Mode, system: &Matcher) {
        // The relay handles api.soundcloud.com only. A broker keeps its own
        // HTTPS origin; a selected local proxy must also carry token refresh.
        let route = match selected {
            Mode::Relay | Mode::RelayBackup | Mode::Gateway => Mode::System,
            other => other,
        };
        match self {
            Self::Local { agent, .. } => {
                let proxy = route.service_proxy(TOKEN_URL, system);
                if agent.config().proxy() != proxy.as_ref() {
                    *agent = new_agent(proxy);
                }
            }
            Self::Hosted { mode, .. } => *mode = route,
        }
    }

    pub(super) fn session_key(&self) -> &str {
        match self {
            Self::Local { credentials, .. } => &credentials.client_id,
            Self::Hosted {
                url,
                session_origin,
                ..
            } => session_origin.unwrap_or(url.as_str()),
        }
    }

    pub(super) fn client_id(&self) -> Result<String, ureq::Error> {
        match self {
            Self::Local { credentials, .. } => Ok(credentials.client_id.clone()),
            Self::Hosted {
                public_id: Some(id),
                ..
            } => Ok((*id).to_owned()),
            Self::Hosted { url, mode, .. } => {
                broker_request(url, *mode, "v1/config", |agent, endpoint| {
                    let config: BrokerConfig = agent
                        .get(endpoint)
                        .header("Accept", "application/json")
                        .call()?
                        .body_mut()
                        .with_config()
                        .limit(4096)
                        .read_json()?;
                    if config.redirect_uri != REDIRECT || !valid_client_id(&config.client_id) {
                        return Err(ureq::Error::StatusCode(502));
                    }
                    Ok(config.client_id)
                })
            }
        }
    }

    pub(super) fn exchange(&self, callback: &Callback) -> Result<Token, ureq::Error> {
        let response = match self {
            Self::Local { credentials, agent } => agent
                .post(TOKEN_URL)
                .header("Accept", "application/json")
                .send_form([
                    ("grant_type", "authorization_code"),
                    ("client_id", credentials.client_id.as_str()),
                    ("client_secret", credentials.client_secret.as_str()),
                    ("redirect_uri", REDIRECT),
                    ("code_verifier", callback.verifier.as_str()),
                    ("code", callback.code.as_str()),
                ])?,
            Self::Hosted { url, mode, .. } => {
                return broker_request(url, *mode, "v1/exchange", |agent, endpoint| {
                    read_token(agent.post(endpoint).send_json(
                        json!({ "code": &callback.code, "code_verifier": &callback.verifier }),
                    )?)
                });
            }
        };
        read_token(response)
    }

    pub(super) fn refresh(&self, refresh_token: &str) -> Result<Token, ureq::Error> {
        let response = match self {
            Self::Local { credentials, agent } => agent
                .post(TOKEN_URL)
                .header("Accept", "application/json")
                .send_form([
                    ("grant_type", "refresh_token"),
                    ("client_id", credentials.client_id.as_str()),
                    ("client_secret", credentials.client_secret.as_str()),
                    ("refresh_token", refresh_token),
                ])?,
            Self::Hosted { url, mode, .. } => {
                return broker_request(url, *mode, "v1/refresh", |agent, endpoint| {
                    read_refresh(
                        agent
                            .post(endpoint)
                            .config()
                            .http_status_as_error(false)
                            .build()
                            .send_json(json!({ "refresh_token": refresh_token }))?,
                    )
                });
            }
        };
        read_token(response)
    }

    pub(super) fn new_guest_token(&self) -> Result<Token, ureq::Error> {
        let Self::Local { credentials, agent } = self else {
            return Err(ureq::Error::StatusCode(401));
        };
        let client = Zeroizing::new(format!(
            "{}:{}",
            credentials.client_id,
            credentials.client_secret.as_str()
        ));
        let response = agent
            .post(TOKEN_URL)
            .header("Accept", "application/json")
            .header(
                "Authorization",
                format!("Basic {}", STANDARD.encode(client.as_bytes())),
            )
            .send_form([("grant_type", "client_credentials")])?;
        read_token(response)
    }
}

fn valid_client_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn broker_request<T>(
    url: &Url,
    mode: Mode,
    path: &str,
    send: impl Fn(&ureq::Agent, &str) -> Result<T, ureq::Error>,
) -> Result<T, ureq::Error> {
    let target = endpoint(url, path);
    let call = || {
        let agent = new_agent(mode.service_proxy(target.as_str(), &Matcher::from_system()));
        send(&agent, target.as_str())
    };
    match call() {
        // A refresh token or authorisation code may have been used if the request reached the server.
        Err(error) if failed_before_send(&error) => {
            std::thread::sleep(Duration::from_millis(250));
            call()
        }
        result => result,
    }
}

fn failed_before_send(error: &ureq::Error) -> bool {
    matches!(
        error,
        ureq::Error::ConnectionFailed
            | ureq::Error::HostNotFound
            | ureq::Error::Timeout(ureq::Timeout::Resolve | ureq::Timeout::Connect)
    ) || matches!(
        error,
        ureq::Error::Io(error) if error.kind() == io::ErrorKind::ConnectionRefused
    )
}

pub(super) fn broker_error_message(error: &ureq::Error) -> &'static str {
    match error {
        ureq::Error::StatusCode(400 | 401) => "SoundCloud отклонил вход. Начните вход заново.",
        ureq::Error::StatusCode(429) => "Слишком много попыток входа. Подождите минуту и попробуйте снова.",
        ureq::Error::StatusCode(403) => "Сервер отклонил запрос на вход (HTTP 403).",
        ureq::Error::StatusCode(502 | 503) => "Сервер входа временно недоступен. Повторите вход позже.",
        ureq::Error::ConnectProxyFailed(_) | ureq::Error::InvalidProxyUrl =>
            "Прокси не пропускает запрос к серверу входа. Проверьте настройки прокси Windows.",
        ureq::Error::Tls(_) | ureq::Error::NativeTls(_) =>
            "Не удалось установить HTTPS-соединение с сервером входа. Проверьте сеть и системный прокси.",
        ureq::Error::Timeout(_) =>
            "Сервер входа не ответил вовремя. Проверьте подключение и повторите вход.",
        ureq::Error::HostNotFound | ureq::Error::ConnectionFailed | ureq::Error::Io(_) =>
            "Не удалось подключиться к серверу входа. Проверьте подключение и системный прокси.",
        _ => "Не удалось завершить вход в SoundCloud. Повторите попытку.",
    }
}

// A 400/401 generated by a hosting provider or an intermediary is not
// evidence that SoundCloud rejected the refresh grant. Preserve the session.
fn read_refresh(mut response: ureq::http::Response<ureq::Body>) -> Result<Token, ureq::Error> {
    let status = response.status().as_u16();
    if matches!(status, 400 | 401) {
        let body: serde_json::Value = response.body_mut().with_config().limit(4096).read_json()?;
        if body.get("error").and_then(|v| v.as_str()) != Some("oauth_rejected") {
            return Err(ureq::Error::StatusCode(502));
        }
        return Err(ureq::Error::StatusCode(status));
    }
    read_token(response)
}

fn read_token(mut response: ureq::http::Response<ureq::Body>) -> Result<Token, ureq::Error> {
    if !response.status().is_success() {
        return Err(ureq::Error::StatusCode(response.status().as_u16()));
    }
    response
        .body_mut()
        .with_config()
        .limit(16 * 1024)
        .read_json()
}

fn parse_broker_url(value: &str) -> io::Result<Url> {
    let invalid = || io::Error::other("Укажите HTTPS-адрес сервера входа soundwave.");
    let url = Url::parse(value).map_err(|_| invalid())?;
    if url.scheme() != "https"
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().ends_with('/')
    {
        return Err(invalid());
    }
    Ok(url)
}

fn endpoint(base: &Url, path: &str) -> Url {
    base.join(path).expect("fixed relative auth endpoint")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broker_configuration_uses_https_and_local_endpoints() {
        let base = parse_broker_url("https://example.test/soundwave/").unwrap();
        assert_eq!(
            endpoint(&base, "v1/exchange").as_str(),
            "https://example.test/soundwave/v1/exchange"
        );
        for invalid in [
            "http://example.test/",
            "https://user:pass@example.test/",
            "https://example.test/path?query",
            "https://example.test/#fragment",
        ] {
            assert!(parse_broker_url(invalid).is_err());
        }
    }

    #[test]
    fn only_a_broker_rejection_can_invalidate_a_stored_refresh_grant() {
        let sample = |status, body| {
            let r = ureq::http::Response::builder()
                .status(status)
                .body(ureq::Body::builder().data(body))
                .unwrap();
            read_refresh(r)
        };
        for status in [400u16, 401] {
            for body in [
                "<html>Unauthorized</html>",
                r#"{"error":"unauthorized"}"#,
                r#"{"error":"invalid_request"}"#,
            ] {
                let result = sample(status, body);
                assert!(result.is_err());
                assert!(!matches!(result, Err(ureq::Error::StatusCode(400 | 401))));
            }
            assert!(matches!(
                sample(status, r#"{"error":"oauth_rejected"}"#),
                Err(ureq::Error::StatusCode(400 | 401))
            ));
        }
        assert!(matches!(sample(429, ""), Err(ureq::Error::StatusCode(429))));
        assert!(sample(
            200,
            r#"{"access_token":"sample","refresh_token":"test","expires_in":1200}"#
        )
        .is_ok());
    }

    #[test]
    fn broker_honors_an_explicit_proxy_without_changing_sessions() {
        let mut auth =
            Authorization::hosted_config("https://login.invalid/", None, Some("app"), None)
                .unwrap();
        let key = auth.session_key().to_owned();
        let system = Matcher::from_system();
        for selected in [
            Mode::Http {
                port: 10809.try_into().unwrap(),
                account: false,
            },
            Mode::Socks5 {
                port: 10808.try_into().unwrap(),
                account: true,
            },
            Mode::Zapret,
            Mode::ZapretAuto,
            Mode::Direct,
            Mode::System,
            Mode::Relay,
            Mode::RelayBackup,
        ] {
            auth.update_network(selected, &system);
            let expected = if matches!(selected, Mode::Relay | Mode::RelayBackup) {
                Mode::System
            } else {
                selected
            };
            assert!(matches!(&auth, Authorization::Hosted { mode, .. } if *mode == expected));
            assert_eq!(auth.session_key(), key);
        }
    }

    #[test]
    fn bundled_public_client_id_can_start_oauth_without_a_network_request() {
        let auth = Authorization::Hosted {
            mode: Mode::System,
            url: parse_broker_url("https://offline.invalid/").unwrap(),
            public_id: Some("example-id"),
            session_origin: None,
        };
        assert_eq!(auth.client_id().unwrap(), "example-id");
    }

    #[test]
    fn migration_keeps_the_storage_key_but_only_contacts_the_new_broker() {
        let old = "https://previous.invalid/";
        let new = "https://next.invalid/";
        let auth = Authorization::hosted_config(new, Some(new), Some("app"), Some(old)).unwrap();
        assert_eq!(auth.session_key(), old);
        assert_eq!(auth.client_id().unwrap(), "app");
        let Authorization::Hosted { url, .. } = auth else {
            panic!("expected hosted authentication");
        };
        assert_eq!(
            endpoint(&url, "v1/refresh").as_str(),
            "https://next.invalid/v1/refresh"
        );
    }

    #[test]
    fn runtime_overrides_and_unverified_builds_cannot_reuse_a_migrated_session() {
        let old = "https://previous.invalid/";
        let new = "https://next.invalid/";
        for (value, built_in, id, key) in [
            ("https://other.invalid/", Some(new), Some("app"), old),
            ("https://next.invalid/other/", Some(new), Some("app"), old),
            (new, None, Some("app"), old),
            (new, Some(new), None, old),
            (new, Some(new), Some(""), old),
            (new, Some(new), Some("app"), "http://insecure.invalid/"),
        ] {
            let auth = Authorization::hosted_config(value, built_in, id, Some(key)).unwrap();
            assert_eq!(auth.session_key(), value);
        }
    }

    #[test]
    fn encrypted_session_survives_broker_migration_and_rollback() {
        use crate::account::Session;
        let old = "https://previous.invalid/";
        let new = "https://next.invalid/";
        let migrated =
            Authorization::hosted_config(new, Some(new), Some("app"), Some(old)).unwrap();
        let other = Authorization::hosted_config(
            "https://other.invalid/",
            Some(new),
            Some("app"),
            Some(old),
        )
        .unwrap();
        let file = std::env::temp_dir().join(format!(
            "soundwave-auth-test-{:016x}.dat",
            getrandom::u64().unwrap()
        ));
        let save = |origin: &str, value: &str| {
            Session::new(
                origin,
                Token {
                    access_token: Zeroizing::new(value.to_owned()),
                    expires_in: 3600,
                    refresh_token: None,
                },
            )
            .save(&file)
            .unwrap();
        };
        save(old, "before");
        assert!(Session::load(&file, other.session_key()).unwrap().is_none());
        let state = Session::load(&file, migrated.session_key())
            .unwrap()
            .unwrap();
        assert_eq!(state.token.access_token.as_str(), "before");
        save(migrated.session_key(), "after");
        let restored = Session::load(&file, old).unwrap().unwrap();
        std::fs::remove_file(file).unwrap();
        assert_eq!(restored.token.access_token.as_str(), "after");
    }

    #[test]
    fn only_connection_setup_errors_allow_resending_oauth_tokens() {
        assert!(failed_before_send(&ureq::Error::ConnectionFailed));
        assert!(failed_before_send(&ureq::Error::Timeout(
            ureq::Timeout::Connect
        )));
        assert!(!failed_before_send(&ureq::Error::Timeout(
            ureq::Timeout::RecvResponse
        )));
        assert!(!failed_before_send(&ureq::Error::StatusCode(502)));
        assert!(!failed_before_send(&ureq::Error::StatusCode(429)));
    }
}
