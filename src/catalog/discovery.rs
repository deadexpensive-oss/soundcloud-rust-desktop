use super::{collection, next_page, playlist, track, urn_id, Api, Resource, Route, API};
use serde::Deserialize;
use serde_json::{json, Value};
use ureq::http::Method;
use url::Url;

#[derive(Clone, Copy)]
pub(super) enum Discover {
    Artist,
    Artists,
    Tracks,
    Sets,
    Feed,
    Following,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Follow {
    urn: String,
    following: bool,
}

impl Follow {
    pub(super) fn parse(body: &[u8]) -> Option<Route> {
        if body.len() > 160 {
            return None;
        }
        let change: Self = serde_json::from_slice(body).ok()?;
        artist_id(&change.urn)?;
        Some(Route::Follow(change))
    }
}

fn artist_id(urn: &str) -> Option<u64> {
    let id = urn_id(urn, "soundcloud:users:")?;
    (urn == format!("soundcloud:users:{id}")).then_some(id)
}

impl Discover {
    pub(super) fn needs_account(self) -> bool {
        matches!(self, Self::Following | Self::Feed)
    }

    pub(super) fn route(
        kind: &str,
        urn: Option<&str>,
        query: Option<&str>,
    ) -> Option<(String, Resource)> {
        let user = || artist_id(urn?);
        let (path, resource) = match kind {
            "artist" => (format!("/users/soundcloud:users:{}", user()?), Self::Artist),
            "tracks" => (
                format!("/users/soundcloud:users:{}/tracks", user()?),
                Self::Tracks,
            ),
            "albums" => (
                format!("/users/soundcloud:users:{}/playlists", user()?),
                Self::Sets,
            ),
            "similar" => (
                format!("/users/soundcloud:users:{}/related", user()?),
                Self::Artists,
            ),
            "reposts" => (
                format!("/users/soundcloud:users:{}/reposts/tracks", user()?),
                Self::Tracks,
            ),
            "following" => (
                format!("/me/followings/soundcloud:users:{}", user()?),
                Self::Following,
            ),
            "releases" => ("/me/feed".to_owned(), Self::Feed),
            "set" => {
                let id = urn_id(urn?, "soundcloud:playlists:")?;
                (
                    format!("/playlists/soundcloud:playlists:{id}/tracks"),
                    Self::Tracks,
                )
            }
            "playlists" => {
                let q = query?.trim();
                if q.is_empty() || q.chars().count() > 120 || q.chars().any(char::is_control) {
                    return None;
                }
                ("/playlists".to_owned(), Self::Sets)
            }
            _ => return None,
        };
        Some((path, Resource::Discover(resource)))
    }

    pub(super) fn configure(self, url: &mut Url, query: Option<&str>) {
        let search = url.path() == "/playlists";
        let limit = match self {
            Self::Artist | Self::Following => return,
            Self::Tracks if url.path().ends_with("/reposts/tracks") => "15",
            Self::Tracks if url.path().starts_with("/users/") => "100",
            Self::Sets if !search => "50",
            Self::Artists => "14",
            _ => "30",
        };
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("limit", limit);
        if !matches!(self, Self::Feed) {
            pairs.append_pair("linked_partitioning", "true");
        }
        if !matches!(self, Self::Artists) {
            pairs.append_pair("access", "playable");
        }
        if matches!(self, Self::Sets) {
            pairs.append_pair("show_tracks", "false");
            if let Some(q) = query.filter(|_| search) {
                pairs.append_pair("q", q.trim());
            }
        }
    }

    pub(super) fn response(self, url: &Url, result: &Value) -> Value {
        let next = result
            .get("next_href")
            .and_then(Value::as_str)
            .and_then(|href| next_page(url, href));
        match self {
            Self::Artist => json!({ "artist": artist(result) }),
            Self::Following => json!({ "following": true }),
            Self::Artists => {
                json!({ "artists": collection(result).filter_map(artist).collect::<Vec<_>>() })
            }
            Self::Sets => {
                json!({ "playlists": collection(result).filter_map(public_set).collect::<Vec<_>>() })
            }
            Self::Tracks => {
                json!({ "tracks": collection(result).filter_map(public_track).collect::<Vec<_>>(), "next": next })
            }
            Self::Feed => {
                let mut tracks = Vec::new();
                let mut sets = Vec::new();
                for item in collection(result) {
                    let Some(source) = item.get("origin") else {
                        continue;
                    };
                    match item.get("type").and_then(Value::as_str) {
                        Some("track") => tracks.extend(public_track(source)),
                        Some("playlist") => sets.extend(public_set(source)),
                        _ => {}
                    }
                }
                json!({ "tracks": tracks, "playlists": sets })
            }
        }
    }
}

impl Api {
    pub(super) fn set_following(&mut self, change: Follow) -> Result<Value, ureq::Error> {
        let method = if change.following {
            Method::PUT
        } else {
            Method::DELETE
        };
        let url = format!("{API}/me/followings/{}", change.urn);
        self.authenticated(|api, header| {
            let response = api.transport.request(method.clone(), &url, header, None)?;
            if !response.status().is_success() {
                return Err(ureq::Error::StatusCode(response.status().as_u16()));
            }
            Ok(json!({ "following": change.following }))
        })
    }
}

// Forward only the fields needed for public cards, never a full user object.
pub(super) fn artist(user: &Value) -> Option<Value> {
    let id = user
        .get("urn")
        .and_then(Value::as_str)
        .and_then(artist_id)
        .or_else(|| user.get("id")?.as_u64())
        .filter(|id| *id != 0)?;
    let name = user.get("username")?.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    Some(json!({
        "urn": format!("soundcloud:users:{id}"),
        "name": name,
        "avatar": super::public_image(user.get("avatar_url")),
        "banner": super::public_image(user.pointer("/visuals/visuals/0/visual_url").or_else(|| user.get("header_image_url"))),
        "followers": user.get("followers_count").and_then(Value::as_u64),
        "verified": user.get("verified").or_else(||user.get("is_verified")).and_then(Value::as_bool) == Some(true),
    }))
}

pub(super) fn release_date(item: &Value) -> Option<String> {
    if let Some(date) = item
        .get("release_date")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Some(date.to_string());
    }
    if let Some(year) = item
        .get("release_year")
        .and_then(Value::as_u64)
        .filter(|y| (1000..=9999).contains(y))
    {
        let month = item.get("release_month").and_then(Value::as_u64);
        let day = item.get("release_day").and_then(Value::as_u64);
        return Some(match (month, day) {
            (Some(m @ 1..=12), Some(d @ 1..=31)) => format!("{year:04}-{m:02}-{d:02}"),
            _ => year.to_string(),
        });
    }
    item.get("created_at")?.as_str().map(str::to_owned)
}

fn public_track(value: &Value) -> Option<Value> {
    track(value).filter(|item| item["private"] == false)
}

fn public_set(value: &Value) -> Option<Value> {
    let item = value.get("playlist").unwrap_or(value);
    if item.get("sharing").and_then(Value::as_str) == Some("private")
        || item
            .get("secret_token")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        || item.get("track_count").and_then(Value::as_u64) == Some(0)
    {
        return None;
    }
    let mut list = playlist(item)?;
    urn_id(list.get("urn")?.as_str()?, "soundcloud:playlists:")?;
    let album = item.get("is_album").and_then(Value::as_bool) == Some(true)
        || ["playlist_type", "type"].into_iter().any(|key| {
            item.get(key).and_then(Value::as_str).is_some_and(|kind| {
                matches!(
                    kind.trim().to_ascii_lowercase().as_str(),
                    "album" | "ep" | "single" | "compilation"
                )
            })
        });
    list["album"] = json!(album);
    list["date"] = json!(release_date(item));
    Some(list)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::parse_route;
    use wry::http::Request;

    fn route(path: &str) -> Option<Url> {
        let req = Request::get(path).body(Vec::new()).ok()?;
        match parse_route(&req)? {
            Route::Resource {
                url,
                kind: Resource::Discover(_),
            } => Some(url),
            _ => None,
        }
    }

    #[test]
    fn only_artist_and_playlist_ids_can_select_known_resources() {
        let artist = "soundcloud:users:987";
        for (kind, suffix) in [
            ("artist", ""),
            ("tracks", "/tracks"),
            ("reposts", "/reposts/tracks"),
            ("similar", "/related"),
            ("albums", "/playlists"),
        ] {
            let url = route(&format!("/api/explore?kind={kind}&urn={artist}")).unwrap();
            assert_eq!(url.path(), format!("/users/{artist}{suffix}"));
            assert_eq!(url.host_str(), Some("api.soundcloud.com"));
        }
        let url = route("/api/explore?kind=set&urn=soundcloud:playlists:43&offset=30").unwrap();
        assert_eq!(url.path(), "/playlists/soundcloud:playlists:43/tracks");
        assert!(url.query().unwrap().contains("offset=30"));
        let url = route("/api/explore?kind=playlists&q=R%26B%20%2F%20DJ%3F").unwrap();
        assert!(url
            .query_pairs()
            .any(|(key, value)| key == "q" && value == "R&B / DJ?"));
        assert!(url.query().unwrap().contains("show_tracks=false"));
        for path in [
            "/api/explore?kind=artist&urn=soundcloud:users:5%2Ftracks",
            "/api/explore?kind=artist&urn=soundcloud:tracks:1",
            "/api/explore?kind=artist&urn=soundcloud:users:0",
            "/api/explore?kind=other",
            "/api/explore?kind=playlists&q=%20",
        ] {
            assert!(route(path).is_none());
        }
    }

    #[test]
    fn follow_requires_an_explicit_action_and_a_single_valid_artist() {
        assert!(Follow::parse(br#"{"urn":"soundcloud:users:987","following":true}"#).is_some());
        assert!(Follow::parse(br#"{"urn":"soundcloud:users:987","following":false}"#).is_some());
        for body in [
            r#"{"urn":"soundcloud:users:987"}"#,
            r#"{"urn":"soundcloud:users:0","following":true}"#,
            r#"{"urn":"soundcloud:users:7/likes","following":true}"#,
            r#"{"urn":"soundcloud:users:987","following":false,"id":2}"#,
        ] {
            assert!(Follow::parse(body.as_bytes()).is_none());
        }
        assert!(Discover::Following.needs_account());
        assert!(Discover::Feed.needs_account());
        assert!(!Discover::Artist.needs_account());
    }

    #[test]
    fn artist_card_includes_public_fields_and_no_credentials() {
        let record = json!({"username":"Indigo", "urn":"soundcloud:users:987","followers_count":2400,
            "avatar_url":"https://i1.sndcdn.com/avatars-blue.jpg?track=q", "email":"hidden",
            "visuals":{"visuals":[{"visual_url":"https://example.org/picture.jpg"}]}});
        assert_eq!(
            artist(&record),
            Some(
                json!({"name":"Indigo","urn":"soundcloud:users:987","followers":2400,
            "avatar":"https://i1.sndcdn.com/avatars-blue.jpg","banner":null,"verified":false})
            )
        );
    }

    #[test]
    fn public_artist_tracks_exclude_private_links_and_keep_the_cursor() {
        let url =
            Url::parse("https://api.soundcloud.com/users/soundcloud:users:11/tracks").unwrap();
        let song = json!({"title":"Sunrise", "access":"playable", "urn":"soundcloud:tracks:1",
            "user":{"username":"Rosa","urn":"soundcloud:users:11"},
            "permalink_url":"https://soundcloud.com/act/sunrise"});
        let mut hidden = song.clone();
        hidden["sharing"] = json!("private");
        let mut restricted = song.clone();
        restricted["secret_token"] = json!("private-link");
        let result =
            json!({"collection":[song,hidden,{"track":restricted}],"next_href":"?cursor=abc"});
        let out = Discover::Tracks.response(&url, &result);
        assert_eq!(out["tracks"].as_array().unwrap().len(), 1);
        assert_eq!(out["tracks"][0]["artistInfo"]["urn"], "soundcloud:users:11");
        assert_eq!(out["next"], json!({"key":"cursor","value":"abc"}));
    }

    #[test]
    fn releases_exclude_reposts_private_items_empty_sets_and_previews() {
        let url = Url::parse("https://api.soundcloud.com/me/feed").unwrap();
        let song = json!({"title":"Sunrise", "access":"playable", "urn":"soundcloud:tracks:1",
            "permalink_url":"https://soundcloud.com/act/sunrise","favoritings_count":5,"release_year":2026,"release_month":3,"release_day":12});
        let album = json!({"title":"Sky", "urn":"soundcloud:playlists:1","playlist_type":"Album","track_count":8});
        let feed = json!({"collection":[{"type":"track","origin":song},{"type":"track:repost","origin":song},
            {"type":"track","origin":{"access":"preview","title":"Clip","permalink_url":"https://soundcloud.com/act/clip"}},
            {"type":"playlist","origin":album},
            {"type":"playlist","origin":{"title":"Private","urn":"soundcloud:playlists:2","sharing":"private"}},
            {"type":"playlist","origin":{"title":"Empty","urn":"soundcloud:playlists:3","track_count":0}}]});
        let out = Discover::Feed.response(&url, &feed);
        assert_eq!(out["tracks"].as_array().unwrap().len(), 1);
        assert_eq!(out["tracks"][0]["likes"], 5);
        assert_eq!(out["tracks"][0]["date"], "2026-03-12");
        assert_eq!(out["playlists"].as_array().unwrap().len(), 1);
        assert_eq!(out["playlists"][0]["album"], true);
    }
}
