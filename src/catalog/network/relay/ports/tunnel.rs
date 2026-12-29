//! Authenticate the outer HTTPS connection using the player's normal
//! pinned account CA. The inner connection is ordinary SoundCloud TLS.
//! The fixed CONNECT response contains no headers, body or redirects.
use crate::catalog::social::{catalog_endpoint, CatalogAccess};
use std::time::{Duration, Instant};
use ureq::{
    http::Uri,
    unversioned::transport::{
        Buffers, ConnectionDetails, Connector, DefaultConnector, NativeTlsConnector, NextTimeout,
        Transport,
    },
    Error,
};
use zeroize::Zeroize;

const ESTABLISHED: &[u8] = b"HTTP/1.1 200 Connection Established\r\n\r\n";
const PREAMBLE: &[u8] = b"CONNECT api.soundcloud.com:443 HTTP/1.1\r\nHost: api.soundcloud.com:443\r\nProxy-Authorization: Bearer ";
const VERSION: &[u8] = concat!(
    "\r\nX-Soundwave-Version: ",
    env!("CARGO_PKG_VERSION"),
    "\r\n\r\n"
)
.as_bytes();

// TLS to the account server protects only the carrier. Make the inner
// connector perform a fresh handshake for the catalog with platform trust.
#[derive(Debug)]
struct Carrier(Box<dyn Transport>);

impl Transport for Carrier {
    fn buffers(&mut self) -> &mut dyn Buffers {
        self.0.buffers()
    }
    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), Error> {
        self.0.transmit_output(amount, timeout)
    }
    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, Error> {
        self.0.await_input(timeout)
    }
    fn is_open(&mut self) -> bool {
        self.0.is_open()
    }
    fn is_tls(&self) -> bool {
        false
    }
}

fn handshake(
    stream: &mut dyn Transport,
    key: &str,
    remaining: impl Fn() -> Result<NextTimeout, Error>,
) -> Result<(), Error> {
    if !stream.is_tls() {
        return Err(Error::Tls("catalog fallback requires HTTPS"));
    }
    let limit = remaining()?;
    let size = PREAMBLE.len() + key.len() + VERSION.len();
    let buf = stream
        .buffers()
        .output()
        .get_mut(..size)
        .ok_or(Error::ConnectionFailed)?;
    let (a, b) = buf.split_at_mut(PREAMBLE.len());
    a.copy_from_slice(PREAMBLE);
    let (b, c) = b.split_at_mut(key.len());
    b.copy_from_slice(key.as_bytes());
    c.copy_from_slice(VERSION);
    let result = stream.transmit_output(size, limit);
    stream.buffers().output()[..size].zeroize();
    result?;
    loop {
        if !stream.await_input(remaining()?)? {
            return Err(Error::ConnectionFailed);
        }
        let buf = stream.buffers();
        let reply = buf.input();
        if reply.is_empty() || !ESTABLISHED.starts_with(reply) {
            // This status came from the carrier, not from SoundCloud. Do
            // not expire an OAuth session or retry a SoundCloud request.
            return Err(Error::ConnectionFailed);
        }
        let done = reply.len() == ESTABLISHED.len();
        buf.input_consume(if done { ESTABLISHED.len() } else { 0 });
        if done {
            return Ok(());
        }
    }
}

#[derive(Default)]
pub(super) struct Tunnel {
    // Separate TLS caches: mixing the two trust policies is unsafe.
    outer: DefaultConnector,
    inner: NativeTlsConnector,
    access: CatalogAccess,
}

impl Tunnel {
    pub(super) fn new(access: CatalogAccess) -> Self {
        Self {
            access,
            ..Default::default()
        }
    }

    pub(super) fn available(&self) -> bool {
        self.access.available() && option_env!("SOUNDWAVE_SOCIAL_CA_DER").is_some()
    }

    pub(super) fn open(
        &self,
        details: &ConnectionDetails,
        limit: Duration,
    ) -> Result<Box<dyn Transport>, Error> {
        let ip = super::super::ip().ok_or(Error::HostNotFound)?;
        let (origin, config) = catalog_endpoint(ip, super::HTTPS).ok_or(Error::ConnectionFailed)?;
        self.connect_pinned(details, limit, ip, config, || self.access.login(&origin))
    }

    fn connect_pinned(
        &self,
        details: &ConnectionDetails,
        limit: Duration,
        ip: std::net::Ipv4Addr,
        config: ureq::config::Config,
        login: impl FnOnce() -> Option<zeroize::Zeroizing<String>>,
    ) -> Result<Box<dyn Transport>, Error> {
        let start = Instant::now();
        let remaining = || {
            let time = limit.saturating_sub(start.elapsed());
            if time.is_zero() {
                return Err(Error::Timeout(ureq::Timeout::Connect));
            }
            let mut timeout = details.timeout;
            timeout.after = time.into();
            Ok(timeout)
        };
        let uri: Uri = format!("https://{ip}:{}/", super::HTTPS)
            .parse()
            .map_err(|_| Error::HostNotFound)?;
        let mut addrs = details.resolver.empty();
        addrs.push((ip, super::HTTPS).into());
        let next = ConnectionDetails {
            uri: &uri,
            addrs,
            config: &config,
            request_level: false,
            resolver: details.resolver,
            now: (details.current_time)(),
            timeout: remaining()?,
            current_time: details.current_time.clone(),
            run_connector: details.run_connector.clone(),
            register_shutdown: details.register_shutdown.clone(),
        };
        let mut stream = self
            .outer
            .connect(&next, None)?
            .ok_or(Error::ConnectionFailed)?;
        if !stream.is_tls() {
            return Err(Error::Tls("missing account TLS"));
        }
        {
            let key = login().ok_or(Error::ConnectionFailed)?;
            handshake(&mut stream, &key, remaining)?;
        }
        let inner = ConnectionDetails {
            uri: details.uri,
            config: details.config,
            addrs: details.addrs.clone(),
            request_level: details.request_level,
            resolver: details.resolver,
            now: (details.current_time)(),
            timeout: remaining()?,
            current_time: details.current_time.clone(),
            run_connector: details.run_connector.clone(),
            register_shutdown: details.register_shutdown.clone(),
        };
        let tls = self
            .inner
            .connect(&inner, Some(Carrier(stream)))?
            .ok_or(Error::ConnectionFailed)?;
        if !tls.is_tls() {
            return Err(Error::Tls("missing catalog TLS"));
        }
        Ok(tls.boxed())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ureq::unversioned::transport::LazyBuffers;

    struct TestSocket {
        tls: bool,
        buf: LazyBuffers,
        chunks: Vec<&'static [u8]>,
        sent: usize,
    }
    impl std::fmt::Debug for TestSocket {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("TestSocket")
        }
    }
    impl Transport for TestSocket {
        fn buffers(&mut self) -> &mut dyn Buffers {
            &mut self.buf
        }
        fn is_open(&mut self) -> bool {
            true
        }
        fn is_tls(&self) -> bool {
            self.tls
        }
        fn transmit_output(&mut self, n: usize, _: NextTimeout) -> Result<(), Error> {
            let message = std::str::from_utf8(&self.buf.output()[..n]).unwrap();
            assert!(message.starts_with(
                "CONNECT api.soundcloud.com:443 HTTP/1.1\r\nHost: api.soundcloud.com:443\r\n"
            ));
            assert!(message.contains(
                "\r\nProxy-Authorization: Bearer local-fixture\r\nX-Soundwave-Version: "
            ));
            assert!(!message.contains("\r\nAuthorization:"));
            self.sent = n;
            Ok(())
        }
        fn await_input(&mut self, _: NextTimeout) -> Result<bool, Error> {
            if self.chunks.is_empty() {
                return Ok(false);
            }
            let chunk = self.chunks.remove(0);
            self.buf.input_append_buf()[..chunk.len()].copy_from_slice(chunk);
            self.buf.input_appended(chunk.len());
            Ok(true)
        }
    }
    fn socket(chunks: Vec<&'static [u8]>) -> TestSocket {
        TestSocket {
            tls: true,
            buf: LazyBuffers::new(1024, 1024),
            chunks,
            sent: 0,
        }
    }
    #[test]
    fn require_verified_outer_stream_then_exact_fragmented_response_and_clear_buffers() {
        let mut stream = socket(vec![
            b"HTTP/1.1 200 ",
            b"Connection Established\r\n",
            b"\r\n",
        ]);
        stream.tls = false;
        assert!(handshake(&mut stream, "local-fixture", || Ok(Default::default())).is_err());
        assert_eq!(stream.sent, 0);
        stream.tls = true;
        handshake(&mut stream, "local-fixture", || Ok(Default::default())).unwrap();
        assert!(stream.sent > 0 && stream.buf.output()[..stream.sent].iter().all(|&v| v == 0));
        assert!(stream.buf.input().is_empty());
        assert!(!Carrier(Box::new(stream)).is_tls());
    }
    #[test]
    fn never_pass_error_redirect_body_or_expired_deadline_to_the_inner_session() {
        for response in [
            "HTTP/1.1 401 Unauthorized\r\n\r\n",
            "HTTP/1.1 429 Busy\r\n\r\n",
            "HTTP/1.1 302 Found\r\nLocation: https://example.org/\r\n\r\n",
            "HTTP/1.1 200 Connection Established\r\n\r\nextra",
            "HTTP/1.1 200",
        ] {
            let mut stream = socket(vec![response.as_bytes()]);
            assert!(matches!(
                handshake(&mut stream, "local-fixture", || Ok(Default::default())),
                Err(Error::ConnectionFailed)
            ));
        }
        let mut stream = socket(vec![ESTABLISHED]);
        assert!(matches!(
            handshake(&mut stream, "local-fixture", || Err(Error::Timeout(
                ureq::Timeout::Connect
            ))),
            Err(Error::Timeout(_))
        ));
        assert_eq!(stream.sent, 0);
    }
}
