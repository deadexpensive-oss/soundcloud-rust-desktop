use super::{collection, next_page, playlist, track, urn_id, Api, Resource, Route, API};
use serde::Deserialize;
use serde_json::{json, Value};
use ureq::http::Method;
use url::Url;

const FOLLOWING_PAGE: u32 = 30;

#[derive(Clone, Copy)]
pub(super) enum Discover {
    Artist,
    Artists,
    Tracks,
    Latest,
    Sets,
    Feed,
    Following,
    Followings,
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
        matches!(self, Self::Following | Self::Followings | Self::Feed)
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
            "latest" => (
                format!("/users/soundcloud:users:{}/tracks", user()?),
                Self::Latest,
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
            "artist-likes" => (
                format!("/users/soundcloud:users:{}/likes/tracks", user()?),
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
                if q.is_empty() || q.chars().count() > 160 || q.chars().any(char::is_control) {
                    return None;
                }
                ("/playlists".to_owned(), Self::Sets)
            }
            _ => return None,
        };
        Some((path, Resource::Discover(resource)))
    }

    pub(super) fn configure(self, url: &mut Url, query: Option<&str>, queue_page: bool) {
        let search = url.path() == "/playlists";
        if matches!(self, Self::Followings) {
            // This endpoint lists users and accepts only limit and offset.
            url.query_pairs_mut()
                .append_pair("limit", &FOLLOWING_PAGE.to_string());
            return;
        }
        let limit = match self {
            Self::Artist | Self::Following => return,
            Self::Latest => "8",
            Self::Tracks if queue_page => "100",
            Self::Tracks if url.path().ends_with("/reposts/tracks") => "15",
            Self::Tracks if url.path().ends_with("/likes/tracks") => "30",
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
            Self::Artists | Self::Followings => {
                let mut next = next;
                if matches!(self, Self::Followings)
                    && result.get("next_href").is_none()
                    && collection(result).count() == FOLLOWING_PAGE as usize
                {
                    let offset = url
                        .query_pairs()
                        .find(|(k, _)| k == "offset")
                        .and_then(|(_, n)| n.parse::<u32>().ok())
                        .unwrap_or_default();
                    next = offset
                        .checked_add(FOLLOWING_PAGE)
                        .map(|offset| super::NextPage {
                            key: "offset".into(),
                            value: offset.to_string(),
                        });
                }
                let artists: Vec<_> = collection(result)
                    .filter_map(|u| artist(u.get("user").unwrap_or(u)))
                    .collect();
                json!({ "artists": artists, "next": next })
            }
            Self::Sets => {
                json!({ "playlists": collection(result).filter_map(public_set).collect::<Vec<_>>(), "next": next })
            }
            Self::Tracks | Self::Latest => {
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
pub(super) fn user_id(user: &Value) -> Option<u64> {
    user.get("urn")
        .and_then(Value::as_str)
        .and_then(artist_id)
        .or_else(|| {
            let id = user.get("id")?;
            id.as_u64().or_else(|| id.as_str()?.parse().ok())
        })
        .filter(|id| *id != 0)
}

pub(super) fn artist(user: &Value) -> Option<Value> {
    let id = user_id(user)?;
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
    use http::Request;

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
    fn subscription_pages_use_account_identity_and_stop_when_the_list_ends() {
        let url = route("/api/library?section=following&offset=30").unwrap();
        assert_eq!(url.path(), "/me/followings");
        assert_eq!(url.query(), Some("limit=30&offset=30"));
        assert!(Discover::Followings.needs_account());
        let people: Vec<_> = (1..=FOLLOWING_PAGE)
            .map(|n| json!({"id":n.to_string(), "username":format!("Artist {n}"),"email":"not-forwarded"}))
            .collect();
        let data = Discover::Followings.response(&url, &json!(people));
        assert_eq!(data["artists"][0]["urn"], "soundcloud:users:1");
        assert!(data["artists"][0].get("email").is_none());
        assert_eq!(data["next"], json!({"key":"offset","value":"60"}));
        let last =
            Discover::Followings.response(&url, &json!({"collection":people,"next_href":null}));
        assert!(last["next"].is_null());
        let short =
            Discover::Followings.response(&url, &json!([{"user":{"username":"New","id":90}}]));
        assert!(short["next"].is_null());
        assert_eq!(short["artists"][0]["name"], "New");
        let recent = route("/api/explore?kind=latest&urn=soundcloud:users:34").unwrap();
        assert_eq!(recent.path(), "/users/soundcloud:users:34/tracks");
        assert!(recent
            .query_pairs()
            .any(|(key, value)| key == "limit" && value == "8"));
        assert!(route("/api/explore?kind=latest&urn=soundcloud:tracks:34").is_none());
        let request = Request::get("/api/library?section=following-tracks")
            .body(Vec::new())
            .unwrap();
        assert!(
            matches!(parse_route(&request), Some(Route::Resource { url, kind: Resource::Tracks })
            if url.path() == "/me/followings/tracks")
        );
    }

    #[test]
    fn global_search_preserves_keywords_and_filters_private_playlists() {
        let url = route("/api/catalog?kind=playlists&q=R%26B%20%3F&cursor=next").unwrap();
        assert_eq!(url.path(), "/playlists");
        assert!(url.query_pairs().any(|(k, v)| k == "q" && v == "R&B ?"));
        assert!(url.query_pairs().any(|(k, v)| k == "cursor" && v == "next"));
        assert!(url
            .query_pairs()
            .any(|(k, v)| k == "show_tracks" && v == "false"));
        let response = json!({"collection":[
            {"title":"Public","urn":"soundcloud:playlists:1","track_count":35},
            {"title":"Private","urn":"soundcloud:playlists:2","sharing":"private"},
            {"title":"Secret","urn":"soundcloud:playlists:3","secret_token":"redacted"},
            {"title":"Empty","urn":"soundcloud:playlists:4","track_count":0}
        ], "next_href":"?cursor=second"});
        let data = Discover::Sets.response(&url, &response);
        assert_eq!(data["playlists"].as_array().unwrap().len(), 1);
        assert_eq!(data["playlists"][0]["title"], "Public");
        assert_eq!(data["next"], json!({"key":"cursor","value":"second"}));
        for path in [
            "/api/catalog?q=test&section=likes",
            "/api/catalog?q=test&kind=tracks",
        ] {
            let request = Request::get(path).body(Vec::new()).unwrap();
            assert!(
                matches!(parse_route(&request),Some(Route::Resource {url,kind:Resource::Search}) if url.path()=="/tracks")
            );
        }
        for path in [
            "/api/catalog?kind=playlists&q=%0Dfoo%0Abar",
            "/api/catalog?kind=users&q=x",
            "/api/catalog?kind=playlists&q=%20",
        ] {
            let request = Request::get(path).body(Vec::new()).unwrap();
            assert!(parse_route(&request).is_none());
        }
    }

    #[test]
    fn queue_batch_limit_is_reserved_for_playlist_tracks() {
        let set = "soundcloud:playlists:41";
        for path in ["/api/explore?kind=set", "/api/library?section=playlist"] {
            for (params, limit) in [("", "30"), ("&queue=1&offset=30", "100")] {
                let req = Request::get(format!("{path}&urn={set}{params}"))
                    .body(Vec::new())
                    .unwrap();
                let Some(Route::Resource { url, .. }) = parse_route(&req) else {
                    panic!("missing playlist")
                };
                assert_eq!(url.path(), format!("/playlists/{set}/tracks"));
                assert!(url.query_pairs().any(|(k, v)| k == "limit" && v == limit));
                assert!(!url.query_pairs().any(|(k, _)| k == "queue"));
            }
        }
        let likes =
            route("/api/explore?kind=artist-likes&urn=soundcloud:users:55&queue=1").unwrap();
        assert_eq!(likes.path(), "/users/soundcloud:users:55/likes/tracks");
        assert!(likes.query_pairs().any(|(k, v)| k == "limit" && v == "30"));
        assert!(route("/api/explore?kind=artist-likes&urn=soundcloud:tracks:55").is_none());
    }

    #[test]
    fn only_artist_and_playlist_ids_can_select_known_resources() {
        let artist = "soundcloud:users:987";
        for (kind, suffix) in [
            ("artist", ""),
            ("tracks", "/tracks"),
            ("reposts", "/reposts/tracks"),
            ("artist-likes", "/likes/tracks"),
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
