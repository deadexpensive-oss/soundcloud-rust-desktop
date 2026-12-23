//! Opt-in Windows integration test. No network, files, account or system mixer.
use super::{Curve, Duration, Fade, Instant, MediaPlaybackState, Track};
use windows::{
    core::{Result, HSTRING},
    Media::{Core::MediaSource, Playback::MediaPlayer},
    Security::Cryptography::CryptographicBuffer,
    Storage::Streams::InMemoryRandomAccessStream,
};

fn silent_track(id: u32, hz: u32) -> Result<Track> {
    // Five seconds of mono PCM silence. Disable transport integration and set
    // both volume and mute before attaching any source to this test player.
    let player = MediaPlayer::new()?;
    player.SetAutoPlay(false)?;
    player.CommandManager()?.SetIsEnabled(false)?;
    player.SetIsMuted(true)?;
    player.SetVolume(0.0)?;
    let bytes = 5 * hz * 2;
    let mut wav = b"RIFF".to_vec();
    wav.extend((36 + bytes).to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    wav.extend(hz.to_le_bytes());
    wav.extend((hz * 2).to_le_bytes());
    wav.extend(b"\x02\0\x10\0data");
    wav.extend(bytes.to_le_bytes());
    wav.resize(44 + bytes as usize, 0);
    let stream = InMemoryRandomAccessStream::new()?;
    stream
        .WriteAsync(&CryptographicBuffer::CreateFromByteArray(&wav)?)?
        .join()?;
    stream.Seek(0)?;
    let media = MediaSource::CreateFromStream(&stream, &HSTRING::from("audio/wav"))?;
    player.SetSource(&media)?;
    let session = player.PlaybackSession()?;
    let mut track = Track {
        id,
        _loader: None,
        routed: None,
        player,
        session,
        transport: None,
        opened: false,
        initial_position: 0.0,
        wants_play: true,
        next_update: None,
    };
    track.player.Play()?;
    let deadline = Instant::now() + Duration::from_secs(8);
    while track.session.PlaybackState()? != MediaPlaybackState::Playing
        || track.session.Position()?.Duration < 200_000
    {
        assert!(
            Instant::now() < deadline,
            "silent decoder {id} did not start"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    track.opened = true;
    Ok(track)
}

#[test]
#[ignore = "requires Windows Media Foundation and an audio endpoint"]
fn muted_native_overlap() -> Result<()> {
    let mut active = silent_track(1, 44_100)?;
    let incoming = silent_track(2, 48_000)?;
    let mut fade = Fade::begin(&mut active, incoming, 0.7, Curve::Smooth)
        .expect("first stream ended before the second decoder started");
    assert_eq!((fade.tail.id, active.id), (1, 2));
    let start_old = fade.tail.session.Position()?.Duration;
    let start_new = active.session.Position()?.Duration;
    let mut steps = 0;
    while let Some(next) = fade.step(&active, 0.0) {
        for track in [&fade.tail, &active] {
            assert!(track.player.IsMuted()?);
            assert_eq!(track.player.Volume()?, 0.0);
            assert_eq!(track.session.PlaybackState()?, MediaPlaybackState::Playing);
        }
        steps += 1;
        std::thread::sleep(next.saturating_duration_since(Instant::now()));
    }
    let old_ms = (fade.tail.session.Position()?.Duration - start_old) / 10_000;
    let new_ms = (active.session.Position()?.Duration - start_new) / 10_000;
    println!("overlap: {steps} fade steps, {old_ms} ms outgoing, {new_ms} ms incoming");
    assert!(steps > 1 && old_ms > 300 && new_ms > 300);
    drop(fade);
    let position = active.session.Position()?.Duration;
    std::thread::sleep(Duration::from_millis(180));
    assert!(active.session.Position()?.Duration > position);
    assert!(active.player.IsMuted()?);
    Ok(())
}
