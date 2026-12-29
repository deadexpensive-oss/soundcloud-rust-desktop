//! One additional MediaPlayer shared by ordinary preloading and overlaps.
//! Neither decoder exports audio. The NativeUi owns queue order, never the faders.
use super::{
    json, publish, transport_controls, Command, Deserialize, Duration, Instant, MediaPlaybackState,
    Notice, Output, Track, NativeUi,
};

const FADE_STEP: Duration = Duration::from_millis(32);

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Curve {
    Linear,
    Smooth,
    Energy,
}

impl Curve {
    fn levels(self, gain: f64, fraction: f64) -> (f64, f64) {
        let t = fraction.clamp(0.0, 1.0);
        let (outgoing, incoming) = match self {
            Self::Linear => (1.0 - t, t),
            Self::Smooth => {
                let f = t * t * (3.0 - 2.0 * t);
                (1.0 - f, f)
            }
            Self::Energy => {
                let (sine, cosine) = (t * std::f64::consts::FRAC_PI_2).sin_cos();
                (cosine, sine)
            }
        };
        (outgoing * gain, incoming * gain)
    }
}

pub(super) enum Transition {
    Pending(Track),
    Fading(Fade),
}

pub(super) struct Fade {
    tail: Track,
    start: Instant,
    seconds: f64,
    curve: Curve,
    next: Instant,
}

impl Fade {
    fn begin(active: &mut Track, incoming: Track, seconds: f64, curve: Curve) -> Option<Self> {
        let mut tail = std::mem::replace(active, incoming);
        if let Some(controls) = tail.transport.take() {
            let _ = controls.SetIsEnabled(false);
        }
        let left = tail
            .session
            .NaturalDuration()
            .ok()
            .zip(tail.session.Position().ok())
            .map_or(0.0, |(len, pos)| {
                len.Duration.saturating_sub(pos.Duration) as f64 / 1e7
            });
        let seconds = seconds.clamp(0.0, 12.0).min(left);
        let start = Instant::now();
        (seconds > 0.1).then_some(Self {
            tail,
            start,
            seconds,
            curve,
            next: start,
        })
    }

    fn apply(&self, active: &Track, gain: f64) -> windows::core::Result<()> {
        let t = self.start.elapsed().as_secs_f64() / self.seconds;
        let (old, new) = self.curve.levels(gain, t);
        self.tail.player.SetVolume(old)?;
        active.player.SetVolume(new)
    }

    fn step(&mut self, active: &Track, gain: f64) -> Option<Instant> {
        let now = Instant::now();
        if now >= self.next {
            if self.start.elapsed().as_secs_f64() >= self.seconds {
                return None;
            }
            self.apply(active, gain).ok()?;
            self.next = now + FADE_STEP;
        }
        Some(self.next)
    }
}

impl Output {
    pub(super) fn preload_failed(&mut self, next_id: u32, native_ui: &NativeUi) {
        self.cancel_mix();
        if let Some(active) = &self.track {
            publish(
                native_ui,
                json!({ "id": active.id, "event": "mixfailed", "next_id": next_id }),
            );
        }
    }

    pub(super) fn mix_command(&mut self, command: Command, native_ui: &NativeUi) {
        match command {
            Command::MixPrepare { id, next_id, url } => {
                if next_id == id || self.mix.is_some() {
                    publish(
                        native_ui,
                        json!({ "id": id, "event": "mixfailed", "next_id": next_id }),
                    );
                    return;
                }
                let Some(stream) = url::Url::parse(&url)
                    .ok()
                    .filter(crate::catalog::is_soundcloud_media)
                else {
                    self.preload_failed(next_id, native_ui);
                    return;
                };
                if let Ok(track) = Track::open(
                    &self.proxy,
                    next_id,
                    stream,
                    self.route.agent(),
                    0.0,
                    0.0,
                    None,
                ) {
                    self.mix = Some(Transition::Pending(track));
                } else {
                    self.preload_failed(next_id, native_ui);
                }
            }
            Command::MixStart { next_id, .. } => {
                if let Some(Transition::Pending(track)) = &mut self.mix {
                    if track.id == next_id && !track.wants_play {
                        if let Some(loader) = &mut track.loader {
                            loader.activate();
                        }
                        track.wants_play = true;
                        if track.opened && track.player.Play().is_err() {
                            self.preload_failed(next_id, native_ui);
                        }
                    }
                }
            }
            Command::MixTake {
                next_id,
                title,
                artist,
                ..
            } => {
                // A manual skip or natural end does not need to start an
                // overlap. Transfer even a source that is still opening.
                let Some(Transition::Pending(mut next)) = self.mix.take().filter(
                    |state| matches!(state, Transition::Pending(track) if track.id == next_id),
                ) else {
                    self.track = None;
                    publish(native_ui, json!({ "id": next_id, "event": "error" }));
                    return;
                };
                self.track = None;
                next.transport =
                    transport_controls(&next.player, &self.proxy, next_id, &title, &artist).ok();
                next.controls(self.previous, self.next);
                let track = self.track.insert(next);
                if track.activate(self.gain).is_err() {
                    track.notice(Notice::Failed, native_ui);
                } else if track.opened {
                    track.snapshot("loadedmetadata", native_ui);
                    // If the overlap had already started silently, a second
                    // Playing notification is not guaranteed.
                    track.notice(Notice::State, native_ui);
                }
            }
            Command::MixCommit {
                next_id,
                seconds,
                curve,
                title,
                artist,
                ..
            } => {
                // The queue was checked again in JS *after* Windows reported
                // Playing. Until that acknowledgment the old track is at 100%.
                let incoming = match self.mix.take() {
                    Some(Transition::Pending(track)) if track.id == next_id && track.wants_play => {
                        track
                    }
                    _ => {
                        // Failed in the small window between ready and commit.
                        // Let the usual foreground retry reopen this exact song.
                        self.track = None;
                        publish(native_ui, json!({ "id": next_id, "event": "error" }));
                        return;
                    }
                };
                let Some(track) = &mut self.track else { return };
                self.mix = Fade::begin(track, incoming, seconds, curve).map(Transition::Fading);
                track.transport =
                    transport_controls(&track.player, &self.proxy, next_id, &title, &artist).ok();
                track.controls(self.previous, self.next);
                if self.mix.is_none() {
                    let _ = track.player.SetVolume(self.gain);
                }
                track.snapshot("loadedmetadata", native_ui);
                track.notice(Notice::State, native_ui);
            }
            Command::MixCancel { .. } => self.cancel_mix(),
            _ => {}
        }
    }

    pub(super) fn mix_notice(&mut self, id: u32, notice: Notice, native_ui: &NativeUi) {
        let Some(active) = &self.track else { return };
        match &mut self.mix {
            Some(Transition::Pending(track)) if track.id == id => match notice {
                Notice::Opened => {
                    track.opened = true;
                    if track.wants_play && track.player.Play().is_err() {
                        self.preload_failed(id, native_ui);
                    }
                }
                Notice::State
                    if track.wants_play
                        && matches!(
                            track.session.PlaybackState(),
                            Ok(MediaPlaybackState::Playing)
                        ) =>
                {
                    publish(
                        native_ui,
                        json!({
                            "id": active.id, "event": "mixplaying", "next_id": id,
                            "length": track.session.NaturalDuration().map_or(0.0, |t| t.Duration as f64 / 1e7),
                        }),
                    );
                }
                Notice::Failed | Notice::Ended => self.preload_failed(id, native_ui),
                _ => {}
            },
            Some(Transition::Fading(fade)) if fade.tail.id == id => {
                if matches!(notice, Notice::Failed | Notice::Ended) {
                    self.cancel_mix();
                }
            }
            _ => {}
        }
    }

    pub(super) fn cancel_mix(&mut self) {
        if self.mix.take().is_some() {
            self.apply_gain();
        }
    }

    pub(super) fn apply_gain(&mut self) {
        let Some(track) = &self.track else { return };
        if let Some(Transition::Fading(fade)) = &self.mix {
            if fade.apply(track, self.gain).is_ok() {
                return;
            }
            self.mix = None;
        }
        let _ = track.player.SetVolume(self.gain);
    }

    pub(super) fn update_mix(&mut self) -> Option<Instant> {
        let Some(Transition::Fading(fade)) = &mut self.mix else {
            return None;
        };
        let next = fade.step(self.track.as_ref()?, self.gain);
        if next.is_none() {
            self.cancel_mix();
        }
        next
    }
}

impl Track {
    fn activate(&mut self, gain: f64) -> windows::core::Result<()> {
        if let Some(loader) = &mut self.loader {
            loader.activate();
        }
        self.player.SetVolume(gain)?;
        let started = self.wants_play;
        self.wants_play = true;
        if self.opened && !started {
            self.player.Play()?;
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "mix_windows_test.rs"]
mod windows_test;

#[cfg(test)]
mod tests {
    use super::Curve;

    #[test]
    fn fade_keeps_mute_and_master_level() {
        for curve in [Curve::Linear, Curve::Smooth, Curve::Energy] {
            assert_eq!(curve.levels(0.7, -1.0), (0.7, 0.0));
            let (last_out, last_in) = curve.levels(0.7, 1.2);
            assert!(last_out.abs() < 1e-10 && (last_in - 0.7).abs() < 1e-10);
            let mut last = (0.7, 0.0);
            for step in 0..=100 {
                let fraction = step as f64 / 100.0;
                assert_eq!(curve.levels(0.0, fraction), (0.0, 0.0));
                let (outgoing, incoming) = curve.levels(0.7, fraction);
                assert!(outgoing <= last.0 && incoming >= last.1);
                let total = if matches!(curve, Curve::Energy) {
                    outgoing.hypot(incoming)
                } else {
                    outgoing + incoming
                };
                assert!((total - 0.7).abs() < 1e-10);
                last = (outgoing, incoming);
            }
        }
    }
}
