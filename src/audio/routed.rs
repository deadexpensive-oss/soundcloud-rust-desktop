//! Feed Windows' HLS decoder through the selected HTTPS client. No TCP listener,
//! disk cache, catalog token or long-running process is needed for audio.
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{sync_channel, SyncSender},
        Arc,
    },
    time::Duration,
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
        },
    },
    Security::Cryptography::CryptographicBuffer,
    Storage::Streams::InMemoryRandomAccessStream,
};

use super::{AppEvent, Event};

const MANIFEST_LIMIT: u64 = 2 * 1024 * 1024;
const PART_LIMIT: u64 = 4 * 1024 * 1024;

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
    let mut req = client.get(uri.as_str());
    if let Some(value) = range {
        req = req.header("Range", value);
    }
    let mut response = req
        .config()
        .timeout_global(Some(Duration::from_secs(8)))
        .max_redirects(0)
        .build()
        .call()
        .ok()?;
    if response.status().as_u16() != if range.is_some() { 206 } else { 200 } {
        return None;
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .ok()?;
    (!cancelled.load(Ordering::Acquire) && !bytes.is_empty()).then_some(bytes)
}

struct Part {
    request: Request,
    deferral: Deferral,
    supplied: bool,
}

impl Part {
    fn supply(&mut self, client: &ureq::Agent, cancelled: &AtomicBool) -> Option<()> {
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
        let bytes = read(client, &url, range.as_deref(), PART_LIMIT, cancelled)?;
        let buffer = CryptographicBuffer::CreateFromByteArray(&bytes).ok()?;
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

pub(super) struct Loader(Arc<AtomicBool>);

impl Drop for Loader {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

impl Loader {
    pub(super) fn start(
        proxy: EventLoopProxy<AppEvent>,
        id: u32,
        url: Url,
        client: ureq::Agent,
    ) -> std::io::Result<Self> {
        Self::spawn(url, client, move |source| {
            let _ = proxy.send_event(AppEvent::Audio(Event::Prepared { id, source }));
        })
    }

    fn spawn(
        url: Url,
        client: ureq::Agent,
        ready: impl FnOnce(Option<Source>) + Send + 'static,
    ) -> std::io::Result<Self> {
        let cancelled = Arc::new(AtomicBool::new(false));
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
                    // Source owns the only sender. Removing its callback on the
                    // next track disconnects the channel, so this never polls.
                    while let Ok(mut part) = receive.recv() {
                        if flag.load(Ordering::Acquire) {
                            break;
                        }
                        part.supply(&client, &flag);
                    }
                }
            })?;
        Ok(Self(cancelled))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
