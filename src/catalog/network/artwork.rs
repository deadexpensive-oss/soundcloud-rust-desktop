//! Public cover images only. Keep the WebView's native lazy image loading,
//! while using the selected resolver and proxy outside system mode.
use std::{
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use wry::RequestAsyncResponder;

use super::{new_agent, Matcher, Mode};
use crate::desktop::response;

struct Job {
    path: String,
    responder: RequestAsyncResponder,
}

pub(super) struct Queue(mpsc::SyncSender<Job>);

impl Queue {
    pub(super) fn new(mode: Arc<Mutex<Mode>>) -> Self {
        let (send, receive) = mpsc::sync_channel::<Job>(64);
        let jobs = Arc::new(Mutex::new(receive));
        // Independent of the catalog, audio decoder and UI. Two concurrent
        // downloads at most, no timer or work while the library is idle.
        for _ in 0..2 {
            let jobs = jobs.clone();
            let mode = mode.clone();
            let _ = std::thread::Builder::new()
                .name("cover".into())
                .spawn(move || {
                    let mut connection: Option<(Mode, ureq::Agent)> = None;
                    loop {
                        let job = jobs.lock().unwrap().recv();
                        let Ok(Job { path, responder }) = job else {
                            break;
                        };
                        let selected = *mode.lock().unwrap();
                        if selected == Mode::System {
                            unavailable(responder);
                            continue;
                        }
                        if connection
                            .as_ref()
                            .is_none_or(|(last, _)| *last != selected)
                        {
                            connection = Some((
                                selected,
                                new_agent(selected.proxy(&Matcher::from_system())),
                            ));
                        }
                        let client = &connection.as_ref().unwrap().1;
                        if let Some((kind, bytes)) = download(client, &path) {
                            let mut result = response(200, kind, bytes);
                            result
                                .headers_mut()
                                .insert("Cache-Control", "private, max-age=900".parse().unwrap());
                            responder.respond(result);
                        } else {
                            unavailable(responder);
                        }
                    }
                });
        }
        Self(send)
    }

    pub(super) fn request(&self, path: &str, responder: RequestAsyncResponder) {
        if !allowed(path) {
            unavailable(responder);
            return;
        }
        if let Err(mpsc::TrySendError::Full(job) | mpsc::TrySendError::Disconnected(job)) =
            self.0.try_send(Job {
                path: path.into(),
                responder,
            })
        {
            unavailable(job.responder);
        }
    }
}

fn allowed(path: &str) -> bool {
    let Some((host, file)) = path.split_once('/') else {
        return false;
    };
    matches!(host, "i1.sndcdn.com" | "i2.sndcdn.com")
        && (5..=320).contains(&file.len())
        && file
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && matches!(
            file.rsplit_once('.'),
            Some((_, "jpg" | "jpeg" | "png" | "webp"))
        )
}

fn download(client: &ureq::Agent, path: &str) -> Option<(&'static str, Vec<u8>)> {
    let mut result = client
        .get(format!("https://{path}"))
        .config()
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(4)))
        .build()
        .call()
        .ok()?;
    if result.status() != 200 {
        return None;
    }
    let kind = match result
        .headers()
        .get("Content-Type")?
        .to_str()
        .ok()?
        .split(';')
        .next()?
    {
        "image/jpeg" => "image/jpeg",
        "image/png" => "image/png",
        "image/webp" => "image/webp",
        _ => return None,
    };
    let bytes = result
        .body_mut()
        .with_config()
        .limit(2 * 1024 * 1024)
        .read_to_vec()
        .ok()?;
    Some((kind, bytes))
}

fn unavailable(responder: RequestAsyncResponder) {
    responder.respond(response(404, "text/plain", Vec::new()));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_unsigned_public_image_files_can_be_requested() {
        for file in [
            "i1.sndcdn.com/avatars-a_b-large.jpg",
            "i2.sndcdn.com/artworks-123-t500x500.png",
        ] {
            assert!(allowed(file));
        }
        for file in [
            "i2.sndcdn.com.evil.example/a.jpg",
            "i1.sndcdn.com@127.0.0.1/a.jpg",
            "i1.sndcdn.com:443/a.jpg",
            "i1.sndcdn.com/a.jpg?key=private",
            "i1.sndcdn.com/../a.jpg",
            "i1.sndcdn.com/%2fa.jpg",
            "i1.sndcdn.com/art.svg",
            "media.sndcdn.com/stream.m3u8",
            "i2.sndcdn.com/track.mp3",
        ] {
            assert!(!allowed(file));
        }
    }
}
