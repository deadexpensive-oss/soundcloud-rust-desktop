//! Public SoundCloud links and room invitations. The browser host never starts a
//! player. Manual soundwave:// launches may start one or wake the current window.
mod pipe;

use crate::desktop::AppEvent;
use crate::desktop::NativeUi;
use serde::{Deserialize, Serialize};
use std::{
    env,
    fs::{self, File, TryLockError},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tao::{event_loop::EventLoopProxy, window::Window};
use url::Url;

const CHROME: &str = "chrome-extension://imjkdicmdbldecklppfalkodiiedajei/";
const FIREFOX: &str = "soundwave-links@deadexpensive-oss.github.io";
const MAX_LINK: usize = 2048;

// Room invitations belong to a separate static site. Never derive their
// destination from an account, relay or payment service address.
pub(crate) fn room_page() -> &'static str {
    if option_env!("SOUNDWAVE_SOCIAL_URL").is_some() {
        "https://deadexpensive-oss.github.io/soundcloud-rust-desktop/"
    } else {
        ""
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Target {
    Track(String),
    Room(String),
    Focus,
}

pub(crate) enum Event {
    Ready,
    Open(Target),
}

fn slug(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 255
        && part
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn public_track(raw: &str) -> Option<String> {
    if raw.len() > MAX_LINK
        || raw.contains(['\\', '"'])
        || raw.bytes().any(|b| b.is_ascii_control() || b == b' ')
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query_pairs().any(|(key, _)| {
            matches!(
                key.to_ascii_lowercase().as_str(),
                "secret_token" | "access_token" | "code" | "state"
            )
        })
    {
        return None;
    }
    // Never pass query strings, fragments, private shares or non-track routes.
    let host = url.host_str()?;
    let path = url.path().strip_prefix('/')?.trim_end_matches('/');
    match host {
        "on.soundcloud.com" | "snd.sc" if slug(path) => Some(format!("https://{host}/{path}")),
        "www.soundcloud.com" | "m.soundcloud.com" | "soundcloud.com" => {
            let (author, track) = path.split_once('/')?;
            if !slug(author)
                || !slug(track)
                || matches!(
                    author.to_ascii_lowercase().as_str(),
                    "you"
                        | "discover"
                        | "stream"
                        | "charts"
                        | "search"
                        | "stations"
                        | "settings"
                        | "pages"
                        | "connect"
                        | "oauth"
                        | "login"
                        | "upload"
                        | "messages"
                        | "terms"
                        | "groups"
                        | "tags"
                        | "people"
                        | "notifications"
                )
                || matches!(
                    track.to_ascii_lowercase().as_str(),
                    "sets"
                        | "albums"
                        | "tracks"
                        | "reposts"
                        | "likes"
                        | "following"
                        | "followers"
                        | "popular-tracks"
                        | "comments"
                        | "spotlight"
                )
            {
                return None;
            }
            Some(format!("https://soundcloud.com/{author}/{track}"))
        }
        _ => None,
    }
}

fn parse(raw: &str) -> Option<Target> {
    if raw.len() > MAX_LINK
        || raw.contains(['\\', '"'])
        || raw.bytes().any(|b| b.is_ascii_control())
    {
        return None;
    }
    let Some(rest) = raw.strip_prefix("soundwave://") else {
        return public_track(raw).map(Target::Track);
    };
    if let Some(code) = rest.strip_prefix("room/") {
        let code = code.strip_suffix('/').unwrap_or(code);
        return (code.len() == 8 && code.bytes().all(|c| c.is_ascii_alphanumeric()))
            .then(|| Target::Room(code.to_ascii_uppercase()));
    }
    if let Some(path) = rest.strip_prefix("track/") {
        return public_track(&format!("https://soundcloud.com/{path}")).map(Target::Track);
    }
    let args = rest.strip_prefix("open?")?;
    let mut pairs = url::form_urlencoded::parse(args.as_bytes());
    let (key, value) = pairs.next()?;
    if key != "url" || pairs.next().is_some() {
        return None;
    }
    public_track(&value).map(Target::Track)
}

fn browser_client(args: &[String]) -> bool {
    match args {
        [origin] => origin == CHROME,
        [origin, extra] if origin == CHROME => extra
            .strip_prefix("--parent-window=")
            .is_some_and(|handle| handle.parse::<usize>().is_ok()),
        [manifest, id] => {
            id == FIREFOX
                && Path::new(manifest)
                    .file_name()
                    .is_some_and(|name| name == "soundwave-firefox.json")
        }
        _ => false,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BrowserLink {
    url: String,
}

fn read_native(mut input: impl Read) -> Option<Target> {
    let mut prefix = [0; 4];
    input.read_exact(&mut prefix).ok()?;
    let length = u32::from_ne_bytes(prefix) as usize;
    if !(1..=MAX_LINK + 32).contains(&length) {
        return None;
    }
    let mut data = vec![0; length];
    input.read_exact(&mut data).ok()?;
    let message: BrowserLink = serde_json::from_slice(&data).ok()?;
    public_track(&message.url).map(Target::Track)
}

fn native_host(profile: &Path) {
    let opened = read_native(io::stdin().lock())
        .is_some_and(|target| pipe::forward(profile, target).is_ok());
    let body = if opened {
        r#"{"opened":true}"#
    } else {
        r#"{"opened":false}"#
    };
    let mut out = io::stdout().lock();
    let _ = out
        .write_all(&(body.len() as u32).to_ne_bytes())
        .and_then(|_| out.write_all(body.as_bytes()))
        .and_then(|_| out.flush());
}

pub(crate) struct Inbox {
    _lock: File,
    profile: PathBuf,
    ready: bool,
    pending: Option<Target>,
}

impl Inbox {
    pub fn reset_ui(&mut self) {
        self.ready = false;
        self.pending = None;
    }

    pub fn open(profile: &Path) -> io::Result<Option<Self>> {
        let args: Vec<_> = env::args_os()
            .skip(1)
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        if browser_client(&args) {
            native_host(profile);
            return Ok(None);
        }
        let target = match args.as_slice() {
            [] => None,
            [arg] if arg == "--configure" => None,
            [link] => parse(link),
            [flag, link] if flag == "--open" => parse(link),
            _ => return Ok(None),
        };
        if target.is_none() && !args.is_empty() && args[0] != "--configure" {
            return Ok(None);
        }
        fs::create_dir_all(profile)?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(profile.join("window.lock"))?;
        match lock.try_lock() {
            Ok(()) => Ok(Some(Self {
                _lock: lock,
                profile: profile.to_owned(),
                ready: false,
                pending: target,
            })),
            Err(TryLockError::WouldBlock) => {
                let target = target.unwrap_or(Target::Focus);
                // The first window may still be starting.
                for _ in 0..20 {
                    if pipe::forward(profile, target.clone()).is_ok() {
                        return Ok(None);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(45));
                }
                Err(io::Error::other(
                    "Окно soundwave занято. Откройте ссылку ещё раз.",
                ))
            }
            Err(TryLockError::Error(err)) => Err(err),
        }
    }

    pub fn listen(&self, proxy: EventLoopProxy<AppEvent>) -> io::Result<()> {
        pipe::listen(&self.profile, move |link| {
            proxy.send_event(AppEvent::Link(Event::Open(link))).is_ok()
        })
    }

    pub fn handle(&mut self, event: Event, window: &Window, native_ui: &NativeUi) {
        match event {
            Event::Ready => self.ready = true,
            Event::Open(target) => {
                if window.is_minimized() {
                    window.set_minimized(false);
                }
                window.set_focus();
                if target != Target::Focus {
                    self.pending = Some(target);
                }
            }
        }
        if self.ready {
            if let Some(target) = self.pending.take() {
                if let Ok(value) = serde_json::to_string(&target) {
                    native_ui.emit("link", &value);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_songs_and_valid_invites_are_accepted() {
        let song = Some(Target::Track("https://soundcloud.com/artist/track".into()));
        for value in [
            "https://m.soundcloud.com/artist/track/?utm_source=clipboard#t=2",
            "soundwave://track/artist/track",
            "soundwave://open?url=https%3A%2F%2Fwww.soundcloud.com%2Fartist%2Ftrack",
        ] {
            assert_eq!(parse(value), song);
        }
        assert_eq!(
            parse("soundwave://room/ab90cdef"),
            Some(Target::Room("AB90CDEF".into()))
        );
        assert!(parse("https://on.soundcloud.com/AbC123").is_some());
        for value in [
            "http://soundcloud.com/a/b",
            "https://soundcloud.com@other.example/a/b",
            "https://user@soundcloud.com/a/b",
            "https://soundcloud.com:44/a/b",
            "https://soundcloud.com.example.org/a/b",
            "https://soundcloud.com/user/sets/test",
            "https://soundcloud.com/user/song/s-secret",
            "https://soundcloud.com/a/b?secret_token=1",
            "https://soundcloud.com/you/likes",
            "https://soundcloud.com/a/b%2Fc",
            "soundwave://room/abc",
            "soundwave://room/abcdefgh?token=test",
            "soundwave://room/ab12cdef/xxx",
            "soundwave://open?url=https://soundcloud.com/a/b&url=https://other.example/",
            "soundwave://open?url=file:///test",
            "soundwave://track/a/b\" --configure",
        ] {
            assert_eq!(parse(value), None, "{value}");
        }
    }

    #[test]
    fn native_messages_have_size_and_origin_bounds_and_cannot_join_rooms() {
        assert!(browser_client(&[CHROME.into(), "--parent-window=0".into()]));
        assert!(!browser_client(&["chrome-extension://other/".into()]));
        assert!(read_native([255; 4].as_slice()).is_none());
        for (msg, ok) in [
            (r#"{"url":"https://soundcloud.com/a/b"}"#, true),
            (r#"{"url":"soundwave://room/abcdefgh"}"#, false),
            (
                r#"{"url":"https://soundcloud.com/a/b","action":"run"}"#,
                false,
            ),
        ] {
            let mut frame = (msg.len() as u32).to_ne_bytes().to_vec();
            frame.extend(msg.as_bytes());
            assert_eq!(read_native(frame.as_slice()).is_some(), ok);
        }
    }
}
