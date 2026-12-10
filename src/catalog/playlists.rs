use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;

use super::{urn_id, Api, API};

const INCOMPLETE_PLAYLIST: ureq::Error = ureq::Error::StatusCode(409);

pub(super) struct PlaylistAddition {
    destination: Destination,
    track_id: u64,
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
}

impl PlaylistAddition {
    pub(super) fn parse(body: &[u8]) -> Option<Self> {
        if body.len() > 1024 {
            return None;
        }
        let selection: PlaylistSelection = serde_json::from_slice(body).ok()?;
        let destination = match (selection.playlist, selection.title) {
            (Some(urn), None) => Destination::Existing(urn_id(&urn, "soundcloud:playlists:")?),
            (None, Some(title)) => {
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
        })
    }
}

impl Api {
    pub(super) fn add_to_playlist(
        &self,
        addition: &PlaylistAddition,
        header: &str,
    ) -> Result<bool, ureq::Error> {
        let playlist_id = match &addition.destination {
            Destination::Existing(id) => id,
            Destination::New(title) => {
                let response = self
                    .catalog_agent
                    .post(format!("{API}/playlists"))
                    .header("Accept", "application/json")
                    .header("Authorization", header)
                    .send_json(json!({ "playlist": {
                        "title": title, "sharing": "private",
                        "tracks": [{ "urn": format!("soundcloud:tracks:{}", addition.track_id) }]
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
        let Some(tracks) = append_track(&current, addition.track_id)? else {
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

fn append_track(playlist: &Value, track_id: u64) -> Result<Option<Vec<Value>>, ureq::Error> {
    let tracks = playlist
        .get("tracks")
        .and_then(Value::as_array)
        .ok_or(INCOMPLETE_PLAYLIST)?;
    if playlist.get("track_count").and_then(Value::as_u64) != Some(tracks.len() as u64) {
        return Err(INCOMPLETE_PLAYLIST);
    }
    // Keep every existing entry, including ones hidden in the playback UI.
    let ids = tracks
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
    if ids.contains(&track_id) {
        return Ok(None);
    }
    Ok(Some(
        ids.into_iter()
            .chain([track_id])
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
        assert_eq!(append_track(&playlist, 17).unwrap(), None);
        let updated = append_track(&playlist, 12).unwrap().unwrap();
        assert_eq!(
            updated,
            [31, 17, 31, 12].map(|id| json!({ "urn": format!("soundcloud:tracks:{id}") }))
        );
    }

    #[test]
    fn never_replaces_a_partial_track_list() {
        for playlist in [
            json!({ "track_count": 2, "tracks": [{ "urn": "soundcloud:tracks:31" }] }),
            json!({ "track_count": 1, "tracks": [{}] }),
        ] {
            assert!(matches!(
                append_track(&playlist, 12),
                Err(ureq::Error::StatusCode(409))
            ));
        }
        let playlist = json!({"track_count": 0, "tracks": [] });
        assert_eq!(
            append_track(&playlist, 12).unwrap().unwrap(),
            [json!({"urn":"soundcloud:tracks:12"})]
        );
    }
}
