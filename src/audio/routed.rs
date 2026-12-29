//! Feed Windows' HLS decoder through the selected HTTPS client. No TCP listener,
//! disk cache, catalog token or long-running process is needed for audio.
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
        Arc,
    },
    time::{Duration, Instant},
};
use tao::event_loop::EventLoopProxy;
use url::Url;
use windows::{
    core::{Result, HSTRING},
    Foundation::{TypedEventHandler, Uri},
    Media::{
        Core::MediaSource,
        Streaming::Adaptive::{
            AdaptiveMediaSource, AdaptiveMediaSourceDownloadRequestedDeferral as Deferral,
            AdaptiveMediaSourceDownloadRequestedEventArgs as Request,
            AdaptiveMediaSourceResourceType as Resource,
        },
    },
    Security::Cryptography::CryptographicBuffer,
    Storage::Streams::InMemoryRandomAccessStream,
};

use super::{AppEvent, Event};

const MANIFEST_LIMIT: u64 = 2 * 1024 * 1024;
const PART_LIMIT: u64 = 4 * 1024 * 1024;
const CACHE_BYTES: usize = 512 * 1024;
const CACHE_PARTS: usize = 4;
const WARM_PARTS: usize = 6;

// A paused AdaptiveMediaSource can ask for most of a short track. Stop before
// the next network read once the staged decoder has a short head start.
// Only the HLS thread waits, never the UI or the currently playing stream.
struct Warmup {
    wake: Option<Receiver<()>>,
    parts: usize,
    bytes: usize,
}

impl Warmup {
    fn new(staged: bool) -> (Option<SyncSender<()>>, Self) {
        let (activate, wake) = if staged {
            let (tx, rx) = sync_channel(1);
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        (
            activate,
            Self {
                wake,
                parts: 0,
                bytes: 0,
            },
        )
    }

    fn before_read(&mut self) -> bool {
        if self.parts >= WARM_PARTS || self.bytes >= CACHE_BYTES {
            if let Some(wake) = self.wake.take() {
                return wake.recv().is_ok();
            }
        }
        true
    }

    fn received(&mut self, size: usize) {
        if self.wake.is_some() {
            self.bytes += size;
            self.parts += 1;
        }
    }
}

// Only recent media segments in the lifetime of one decoder. Never share
// signed URLs, encryption material or bytes between users, routes or songs.
#[derive(Default)]
struct SegmentCache {
    parts: VecDeque<(Url, Option<String>, Box<[u8]>)>,
    bytes: usize,
}

impl SegmentCache {
    fn get(&self, url: &Url, range: Option<&str>) -> Option<&[u8]> {
        self.parts
            .iter()
            .find(|(u, r, _)| u == url && r.as_deref() == range)
            .map(|(_, _, data)| data.as_ref())
    }

    fn insert(&mut self, url: Url, range: Option<String>, bytes: Vec<u8>) {
        if bytes.len() > CACHE_BYTES || bytes.is_empty() || url.as_str().len() > 4096 {
            return;
        }
        while self.parts.len() >= CACHE_PARTS || self.bytes + bytes.len() > CACHE_BYTES {
            let Some((_, _, old)) = self.parts.pop_front() else {
                break;
            };
            self.bytes -= old.len();
        }
        self.bytes += bytes.len();
        self.parts.push_back((url, range, bytes.into_boxed_slice()));
    }
}

fn range_header(offset: Option<u64>, length: Option<u64>) -> Option<String> {
    let start = offset.unwrap_or_default();
    match length {
        Some(1..=PART_LIMIT) => {
            let end = start.checked_add(length? - 1)?;
            Some(format!("bytes={start}-{end}"))
        }
        None if offset.is_some() => Some(format!("bytes={start}-")),
        _ => None,
    }
}

fn read(
    client: &ureq::Agent,
    uri: &Url,
    range: Option<&str>,
    limit: u64,
    cancelled: &AtomicBool,
) -> Option<Vec<u8>> {
    if cancelled.load(Ordering::Acquire) || !crate::catalog::is_media_resource(uri) {
        return None;
    }
    let deadline = Instant::now() + Duration::from_secs(8);
    let fetch = |budget| -> std::result::Result<Vec<u8>, ureq::Error> {
        let mut req = client.get(uri.as_str());
        if let Some(value) = range {
            req = req.header("Range", value);
        }
        let mut response = req
            .config()
            .timeout_global(Some(budget))
            .max_redirects(0)
            .build()
            .call()?;
        if response.status().as_u16() != if range.is_some() { 206 } else { 200 } {
            return Err(ureq::Error::StatusCode(response.status().as_u16()));
        }
        response.body_mut().with_config().limit(limit).read_to_vec()
    };
    // A stale keep-alive or a transient CDN failure shouldn't rebuild the
    // whole player. Retry this one GET only, within the original timeout.
    for pass in 0..2 {
        let left = deadline.saturating_duration_since(Instant::now());
        if cancelled.load(Ordering::Acquire) || left < Duration::from_millis(200) {
            break;
        }
        match fetch(left) {
            Ok(data) => {
                return (!cancelled.load(Ordering::Acquire) && !data.is_empty()).then_some(data)
            }
            Err(
                ureq::Error::Io(_)
                | ureq::Error::ConnectionFailed
                | ureq::Error::StatusCode(408 | 500 | 502 | 503 | 504),
            ) if pass == 0 => continue,
            _ => break,
        }
    }
    None
}

struct Part {
    request: Request,
    deferral: Deferral,
    supplied: bool,
}

impl Part {
    fn supply(
        &mut self,
        client: &ureq::Agent,
        cancelled: &AtomicBool,
        cache: &mut SegmentCache,
        warmup: &mut Warmup,
    ) -> Option<()> {
        let address = self.request.ResourceUri().ok()?.RawUri().ok()?;
        let url = Url::parse(&address.to_string_lossy()).ok()?;
        let offset = self
            .request
            .ResourceByteRangeOffset()
            .ok()
            .and_then(|v| v.Value().ok());
        let length = self
            .request
            .ResourceByteRangeLength()
            .ok()
            .and_then(|v| v.Value().ok());
        let range = range_header(offset, length);
        if length.is_some() && range.is_none() {
            return None;
        }
        let media = self.request.ResourceType().ok() == Some(Resource::MediaSegment);
        let hit = media.then(|| cache.get(&url, range.as_deref())).flatten();
        let buffer = if let Some(bytes) = hit {
            CryptographicBuffer::CreateFromByteArray(bytes).ok()?
        } else {
            if media && !warmup.before_read() {
                return None;
            }
            let bytes = read(client, &url, range.as_deref(), PART_LIMIT, cancelled)?;
            let buffer = CryptographicBuffer::CreateFromByteArray(&bytes).ok()?;
            if media {
                warmup.received(bytes.len());
                cache.insert(url, range, bytes);
            }
            buffer
        };
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        self.request.Result().ok()?.SetBuffer(&buffer).ok()?;
        self.supplied = true;
        Some(())
    }
}

impl Drop for Part {
    fn drop(&mut self) {
        // Always release the deferral, including cancellation, queue overflow
        // and invalid URIs. Never ask Windows to retry via its default route.
        if !self.supplied {
            if let Ok(result) = self.request.Result() {
                if let Ok(empty) = CryptographicBuffer::CreateFromByteArray(&[]) {
                    let _ = result.SetBuffer(&empty);
                }
                let _ = result.SetExtendedStatus(0x80004005);
            }
        }
        let _ = self.deferral.Complete();
    }
}

pub(crate) struct Source {
    pub(super) media: MediaSource,
    adaptive: AdaptiveMediaSource,
    token: i64,
}

impl Source {
    fn from_manifest(url: &Url, manifest: &[u8], send: SyncSender<Part>) -> Result<Self> {
        let input = InMemoryRandomAccessStream::new()?;
        let data = CryptographicBuffer::CreateFromByteArray(manifest)?;
        input.WriteAsync(&data)?.join()?;
        let origin = Uri::CreateUri(&HSTRING::from(url.as_str()))?;
        let adaptive = AdaptiveMediaSource::CreateFromStreamAsync(
            &input.GetInputStreamAt(0)?,
            &origin,
            &HSTRING::from("application/vnd.apple.mpegurl"),
        )?
        .join()?
        .MediaSource()?;
        let handler = TypedEventHandler::<AdaptiveMediaSource, Request>::new(move |_, args| {
            let request = args.ok()?;
            let part = Part {
                deferral: request.GetDeferral()?,
                request: request.clone(),
                supplied: false,
            };
            let _ = send.try_send(part);
            Ok(())
        });
        let token = adaptive.DownloadRequested(&handler)?;
        let media = MediaSource::CreateFromAdaptiveMediaSource(&adaptive)?;
        Ok(Self {
            media,
            adaptive,
            token,
        })
    }
}

impl Drop for Source {
    fn drop(&mut self) {
        let _ = self.adaptive.RemoveDownloadRequested(self.token);
        let _ = self.media.Close();
        let _ = self.adaptive.Close();
    }
}

pub(super) struct Loader {
    cancelled: Arc<AtomicBool>,
    activate: Option<SyncSender<()>>,
}

impl Drop for Loader {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

impl Loader {
    pub(super) fn activate(&mut self) {
        if let Some(wake) = self.activate.take() {
            let _ = wake.try_send(());
        }
    }

    pub(super) fn start(
        proxy: EventLoopProxy<AppEvent>,
        id: u32,
        url: Url,
        client: ureq::Agent,
        staged: bool,
    ) -> std::io::Result<Self> {
        Self::spawn(url, client, staged, move |source| {
            let _ = proxy.send_event(AppEvent::Audio(Event::Prepared { id, source }));
        })
    }

    fn spawn(
        url: Url,
        client: ureq::Agent,
        staged: bool,
        ready: impl FnOnce(Option<Source>) + Send + 'static,
    ) -> std::io::Result<Self> {
        let cancelled = Arc::new(AtomicBool::new(false));
        let (activate, mut warmup) = Warmup::new(staged);
        let flag = cancelled.clone();
        std::thread::Builder::new()
            .name("soundwave-hls".into())
            .spawn(move || {
                let (send, receive) = sync_channel(8);
                let source = read(&client, &url, None, MANIFEST_LIMIT, &flag)
                    .filter(|data| data.starts_with(b"#EXTM3U"))
                    .and_then(|data| Source::from_manifest(&url, &data, send).ok());
                if flag.load(Ordering::Acquire) {
                    return;
                }
                let success = source.is_some();
                ready(source);
                if success {
                    let mut cache = SegmentCache::default();
                    // Source owns the only sender. Removing its callback on the
                    // next track disconnects the channel, so this never polls.
                    while let Ok(mut part) = receive.recv() {
                        if flag.load(Ordering::Acquire) {
                            break;
                        }
                        part.supply(&client, &flag, &mut cache, &mut warmup);
                    }
                }
            })?;
        Ok(Self {
            cancelled,
            activate,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Generate local silence using the command in README. The decoder sees
    // the same HLS source as production but every request is fulfilled here.
    #[test]
    #[ignore = "requires a synthetic HLS fixture and Windows Media Foundation"]
    fn muted_hls_preload() -> Result<()> {
        use std::{path::PathBuf, sync::atomic::AtomicUsize, thread};
        use windows::Media::Playback::{MediaPlaybackState, MediaPlayer};
        let directory = PathBuf::from(
            std::env::var_os("SOUNDWAVE_HLS_TEST_DIR")
                .expect("Set SOUNDWAVE_HLS_TEST_DIR to the silent HLS fixture"),
        );
        let manifest = std::fs::read(directory.join("silent.m3u8")).unwrap();
        let url = Url::parse("https://media.example.invalid/silent.m3u8").unwrap();
        for preload in [false, true] {
            let requests = Arc::new(AtomicUsize::new(0));
            let count = requests.clone();
            let dir = directory.clone();
            let (send, receive) = sync_channel::<Part>(8);
            let (wake, mut warmup) = Warmup::new(preload);
            let worker = thread::spawn(move || {
                while let Ok(mut part) = receive.recv_timeout(Duration::from_secs(8)) {
                    if !warmup.before_read() {
                        break;
                    }
                    let name = part
                        .request
                        .ResourceUri()
                        .unwrap()
                        .Path()
                        .unwrap()
                        .to_string_lossy();
                    let index: usize = name
                        .strip_prefix("/part")
                        .unwrap()
                        .strip_suffix(".ts")
                        .unwrap()
                        .parse()
                        .unwrap();
                    let data = std::fs::read(dir.join(format!("part{index:02}.ts"))).unwrap();
                    warmup.received(data.len());
                    thread::sleep(Duration::from_millis(100));
                    let buffer = CryptographicBuffer::CreateFromByteArray(&data).unwrap();
                    if part.request.Result().unwrap().SetBuffer(&buffer).is_err() {
                        break;
                    }
                    part.supplied = true;
                    count.fetch_add(1, Ordering::SeqCst);
                }
            });
            let player = MediaPlayer::new()?;
            player.CommandManager()?.SetIsEnabled(false)?;
            player.SetAutoPlay(false)?;
            player.SetIsMuted(true)?;
            player.SetVolume(0.0)?;
            let session = player.PlaybackSession()?;
            let setup = Instant::now();
            let source = Source::from_manifest(&url, &manifest, send)?;
            player.SetSource(&source.media)?;
            if preload {
                let hold = std::env::var("SOUNDWAVE_TEST_HOLD_MS")
                    .ok()
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(1600);
                thread::sleep(Duration::from_millis(hold));
                assert_eq!(session.Position()?.Duration, 0);
            }
            let warmed = requests.load(Ordering::SeqCst);
            let click = if preload { Instant::now() } else { setup };
            if let Some(wake) = wake {
                let _ = wake.try_send(());
            }
            player.Play()?;
            while session.PlaybackState()? != MediaPlaybackState::Playing
                || session.Position()?.Duration <= 0
            {
                assert!(
                    click.elapsed() < Duration::from_secs(8),
                    "state {:?}, requests {}",
                    session.PlaybackState(),
                    requests.load(Ordering::SeqCst)
                );
                thread::sleep(Duration::from_millis(3));
            }
            println!(
                "HLS preload={preload}, segments ready={warmed}, first progress={} ms",
                click.elapsed().as_millis()
            );
            player.Close()?;
            drop(source);
            worker.join().unwrap();
            if preload {
                assert!(
                    (1..=WARM_PARTS).contains(&warmed),
                    "unexpected warm data count {warmed}"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn staged_budget_is_released_by_promotion_or_cancellation() {
        for by_size in [false, true] {
            for promote in [false, true] {
                let (activate, mut warmup) = Warmup::new(true);
                let mut loader = Loader {
                    cancelled: Arc::new(AtomicBool::new(false)),
                    activate,
                };
                let limit = if by_size { 1 } else { WARM_PARTS };
                for _ in 0..limit {
                    assert!(warmup.before_read());
                    warmup.received(if by_size { CACHE_BYTES } else { 1 });
                }
                let (send, recv) = sync_channel(1);
                let worker = std::thread::spawn(move || {
                    send.send(warmup.before_read()).unwrap();
                    assert!(warmup.before_read());
                });
                assert!(recv.recv_timeout(Duration::from_millis(25)).is_err());
                if promote {
                    loader.activate();
                } else {
                    drop(loader);
                }
                assert_eq!(recv.recv_timeout(Duration::from_secs(2)).unwrap(), promote);
                worker.join().unwrap();
            }
        }
    }

    #[test]
    fn cache_bounds_audio_and_requires_the_exact_signed_range() {
        let url = Url::parse("https://media.sndcdn.com/test?part=1").unwrap();
        let mut cache = SegmentCache::default();
        cache.insert(url.clone(), Some("bytes=1-2".into()), vec![1, 2]);
        assert_eq!(cache.get(&url, Some("bytes=1-2")), Some([1, 2].as_slice()));
        assert!(cache.get(&url, None).is_none());
        assert!(cache.get(&url, Some("bytes=2-3")).is_none());
        let mut other = url.clone();
        other.set_query(Some("part=2"));
        assert!(cache.get(&other, Some("bytes=1-2")).is_none());
        cache.insert(url.clone(), None, vec![7; CACHE_BYTES + 1]);
        assert_eq!(cache.bytes, 2);
        cache.insert(url.clone(), None, vec![7; CACHE_BYTES]);
        assert_eq!(cache.parts.len(), 1);
        assert_eq!(cache.bytes, CACHE_BYTES);
        for i in 0..20 {
            cache.insert(url.clone(), Some(format!("bytes={i}-{i}")), vec![i]);
        }
        assert_eq!(cache.parts.len(), CACHE_PARTS);
        assert_eq!(cache.bytes, CACHE_PARTS);
        assert!(cache.get(&url, Some("bytes=1-1")).is_none());
        assert!(SegmentCache::default()
            .get(&url, Some("bytes=19-19"))
            .is_none());
    }
    #[test]
    fn bounded_ranges() {
        assert_eq!(range_header(None, None), None);
        assert_eq!(range_header(Some(8), None).as_deref(), Some("bytes=8-"));
        assert_eq!(
            range_header(Some(12), Some(3)).as_deref(),
            Some("bytes=12-14")
        );
        assert_eq!(range_header(None, Some(2)).as_deref(), Some("bytes=0-1"));
        assert_eq!(range_header(None, Some(0)), None);
        assert_eq!(range_header(None, Some(PART_LIMIT + 1)), None);
        assert_eq!(range_header(Some(u64::MAX), Some(3)), None);
    }
}
