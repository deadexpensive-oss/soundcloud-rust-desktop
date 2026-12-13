use std::{io, path::Path};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use hyper_util::client::proxy::matcher::Matcher;
use serde::Deserialize;
use serde_json::json;
use url::Url;
use zeroize::Zeroizing;

use super::agent_for;
use crate::account::{Callback, Credentials, Token, REDIRECT};

const TOKEN_URL: &str = "https://secure.soundcloud.com/oauth/token";
const BROKER_ENV: &str = "SOUNDWAVE_AUTH_URL";

enum Source {
    Local(Credentials),
    Hosted(Url),
}

pub(super) struct Authorization {
    source: Source,
    agent: ureq::Agent,
}

#[derive(Deserialize)]
struct BrokerConfig {
    client_id: String,
    redirect_uri: String,
}

impl Authorization {
    pub(super) fn load(directory: &Path, proxy: &Matcher) -> io::Result<Option<Self>> {
        let source = if let Some(credentials) = Credentials::load(directory) {
            Source::Local(credentials)
        } else {
            let Some(url) = std::env::var(BROKER_ENV)
                .ok()
                .or_else(|| option_env!("SOUNDWAVE_AUTH_URL").map(str::to_owned))
            else {
                return Ok(None);
            };
            Source::Hosted(parse_broker_url(&url)?)
        };
        let agent = agent_for(
            match &source {
                Source::Local(_) => TOKEN_URL,
                Source::Hosted(url) => url.as_str(),
            },
            proxy,
        );
        Ok(Some(Self { source, agent }))
    }

    pub(super) fn hosted(&self) -> bool {
        matches!(self.source, Source::Hosted(_))
    }

    pub(super) fn session_key(&self) -> &str {
        match &self.source {
            Source::Local(credentials) => &credentials.client_id,
            Source::Hosted(url) => url.as_str(),
        }
    }

    pub(super) fn client_id(&self) -> Result<String, ureq::Error> {
        match &self.source {
            Source::Local(credentials) => Ok(credentials.client_id.clone()),
            Source::Hosted(url) => {
                let config: BrokerConfig = self
                    .agent
                    .get(endpoint(url, "v1/config").as_str())
                    .call()?
                    .body_mut()
                    .with_config()
                    .limit(4096)
                    .read_json()?;
                let id = config.client_id;
                if config.redirect_uri != REDIRECT
                    || id.is_empty()
                    || id.len() > 128
                    || !id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                {
                    return Err(ureq::Error::StatusCode(502));
                }
                Ok(id)
            }
        }
    }

    pub(super) fn exchange(&self, callback: &Callback) -> Result<Token, ureq::Error> {
        let response = match &self.source {
            Source::Local(credentials) => self
                .agent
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
            Source::Hosted(url) => self
                .agent
                .post(endpoint(url, "v1/exchange").as_str())
                .send_json(
                    json!({ "code": &callback.code, "code_verifier": &callback.verifier }),
                )?,
        };
        read_token(response)
    }

    pub(super) fn refresh(&self, refresh_token: &str) -> Result<Token, ureq::Error> {
        let response = match &self.source {
            Source::Local(credentials) => self
                .agent
                .post(TOKEN_URL)
                .header("Accept", "application/json")
                .send_form([
                    ("grant_type", "refresh_token"),
                    ("client_id", credentials.client_id.as_str()),
                    ("client_secret", credentials.client_secret.as_str()),
                    ("refresh_token", refresh_token),
                ])?,
            Source::Hosted(url) => self
                .agent
                .post(endpoint(url, "v1/refresh").as_str())
                .send_json(json!({ "refresh_token": refresh_token }))?,
        };
        read_token(response)
    }

    pub(super) fn new_guest_token(&self) -> Result<Token, ureq::Error> {
        let Source::Local(credentials) = &self.source else {
            return Err(ureq::Error::StatusCode(401));
        };
        let client = Zeroizing::new(format!(
            "{}:{}",
            credentials.client_id,
            credentials.client_secret.as_str()
        ));
        let response = self
            .agent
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
}
