use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use ureq::http::Method;
use url::Url;

use super::{urn_id, Api, API};

const INCOMPLETE_PLAYLIST: ureq::Error = ureq::Error::StatusCode(409);
const MAX_IMPORT_TRACKS: usize = 500;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DeletePlaylist {
    playlist: String,
    title: String,
    scope: String,
}

impl DeletePlaylist {
    pub(super) fn parse(body: &[u8]) -> Option<Self> {
        if body.len() > 4096 {
            return None;
        }
        let request: Self = serde_json::from_slice(body).ok()?;
        let id = urn_id(&request.playlist, "soundcloud:playlists:")?;
        (request.playlist == format!("soundcloud:playlists:{id}")
            && !request.title.trim().is_empty()
            && request.scope.len() == 64
            && request.scope.bytes().all(|b| b.is_ascii_hexdigit()))
        .then_some(request)
    }

    fn verify(&self, resource: &Value) -> Result<(), ureq::Error> {
        let item = resource.get("playlist").unwrap_or(resource);
        let id = item
            .get("urn")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                Some(format!(
                    "soundcloud:playlists:{}",
                    item.get("id")?.as_u64()?
                ))
            });
        if id.as_ref() != Some(&self.playlist)
            || item["title"].as_str() != Some(self.title.as_str())
        {
            return Err(ureq::Error::StatusCode(409));
        }
        // Compare the stable, profile-scoped ID, never the displayed artist name.
        let owner = super::discovery::user_id(&item["user"])
            .or_else(|| {
                super::discovery::user_id(&json!({"urn":item["user_urn"],"id":item["user_id"]}))
            })
            .ok_or(ureq::Error::StatusCode(403))?;
        let owner_scope = super::player_profile(&json!({"id":owner}));
        if owner_scope["waveScope"].as_str() != Some(self.scope.as_str()) {
            return Err(ureq::Error::StatusCode(403));
        }
        Ok(())
    }
}

pub(super) struct PlaylistEdit {
    destination: Destination,
    pub(super) remove: bool,
}

enum Destination {
    Existing { playlist_id: u64, track_id: u64 },
    New { title: String, track_ids: Vec<u64> },
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum PlaylistSelection {
    Single {
        playlist: Option<String>,
        title: Option<String>,
        track: String,
        #[serde(default)]
        remove: bool,
    },
    Import {
        title: String,
        tracks: Vec<String>,
    },
}

impl PlaylistEdit {
    pub(super) fn parse(body: &[u8]) -> Option<Self> {
        // Allow 500 full-length URNs but keep the smaller bound for single edits.
        if body.len() > 32 * 1024 {
            return None;
        }
        let (title, track_ids) = match serde_json::from_slice(body).ok()? {
            PlaylistSelection::Single {
                playlist,
                title,
                track,
                remove,
            } if body.len() <= 1024 => {
                let track_id = urn_id(&track, "soundcloud:tracks:")?;
                match (playlist, title) {
                    (Some(urn), None) => {
                        return Some(Self {
                            destination: Destination::Existing {
                                playlist_id: urn_id(&urn, "soundcloud:playlists:")?,
                                track_id,
                            },
                            remove,
                        })
                    }
                    (None, Some(title)) if !remove => (title, vec![track_id]),
                    _ => return None,
                }
            }
            PlaylistSelection::Import { title, tracks }
                if (1..=MAX_IMPORT_TRACKS).contains(&tracks.len())
                    && !title.contains(char::is_control) =>
            {
                let mut seen = HashSet::with_capacity(tracks.len());
                let mut ids = Vec::with_capacity(tracks.len());
                for urn in tracks {
                    let id = urn_id(&urn, "soundcloud:tracks:")?;
                    if urn != format!("soundcloud:tracks:{id}") || !seen.insert(id) {
                        return None;
                    }
                    ids.push(id);
                }
                (title, ids)
            }
            _ => return None,
        };
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 80 {
            return None;
        }
        Some(Self {
            destination: Destination::New {
                title: title.to_owned(),
                track_ids,
            },
            remove: false,
        })
    }
}

fn private_playlist(title: &str, track_ids: &[u64]) -> Value {
    json!({ "playlist": {
        "title": title, "sharing": "private",
        "tracks": playlist_tracks(track_ids),
    } })
}

fn playlist_tracks(ids: &[u64]) -> Vec<Value> {
    ids.iter()
        .map(|id| json!({ "urn": format!("soundcloud:tracks:{id}") }))
        .collect()
}

impl Api {
    pub(super) fn delete_playlist(&mut self, request: &DeletePlaylist) -> Result<(), ureq::Error> {
        if self.account.is_none() || self.checked_scope.as_ref() != Some(&request.scope) {
            return Err(ureq::Error::StatusCode(409));
        }
        let address = format!("{API}/playlists/{}", request.playlist);
        let mut metadata = Url::parse(&address).expect("fixed SoundCloud API URL");
        metadata
            .query_pairs_mut()
            .append_pair("show_tracks", "false");
        // Refresh credentials only on the read. A timed-out deletion must never be replayed.
        let header = self.authenticated(|api, header| {
            let item = api.get_json(&metadata, header)?;
            request.verify(&item)?;
            Ok(header.to_owned())
        })?;
        let reply = self
            .transport
            .request(Method::DELETE, &address, &header, None)?;
        if !matches!(reply.status().as_u16(), 200 | 204) {
            return Err(ureq::Error::StatusCode(reply.status().as_u16()));
        }
        Ok(())
    }

    pub(super) fn edit_playlist(
        &self,
        edit: &PlaylistEdit,
        header: &str,
    ) -> Result<bool, ureq::Error> {
        let (playlist_id, track_id) = match &edit.destination {
            Destination::Existing {
                playlist_id,
                track_id,
            } => (*playlist_id, *track_id),
            Destination::New { title, track_ids } => {
                let response = self.transport.request(
                    Method::POST,
                    &format!("{API}/playlists"),
                    header,
                    Some(private_playlist(title, track_ids)),
                )?;
                return if response.status().is_success() {
                    Ok(true)
                } else {
                    Err(ureq::Error::StatusCode(response.status().as_u16()))
                };
            }
        };
        let address = format!("{API}/playlists/soundcloud:playlists:{playlist_id}");
        let mut with_tracks = Url::parse(&address).expect("fixed SoundCloud API URL");
        with_tracks
            .query_pairs_mut()
            .append_pair("show_tracks", "true")
            .append_pair("access", "playable,preview,blocked");
        let current = self.get_json(&with_tracks, header)?;
        let Some(tracks) = edit_tracks(&current, track_id, edit.remove)? else {
            return Ok(false);
        };
        let result = self.transport.request(
            Method::PUT,
            address.as_str(),
            header,
            Some(json!({ "playlist": { "tracks": tracks } })),
        )?;
        if !result.status().is_success() {
            return Err(ureq::Error::StatusCode(result.status().as_u16()));
        }
        Ok(true)
    }
}

fn edit_tracks(
    playlist: &Value,
    track_id: u64,
    remove: bool,
) -> Result<Option<Vec<Value>>, ureq::Error> {
    let tracks = playlist
        .get("tracks")
        .and_then(Value::as_array)
        .ok_or(INCOMPLETE_PLAYLIST)?;
    if playlist.get("track_count").and_then(Value::as_u64) != Some(tracks.len() as u64) {
        return Err(INCOMPLETE_PLAYLIST);
    }
    // Keep every existing entry, including ones hidden in the playback UI.
    let mut ids = tracks
        .iter()
        .map(|track| {
            track
                .get("urn")
                .and_then(Value::as_str)
                .and_then(|urn| urn_id(urn, "soundcloud:tracks:"))
                .or_else(|| track.get("id").and_then(Value::as_u64).filter(|&id| id > 0))
                .ok_or(INCOMPLETE_PLAYLIST)
        })
        .collect::<Result<Vec<_>, _>>()?;
    if ids.contains(&track_id) != remove {
        return Ok(None);
    }
    if remove {
        ids.retain(|&id| id != track_id);
    } else {
        ids.push(track_id);
    }
    Ok(Some(playlist_tracks(&ids)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(value: Value) -> Option<PlaylistEdit> {
        PlaylistEdit::parse(&serde_json::to_vec(&value).unwrap())
    }

    #[test]
    fn import_creates_one_private_playlist_in_source_order() {
        let edit = parse(json!({
            "title": "  Дорога домой  ",
            "tracks": ["soundcloud:tracks:31", "soundcloud:tracks:7", "soundcloud:tracks:19"]
        }))
        .unwrap();
        assert!(!edit.remove);
        let Destination::New { title, track_ids } = edit.destination else {
            panic!()
        };
        assert_eq!(
            private_playlist(&title, &track_ids),
            json!({
                "playlist": {
                    "title": "Дорога домой", "sharing": "private",
                    "tracks": [
                        {"urn": "soundcloud:tracks:31"},
                        {"urn": "soundcloud:tracks:7"},
                        {"urn": "soundcloud:tracks:19"}
                    ]
                }
            })
        );
    }

    #[test]
    fn import_limits_count_and_title_before_sending() {
        let tracks: Vec<_> = (0..500)
            .map(|i| format!("soundcloud:tracks:{}", u64::MAX - i))
            .collect();
        let mut input = json!({"title": "я".repeat(80), "tracks": tracks});
        let edit = parse(input.clone()).unwrap();
        assert!(
            matches!(edit.destination, Destination::New { track_ids, .. } if track_ids.len() == 500)
        );
        input["tracks"]
            .as_array_mut()
            .unwrap()
            .push(json!("soundcloud:tracks:1"));
        assert!(parse(input).is_none());
        assert!(parse(json!({"title":"Set", "tracks":[]})).is_none());
        for title in ["  ".to_owned(), "я".repeat(81), "bad\nname".to_owned()] {
            assert!(parse(json!({"title": title, "tracks":["soundcloud:tracks:1"]})).is_none());
        }
    }

    #[test]
    fn import_rejects_ambiguous_edits_and_invalid_or_duplicate_tracks() {
        let input = json!({"title":"Set", "tracks":["soundcloud:tracks:1"]});
        assert!(parse(input.clone()).is_some());
        for (field, value) in [
            ("track", json!("soundcloud:tracks:2")),
            ("remove", json!(false)),
            ("remove", json!(true)),
            ("playlist", json!("soundcloud:playlists:2")),
            ("sharing", json!("public")),
        ] {
            let mut mixed = input.clone();
            mixed[field] = value;
            assert!(parse(mixed).is_none(), "{field}");
        }
        for track in [
            "soundcloud:tracks:1",
            "soundcloud:tracks:0",
            "soundcloud:tracks:+3",
            "soundcloud:tracks:03",
            "soundcloud:tracks:18446744073709551616",
            "soundcloud:playlists:3",
            "soundcloud:tracks:3?token=4",
            "https://soundcloud.com/a/b",
        ] {
            assert!(
                parse(json!({"title":"Set", "tracks":["soundcloud:tracks:1", track]})).is_none(),
                "{track}"
            );
        }
    }

    #[test]
    fn single_track_edits_keep_the_existing_destinations() {
        let edit = parse(json!({"title":"Set", "track":"soundcloud:tracks:42"})).unwrap();
        assert!(
            matches!(edit.destination, Destination::New { track_ids, .. } if track_ids == [42])
        );
        for remove in [false, true] {
            let edit = parse(json!({
                "playlist":"soundcloud:playlists:9", "track":"soundcloud:tracks:42", "remove":remove
            }))
            .unwrap();
            assert_eq!(edit.remove, remove);
            assert!(matches!(
                edit.destination,
                Destination::Existing {
                    playlist_id: 9,
                    track_id: 42
                }
            ));
        }
        assert!(
            parse(json!({"title":"Set","track":"soundcloud:tracks:1","remove":true})).is_none()
        );
    }

    #[test]
    fn appends_once_and_preserves_order_and_restricted_entries() {
        let playlist = json!({ "track_count": 3, "tracks": [
            { "urn": "soundcloud:tracks:31", "access": "blocked" },
            { "id": 17, "access": "preview" },
            { "urn": "soundcloud:tracks:31", "access": "blocked" }
        ] });
        assert_eq!(edit_tracks(&playlist, 17, false).unwrap(), None);
        let updated = edit_tracks(&playlist, 12, false).unwrap().unwrap();
        assert_eq!(
            updated,
            [31, 17, 31, 12].map(|id| json!({ "urn": format!("soundcloud:tracks:{id}") }))
        );
    }

    #[test]
    fn removes_only_the_requested_track_and_keeps_restricted_entries() {
        let playlist = json!({ "track_count": 4, "tracks": [
            { "id": 12 }, { "id": 31, "access": "blocked" },
            { "id": 12 }, { "id": 17, "access": "preview" }
        ] });
        assert_eq!(edit_tracks(&playlist, 42, true).unwrap(), None);
        assert_eq!(
            edit_tracks(&playlist, 12, true).unwrap().unwrap(),
            [31, 17].map(|id| json!({ "urn": format!("soundcloud:tracks:{id}") }))
        );
        let single = json!({ "track_count": 1, "tracks": [{ "id": 12 }] });
        assert!(edit_tracks(&single, 12, true).unwrap().unwrap().is_empty());
    }

    #[test]
    fn never_replaces_a_partial_track_list() {
        for playlist in [
            json!({ "track_count": 2, "tracks": [{ "urn": "soundcloud:tracks:31" }] }),
            json!({ "track_count": 1, "tracks": [{}] }),
        ] {
            for remove in [false, true] {
                assert!(matches!(
                    edit_tracks(&playlist, 12, remove),
                    Err(ureq::Error::StatusCode(409))
                ));
            }
        }
        let playlist = json!({"track_count": 0, "tracks": [] });
        assert_eq!(
            edit_tracks(&playlist, 12, false).unwrap().unwrap(),
            [json!({"urn":"soundcloud:tracks:12"})]
        );
    }
}

#[cfg(test)]
mod deletion_tests {
    use super::*;
    #[test]
    fn playlist_delete_only_after_matching_urn_title_and_authenticated_owner() {
        let scope = super::super::player_profile(&json!({"id":8}))["waveScope"].clone();
        let body = json!({"title":"Лето","playlist":"soundcloud:playlists:17","scope":scope});
        let deletion = DeletePlaylist::parse(&serde_json::to_vec(&body).unwrap()).unwrap();
        let current = json!({"urn":"soundcloud:playlists:17","title":"Лето","user":{"urn":"soundcloud:users:8"}});
        assert!(deletion.verify(&current).is_ok());
        assert!(deletion
            .verify(&json!({"id":17,"title":"Лето","user_id":8}))
            .is_ok());
        for (field, wrong) in [
            ("title", json!("Осень")),
            ("urn", json!("soundcloud:playlists:18")),
            ("user", json!({"id":9})),
            ("user", Value::Null),
        ] {
            let mut item = current.clone();
            item[field] = wrong;
            assert!(deletion.verify(&item).is_err());
        }
        for urn in [
            "",
            "17",
            "soundcloud:playlists:0",
            "soundcloud:system-playlists:17",
            "soundcloud:playlists:017",
            "soundcloud:playlists:17/tracks",
            "soundcloud:playlists:17?x",
        ] {
            let mut invalid = body.clone();
            invalid["playlist"] = json!(urn);
            assert!(DeletePlaylist::parse(&serde_json::to_vec(&invalid).unwrap()).is_none());
        }
        let mut extra = body;
        extra["owner"] = json!(true);
        assert!(DeletePlaylist::parse(&serde_json::to_vec(&extra).unwrap()).is_none());
    }
}
