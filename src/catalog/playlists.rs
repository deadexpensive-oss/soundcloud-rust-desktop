use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;

use super::{urn_id, Api, API};

const INCOMPLETE_PLAYLIST: ureq::Error = ureq::Error::StatusCode(409);

pub(super) struct PlaylistEdit {
    destination: Destination,
    track_id: u64,
    pub(super) remove: bool,
}

enum Destination {
    Existing(u64),
    New(String),
}

#[derive(Deserialize)]
struct PlaylistSelection {
    playlist: Option<String>,
    title: Option<String>,
    track: String,
    #[serde(default)]
    remove: bool,
}

impl PlaylistEdit {
    pub(super) fn parse(body: &[u8]) -> Option<Self> {
        if body.len() > 1024 {
            return None;
        }
        let selection: PlaylistSelection = serde_json::from_slice(body).ok()?;
        let destination = match (selection.playlist, selection.title) {
            (Some(urn), None) => Destination::Existing(urn_id(&urn, "soundcloud:playlists:")?),
            (None, Some(title)) if !selection.remove => {
                let title = title.trim();
                if title.is_empty() || title.chars().count() > 80 {
                    return None;
                }
                Destination::New(title.to_owned())
            }
            _ => return None,
        };
        Some(Self {
            destination,
            track_id: urn_id(&selection.track, "soundcloud:tracks:")?,
            remove: selection.remove,
        })
    }
}

impl Api {
    pub(super) fn edit_playlist(
        &self,
        edit: &PlaylistEdit,
        header: &str,
    ) -> Result<bool, ureq::Error> {
        let playlist_id = match &edit.destination {
            Destination::Existing(id) => id,
            Destination::New(title) => {
                let response = self
                    .catalog_agent
                    .post(format!("{API}/playlists"))
                    .header("Accept", "application/json")
                    .header("Authorization", header)
                    .send_json(json!({ "playlist": {
                        "title": title, "sharing": "private",
                        "tracks": [{ "urn": format!("soundcloud:tracks:{}", edit.track_id) }]
                    } }))?;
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
        let Some(tracks) = edit_tracks(&current, edit.track_id, edit.remove)? else {
            return Ok(false);
        };
        let result = self
            .catalog_agent
            .put(address.as_str())
            .header("Accept", "application/json")
            .header("Authorization", header)
            .send_json(json!({ "playlist": { "tracks": tracks } }))?;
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
    Ok(Some(
        ids.into_iter()
            .map(|id| json!({ "urn": format!("soundcloud:tracks:{id}") }))
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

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
