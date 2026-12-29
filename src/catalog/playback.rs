use serde_json::{json, Value};
use ureq::http::Method;
use url::Url;

use super::{collection, network::Transport, track, Api, API};

const MISSING_STREAM: ureq::Error = ureq::Error::StatusCode(404);
const FULL_STREAM_FIELDS: &[&str] = &["hls_aac_160_url", "hls_aac_96_url", "hls_mp3_128_url"];

pub(super) struct StreamRequest {
    permalink: Url,
    pub(super) track_id: Option<u64>,
    attempt: u8,
}

impl StreamRequest {
    pub(super) fn new(permalink: &str, urn: Option<&str>, attempt: u8) -> Option<Self> {
        if permalink.len() > 2048 {
            return None;
        }
        let mut permalink = Url::parse(permalink).ok()?;
        if !valid_https(&permalink)
            || !matches!(
                permalink.host_str(),
                Some("soundcloud.com" | "on.soundcloud.com" | "snd.sc")
            )
            || permalink.path() == "/"
        {
            return None;
        }
        permalink.set_fragment(None);
        let track_id = urn.and_then(|urn| urn.strip_prefix("soundcloud:tracks:")?.parse().ok());
        Some(Self {
            permalink,
            track_id,
            attempt,
        })
    }

    pub(super) fn secret_token(&self) -> Option<String> {
        self.permalink
            .query_pairs()
            .find(|(key, value)| key == "secret_token" && !value.is_empty() && value.len() <= 256)
            .map(|(_, value)| value.into_owned())
    }
}

impl Api {
    pub(super) fn inspect_source(
        &self,
        source: &StreamRequest,
        header: &str,
    ) -> Result<Value, ureq::Error> {
        let resource = self.resolve_permalink(&source.permalink, header)?;
        let (kind, id) = resource_id(&resource).ok_or(MISSING_STREAM)?;
        if kind == "playlist" {
            return self.playlist_audio(id, source.secret_token().as_deref(), header);
        }
        Ok(json!({ "track": track(&resource) }))
    }

    pub(super) fn resolve_playback(
        &self,
        source: &StreamRequest,
        header: &str,
    ) -> Result<Value, ureq::Error> {
        let mut secret = source.secret_token();
        let id = match source.track_id {
            Some(id) => id,
            None => {
                let resource = self.resolve_permalink(&source.permalink, header)?;
                if secret.is_none() {
                    secret = resource
                        .get("secret_token")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty() && value.len() <= 256)
                        .map(str::to_owned);
                }
                let (kind, id) = resource_id(&resource).ok_or(MISSING_STREAM)?;
                if kind == "playlist" {
                    return self.playlist_audio(id, secret.as_deref(), header);
                }
                if resource.get("access").and_then(Value::as_str) != Some("playable") {
                    return Err(MISSING_STREAM);
                }
                id
            }
        };
        self.transport
            .track_stream(source, id, secret.as_deref(), header)
    }

    fn playlist_audio(
        &self,
        id: u64,
        secret: Option<&str>,
        header: &str,
    ) -> Result<Value, ureq::Error> {
        let mut url = api_url(&format!("/playlists/soundcloud:playlists:{id}/tracks"));
        add_secret(&mut url, secret);
        let result = self.get_json(&url, header)?;
        Ok(json!({ "tracks": collection(&result).filter_map(track).collect::<Vec<_>>() }))
    }

    fn resolve_permalink(&self, permalink: &Url, header: &str) -> Result<Value, ureq::Error> {
        let mut url = api_url("/resolve");
        url.query_pairs_mut().append_pair("url", permalink.as_str());
        let mut response = self
            .transport
            .request(Method::GET, url.as_str(), header, None)?;
        if response.status().is_redirection() {
            let target = redirect_to(&url, response.headers())
                .filter(is_catalog_resource)
                .ok_or(MISSING_STREAM)?;
            return self.get_json(&target, header);
        }
        response
            .body_mut()
            .with_config()
            .limit(8 * 1024 * 1024)
            .read_json()
    }
}

impl Transport {
    pub(super) fn track_stream(
        &self,
        source: &StreamRequest,
        id: u64,
        secret: Option<&str>,
        header: &str,
    ) -> Result<Value, ureq::Error> {
        let mut url = api_url(&format!("/tracks/soundcloud:tracks:{id}/streams"));
        add_secret(&mut url, secret);
        let streams = self
            .request(Method::GET, url.as_str(), header, None)?
            .body_mut()
            .with_config()
            .limit(8 * 1024 * 1024)
            .read_json()?;
        let mut failure = MISSING_STREAM;
        for address in playback_candidates(&streams, source.attempt) {
            match self.signed_media(address, header) {
                Ok(media) => return Ok(json!({ "url": media })),
                // Try other full renditions before requesting a fresh set of links.
                Err(ureq::Error::StatusCode(403 | 404 | 410 | 422)) => {
                    failure = ureq::Error::StatusCode(502);
                }
                Err(error) if super::search_can_retry(&error) => failure = error,
                Err(error) => return Err(error),
            }
        }
        Err(failure)
    }

    fn signed_media(&self, url: Url, header: &str) -> Result<String, ureq::Error> {
        if is_media(&url) {
            return Ok(url.into());
        }
        if !is_catalog_resource(&url)
            || !url.path().starts_with("/tracks/")
            || !url.path().contains("/streams/")
        {
            return Err(MISSING_STREAM);
        }
        let reply = self.request(Method::GET, url.as_str(), header, None)?;
        if !reply.status().is_redirection() {
            return Err(MISSING_STREAM);
        }
        redirect_to(&url, reply.headers())
            .filter(is_media)
            .map(Into::into)
            .ok_or(MISSING_STREAM)
    }
}

fn playback_candidates(streams: &Value, attempt: u8) -> Vec<Url> {
    let mut candidates = Vec::new();
    for url in FULL_STREAM_FIELDS
        .iter()
        .filter_map(|key| Url::parse(streams.get(key)?.as_str()?).ok())
    {
        if !candidates.contains(&url) {
            candidates.push(url);
        }
    }
    let count = candidates.len();
    if count > 1 {
        candidates.rotate_left(usize::from(attempt) % count);
    }
    candidates
}

fn api_url(path: &str) -> Url {
    Url::parse(&format!("{API}{path}")).expect("fixed SoundCloud API URL")
}

fn add_secret(url: &mut Url, secret: Option<&str>) {
    if let Some(secret) = secret {
        url.query_pairs_mut().append_pair("secret_token", secret);
    }
}

fn resource_id(value: &Value) -> Option<(&str, u64)> {
    let kind = value.get("kind")?.as_str()?;
    let prefix = match kind {
        "track" => "soundcloud:tracks:",
        "playlist" => "soundcloud:playlists:",
        _ => return None,
    };
    let id = value
        .get("urn")
        .and_then(Value::as_str)
        .and_then(|urn| urn.strip_prefix(prefix)?.parse().ok())
        .or_else(|| value.get("id").and_then(Value::as_u64))?;
    Some((kind, id))
}

fn valid_https(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn is_catalog_resource(url: &Url) -> bool {
    valid_https(url)
        && url.host_str() == Some("api.soundcloud.com")
        && (url.path().starts_with("/tracks/") || url.path().starts_with("/playlists/"))
}

pub(crate) fn is_media(url: &Url) -> bool {
    url.path().ends_with(".m3u8") && is_media_resource(url)
}

pub(crate) fn is_media_resource(url: &Url) -> bool {
    valid_https(url)
        && url.host_str().is_some_and(|host| {
            host == "playback.media-streaming.soundcloud.cloud" || host.ends_with(".sndcdn.com")
        })
}

fn redirect_to(base: &Url, headers: &ureq::http::HeaderMap) -> Option<Url> {
    base.join(headers.get("Location")?.to_str().ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_playback_accepts_only_https_manifests_from_soundcloud_media_hosts() {
        for allowed in [
            "https://playback.media-streaming.soundcloud.cloud/audio.m3u8?Policy=signed",
            "https://cf-media.sndcdn.com/audio.m3u8",
        ] {
            assert!(is_media(&Url::parse(allowed).unwrap()));
        }
        for rejected in [
            "file:///C:/Users/Public/audio.m3u8",
            "https://other.invalid/audio.m3u8",
            "https://media.sndcdn.com.other.invalid/audio.m3u8",
            "https://user@media.sndcdn.com/audio.m3u8",
            "http://media.sndcdn.com/audio.m3u8",
            "https://media.sndcdn.com/audio.mp3",
        ] {
            assert!(!is_media(&Url::parse(rejected).unwrap()));
        }
    }

    #[test]
    fn only_full_stream_fields_are_selected_in_quality_order() {
        let response = json!({
            "hls_aac_160_url": "https://api.soundcloud.com/tracks/test/streams/aac",
            "hls_aac_96_url": "https://api.soundcloud.com/tracks/test/streams/aac96",
            "hls_mp3_128_url": "https://api.soundcloud.com/tracks/test/streams/mp3",
            "preview_mp3_128_url": "https://api.soundcloud.com/tracks/test/streams/preview"
        });
        let paths: Vec<_> = playback_candidates(&response, 0)
            .into_iter()
            .map(|url| url.path().to_owned())
            .collect();
        assert_eq!(
            paths,
            [
                "/tracks/test/streams/aac",
                "/tracks/test/streams/aac96",
                "/tracks/test/streams/mp3"
            ]
        );
        let fallback: Vec<_> = playback_candidates(&response, 1)
            .into_iter()
            .map(|url| url.path().to_owned())
            .collect();
        assert_eq!(
            fallback,
            [
                "/tracks/test/streams/aac96",
                "/tracks/test/streams/mp3",
                "/tracks/test/streams/aac"
            ]
        );
        assert_eq!(
            playback_candidates(&response, 2)[0].path(),
            "/tracks/test/streams/mp3"
        );

        let response = json!({
            "preview_mp3_128_url": "https://api.soundcloud.com/tracks/test/streams/preview"
        });
        assert!(playback_candidates(&response, 0).is_empty());
        assert!(playback_candidates(&response, 1).is_empty());
    }

    #[test]
    fn retries_rotate_only_the_distinct_available_renditions() {
        let response = json!({
            "hls_aac_160_url": "https://media.sndcdn.com/high.m3u8",
            "hls_aac_96_url": "https://media.sndcdn.com/low.m3u8",
            "hls_mp3_128_url": "https://media.sndcdn.com/low.m3u8"
        });
        assert_eq!(playback_candidates(&response, 0)[0].path(), "/high.m3u8");
        assert_eq!(playback_candidates(&response, 1)[0].path(), "/low.m3u8");
        assert_eq!(playback_candidates(&response, 2)[0].path(), "/high.m3u8");
        assert_eq!(playback_candidates(&response, 2).len(), 2);
    }
}
