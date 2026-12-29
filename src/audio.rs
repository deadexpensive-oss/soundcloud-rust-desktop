use crate::desktop::AppEvent;
use crate::desktop::NativeUi;
use serde::Deserialize;
use serde_json::json;
use std::time::{Duration, Instant};
use tao::event_loop::EventLoopProxy;
use windows::{
    core::{Result, RuntimeType, HSTRING},
    Foundation::{TimeSpan, TypedEventHandler, Uri},
    Media::{
        Core::MediaSource,
        MediaPlaybackStatus, MediaPlaybackType,
        Playback::{MediaPlaybackSession, MediaPlaybackState, MediaPlayer},
        SystemMediaTransportControls, SystemMediaTransportControlsButton as MediaButton,
        SystemMediaTransportControlsButtonPressedEventArgs,
    },
};

mod mix;
mod routed;

const POSITION_INTERVAL: Duration = Duration::from_millis(250);

// The UI reports a slider position in 0..=1. MediaPlayer expects linear gain.
// Space the audible steps evenly in dB (0.6 dB per percent) and reserve zero for silence.
fn volume_gain(level: f64) -> f64 {
    if !level.is_finite() || level <= 0.0 {
        return 0.0;
    }
    let db = (level.min(1.0) - 1.0) * 60.0;
    10.0_f64.powf(db / 20.0)
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum Command {
    Load {
        id: u32,
        url: String,
        position: f64,
        volume: f64,
        title: String,
        artist: String,
    },
    Clear {
        id: u32,
    },
    Play {
        id: u32,
    },
    Pause {
        id: u32,
    },
    Seek {
        id: u32,
        position: f64,
    },
    Volume {
        id: u32,
        volume: f64,
    },
    Controls {
        previous: bool,
        next: bool,
    },
    MixPrepare {
        id: u32,
        next_id: u32,
        url: String,
    },
    MixStart {
        id: u32,
        next_id: u32,
    },
    MixTake {
        id: u32,
        next_id: u32,
        title: String,
        artist: String,
    },
    MixCommit {
        id: u32,
        next_id: u32,
        seconds: f64,
        curve: mix::Curve,
        title: String,
        artist: String,
    },
    MixCancel {
        id: u32,
    },
}

pub(crate) enum Event {
    Command(Command),
    Prepared {
        id: u32,
        source: Option<routed::Source>,
    },
    Media {
        id: u32,
        notice: Notice,
    },
    Key {
        id: u32,
        key: &'static str,
    },
}

#[derive(Clone, Copy)]
pub(crate) enum Notice {
    Opened,
    State,
    Seeked,
    Ended,
    Failed,
}

pub(crate) struct Output {
    proxy: EventLoopProxy<AppEvent>,
    route: crate::catalog::MediaRoute,
    track: Option<Track>,
    mix: Option<mix::Transition>,
    gain: f64,
    previous: bool,
    next: bool,
}

impl Output {
    pub(crate) fn new(proxy: EventLoopProxy<AppEvent>, route: crate::catalog::MediaRoute) -> Self {
        Self {
            proxy,
            route,
            track: None,
            mix: None,
            gain: 0.0,
            previous: false,
            next: false,
        }
    }

    pub(crate) fn handle(&mut self, event: Event, native_ui: &NativeUi) {
        match event {
            Event::Command(command) => self.command(command, native_ui),
            Event::Prepared { id, source } => {
                if let Some(track) = self.track.as_mut().filter(|track| track.id == id) {
                    if !track.set_routed_source(source) {
                        self.cancel_mix();
                        let track = self.track.as_mut().unwrap();
                        track.notice(Notice::Failed, native_ui);
                    }
                } else if let Some(mix::Transition::Pending(track)) = &mut self.mix {
                    if track.id == id && !track.set_routed_source(source) {
                        self.preload_failed(id, native_ui);
                    }
                }
            }
            Event::Media { id, notice } => {
                if self.track.as_ref().is_some_and(|track| track.id == id) {
                    // A normal end hands the still-paused second source to the
                    // next queue item. Only an overlapping tail can end here.
                    if matches!(notice, Notice::Failed)
                        || (matches!(notice, Notice::Ended)
                            && matches!(self.mix, Some(mix::Transition::Fading(_))))
                    {
                        self.cancel_mix();
                    }
                    self.track.as_mut().unwrap().notice(notice, native_ui);
                } else {
                    self.mix_notice(id, notice, native_ui);
                }
            }
            Event::Key { id, key } => {
                if self.track.as_ref().is_some_and(|track| track.id == id) {
                    publish(native_ui, json!({ "id": id, "key": key }));
                }
            }
        }
    }

    fn command(&mut self, command: Command, native_ui: &NativeUi) {
        let id = match command {
            Command::Load {
                id,
                url,
                position,
                volume,
                title,
                artist,
            } => {
                self.mix = None;
                self.track = None;
                self.gain = volume_gain(volume);
                let stream = url::Url::parse(&url)
                    .ok()
                    .filter(crate::catalog::is_soundcloud_media);
                let Some(stream) = stream else {
                    publish(native_ui, json!({ "id": id, "event": "error" }));
                    return;
                };
                match Track::open(
                    &self.proxy,
                    id,
                    stream,
                    self.route.agent(),
                    position,
                    volume,
                    Some((&title, &artist)),
                ) {
                    Ok(track) => {
                        track.controls(self.previous, self.next);
                        self.track = Some(track);
                    }
                    Err(_) => publish(native_ui, json!({ "id": id, "event": "error" })),
                }
                return;
            }
            Command::Controls { previous, next } => {
                self.previous = previous;
                self.next = next;
                if let Some(track) = &self.track {
                    track.controls(previous, next);
                }
                return;
            }
            Command::Clear { id } => {
                if self.track.as_ref().is_some_and(|track| track.id == id) {
                    self.mix = None;
                    self.track = None;
                }
                return;
            }
            Command::MixPrepare { id, .. }
            | Command::MixStart { id, .. }
            | Command::MixTake { id, .. }
            | Command::MixCommit { id, .. }
            | Command::MixCancel { id } => {
                if self.track.as_ref().is_some_and(|track| track.id == id) {
                    self.mix_command(command, native_ui);
                } else if let Command::MixTake { next_id, .. } = command {
                    publish(native_ui, json!({ "id": next_id, "event": "error" }));
                }
                return;
            }
            Command::Play { id }
            | Command::Pause { id }
            | Command::Seek { id, .. }
            | Command::Volume { id, .. } => id,
        };
        if !self.track.as_ref().is_some_and(|track| track.id == id) {
            return;
        }
        if matches!(command, Command::Pause { .. } | Command::Seek { .. }) {
            self.cancel_mix();
        }
        if let Command::Volume { volume, .. } = command {
            self.gain = volume_gain(volume);
            self.apply_gain();
            return;
        }
        let track = self.track.as_mut().unwrap();
        let result = match command {
            Command::Play { .. } => {
                track.wants_play = true;
                if track.opened {
                    track.player.Play()
                } else {
                    Ok(())
                }
            }
            Command::Pause { .. } => {
                track.wants_play = false;
                track.next_update = None;
                track.set_status(MediaPlaybackStatus::Paused);
                if track.opened {
                    track.player.Pause()
                } else {
                    Ok(())
                }
            }
            Command::Seek { position, .. } => track.seek(position),
            _ => return,
        };
        if result.is_err() {
            self.cancel_mix();
            let track = self.track.as_mut().unwrap();
            track.notice(Notice::Failed, native_ui);
        }
    }

    pub(crate) fn update(&mut self, native_ui: &NativeUi) -> Option<Instant> {
        let fade_tick = self.update_mix();
        let track = self.track.as_mut()?;
        if track.next_update.is_some_and(|next| Instant::now() >= next) {
            track.snapshot("timeupdate", native_ui);
            track.next_update = Some(Instant::now() + POSITION_INTERVAL);
        }
        track.next_update.into_iter().chain(fade_tick).min()
    }
}

struct Track {
    id: u32,
    loader: Option<routed::Loader>,
    routed: Option<routed::Source>,
    player: MediaPlayer,
    session: MediaPlaybackSession,
    transport: Option<SystemMediaTransportControls>,
    opened: bool,
    initial_position: f64,
    wants_play: bool,
    next_update: Option<Instant>,
}

impl Track {
    fn open(
        proxy: &EventLoopProxy<AppEvent>,
        id: u32,
        url: url::Url,
        route: Option<ureq::Agent>,
        position: f64,
        volume: f64,
        metadata: Option<(&str, &str)>,
    ) -> Result<Self> {
        let player = MediaPlayer::new()?;
        let setup: Result<Self> = (|| {
            player.SetAutoPlay(false)?;
            player.SetVolume(volume_gain(volume))?;
            let session = player.PlaybackSession()?;
            player.MediaOpened(&signal(proxy, id, Notice::Opened))?;
            player.MediaFailed(&signal(proxy, id, Notice::Failed))?;
            player.MediaEnded(&signal(proxy, id, Notice::Ended))?;
            session.PlaybackStateChanged(&signal(proxy, id, Notice::State))?;
            session.SeekCompleted(&signal(proxy, id, Notice::Seeked))?;
            let transport = if let Some((title, artist)) = metadata {
                transport_controls(&player, proxy, id, title, artist).ok()
            } else {
                // Only the foreground track should respond to system media keys.
                player.CommandManager()?.SetIsEnabled(false)?;
                None
            };
            let loader = if let Some(client) = route {
                Some(
                    routed::Loader::start(proxy.clone(), id, url, client, metadata.is_none())
                        .map_err(|_| {
                            windows::core::Error::from_hresult(windows::core::HRESULT(
                                0x80004005_u32 as i32,
                            ))
                        })?,
                )
            } else {
                let source =
                    MediaSource::CreateFromUri(&Uri::CreateUri(&HSTRING::from(url.as_str()))?)?;
                player.SetSource(&source)?;
                None
            };
            Ok(Self {
                id,
                loader,
                routed: None,
                player: player.clone(),
                session,
                transport,
                opened: false,
                initial_position: position,
                wants_play: false,
                next_update: None,
            })
        })();
        if setup.is_err() {
            let _ = player.Close();
        }
        setup
    }

    fn set_routed_source(&mut self, source: Option<routed::Source>) -> bool {
        self.routed = source.filter(|s| self.player.SetSource(&s.media).is_ok());
        self.routed.is_some()
    }

    fn controls(&self, previous: bool, next: bool) {
        if let Some(transport) = &self.transport {
            let _ = transport.SetIsPreviousEnabled(previous);
            let _ = transport.SetIsNextEnabled(next);
        }
    }

    fn seek(&self, seconds: f64) -> Result<()> {
        let duration = self.session.NaturalDuration()?.Duration.max(0);
        let ticks = ((seconds.max(0.0) * 10_000_000.0) as i64).min(duration);
        self.session.SetPosition(TimeSpan { Duration: ticks })
    }

    fn notice(&mut self, notice: Notice, native_ui: &NativeUi) {
        match notice {
            Notice::Opened => {
                self.opened = true;
                if self.initial_position > 0.0 {
                    let _ = self.seek(self.initial_position);
                }
                self.snapshot("loadedmetadata", native_ui);
                if self.wants_play && self.player.Play().is_err() {
                    self.notice(Notice::Failed, native_ui);
                } else if !self.wants_play {
                    self.set_status(MediaPlaybackStatus::Paused);
                }
            }
            Notice::Seeked => self.snapshot("seeked", native_ui),
            Notice::Ended | Notice::Failed => {
                self.next_update = None;
                self.set_status(MediaPlaybackStatus::Stopped);
                self.snapshot(
                    if matches!(notice, Notice::Ended) {
                        "ended"
                    } else {
                        "error"
                    },
                    native_ui,
                );
            }
            Notice::State => {
                self.next_update = None;
                match self.session.PlaybackState() {
                    Ok(MediaPlaybackState::Playing) if self.wants_play => {
                        self.next_update = Some(Instant::now() + POSITION_INTERVAL);
                        self.set_status(MediaPlaybackStatus::Playing);
                        self.snapshot("playing", native_ui);
                    }
                    Ok(MediaPlaybackState::Buffering) if self.wants_play => {
                        self.snapshot("waiting", native_ui)
                    }
                    Ok(MediaPlaybackState::Paused) if self.opened && !self.wants_play => {
                        self.set_status(MediaPlaybackStatus::Paused);
                        self.snapshot("timeupdate", native_ui);
                    }
                    _ => {}
                }
            }
        }
    }

    fn set_status(&self, status: MediaPlaybackStatus) {
        if let Some(transport) = &self.transport {
            let _ = transport.SetPlaybackStatus(status);
        }
    }

    fn snapshot(&self, event: &'static str, native_ui: &NativeUi) {
        let seconds = |value: Result<TimeSpan>| {
            value
                .ok()
                .map_or(0.0, |time| time.Duration as f64 / 10_000_000.0)
        };
        publish(
            native_ui,
            json!({
                "id": self.id, "event": event,
                "position": seconds(self.session.Position()),
                "duration": seconds(self.session.NaturalDuration()),
            }),
        );
    }
}

impl Drop for Track {
    fn drop(&mut self) {
        // Unblock a staged HLS deferral before closing Media Foundation.
        drop(self.loader.take());
        if let Some(transport) = &self.transport {
            let _ = transport.SetIsEnabled(false);
        }
        let _ = self.player.Close();
    }
}

fn signal<S: RuntimeType + 'static, A: RuntimeType + 'static>(
    proxy: &EventLoopProxy<AppEvent>,
    id: u32,
    notice: Notice,
) -> TypedEventHandler<S, A> {
    let proxy = proxy.clone();
    TypedEventHandler::new(move |_, _| {
        let _ = proxy.send_event(AppEvent::Audio(Event::Media { id, notice }));
        Ok(())
    })
}

fn transport_controls(
    player: &MediaPlayer,
    proxy: &EventLoopProxy<AppEvent>,
    id: u32,
    title: &str,
    artist: &str,
) -> Result<SystemMediaTransportControls> {
    player.CommandManager()?.SetIsEnabled(false)?;
    let transport = player.SystemMediaTransportControls()?;
    let display = transport.DisplayUpdater()?;
    display.SetType(MediaPlaybackType::Music)?;
    let music = display.MusicProperties()?;
    music.SetTitle(&HSTRING::from(title))?;
    music.SetArtist(&HSTRING::from(artist))?;
    display.Update()?;
    let proxy = proxy.clone();
    transport.ButtonPressed(
        &TypedEventHandler::new(
            move |_,
                  args: windows::core::Ref<
                '_,
                SystemMediaTransportControlsButtonPressedEventArgs,
            >| {
                let Some(args) = args.as_ref() else {
                    return Ok(());
                };
                let key = match args.Button()? {
                    MediaButton::Play => "play",
                    MediaButton::Pause => "pause",
                    MediaButton::Next => "next",
                    MediaButton::Previous => "previous",
                    _ => return Ok(()),
                };
                let _ = proxy.send_event(AppEvent::Audio(Event::Key { id, key }));
                Ok(())
            },
        ),
    )?;
    transport.SetIsPlayEnabled(true)?;
    transport.SetIsPauseEnabled(true)?;
    transport.SetIsEnabled(true)?;
    transport.SetPlaybackStatus(MediaPlaybackStatus::Changing)?;
    Ok(transport)
}

fn publish(native_ui: &NativeUi, message: serde_json::Value) {
    native_ui.emit("audio", &message.to_string());
}

#[cfg(test)]
mod tests {
    use super::volume_gain;

    #[test]
    fn volume_reserves_zero_for_silence_and_never_boosts() {
        assert_eq!(volume_gain(-1.0), 0.0);
        assert_eq!(volume_gain(f64::NAN), 0.0);
        assert_eq!(volume_gain(0.0), 0.0);
        assert_eq!(volume_gain(1.0), 1.0);
        assert_eq!(volume_gain(1.5), 1.0);
    }

    #[test]
    fn volume_steps_are_even_in_decibels() {
        let mut previous = 0.0;
        for percent in 1..=100 {
            let gain = volume_gain(f64::from(percent) / 100.0);
            assert!(gain > previous && gain <= 1.0);
            let expected_db = f64::from(percent - 100) * 0.6;
            assert!((20.0 * gain.log10() - expected_db).abs() < 1e-10);
            previous = gain;
        }
    }
}
