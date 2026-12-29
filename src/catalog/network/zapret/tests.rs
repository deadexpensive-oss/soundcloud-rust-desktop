use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;

const COUNTRY: &str =
    "The Amazon CloudFront distribution is configured to block access from your country.";

fn reply(status: u16) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(Body::builder().data(""))
        .unwrap()
}

fn cloudfront(status: u16, text: &str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("X-Amz-Cf-Id", "test")
        .body(Body::builder().data(text))
        .unwrap()
}

#[test]
fn only_specific_distribution_denial_or_transport_loss_selects_the_catalog_reserve() {
    assert_eq!(
        classify(Ok(cloudfront(403, COUNTRY))).unwrap().0,
        Path::Regional
    );
    for status in [200, 302, 401, 403, 429, 451, 502] {
        assert_eq!(
            classify(Ok(cloudfront(status, "private track"))).unwrap().0,
            Path::Direct
        );
        if status != 403 {
            assert_eq!(
                classify(Ok(cloudfront(status, COUNTRY))).unwrap().0,
                Path::Direct
            );
        }
    }
    for header in ["x-amz-cf-id", "content-type"] {
        let mut denied = cloudfront(403, COUNTRY);
        denied.headers_mut().remove(header);
        assert_eq!(classify(Ok(denied)).unwrap().0, Path::Direct);
    }
    let mut json = cloudfront(403, COUNTRY);
    json.headers_mut()
        .insert("content-type", "application/json".parse().unwrap());
    assert_eq!(classify(Ok(json)).unwrap().0, Path::Direct);
    for error in [
        Error::ConnectionFailed,
        Error::HostNotFound,
        Error::Timeout(ureq::Timeout::Connect),
    ] {
        assert_eq!(classify(Err(error)).unwrap().0, Path::Offline);
    }
    assert!(matches!(
        classify(Err(Error::Tls("certificate"))),
        Err(Error::Tls(_))
    ));
}

#[test]
fn probe_is_reused_and_no_requests_run_between_user_actions() {
    let hint = Hint::default();
    let mut router = Router::new(hint.clone(), Default::default());
    let mut count = 0;
    let mut measure = || {
        count += 1;
        Ok(cloudfront(403, COUNTRY))
    };
    for _ in 0..100 {
        assert_eq!(router.select(&mut measure).unwrap(), Path::Regional);
    }
    assert_eq!(count, 1);
    assert!(router.relay.get().is_none());
    router.active.set(Some((
        Instant::now() - Duration::from_secs(1),
        Path::Regional,
    )));
    assert_eq!(router.select(|| Ok(reply(401))).unwrap(), Path::Direct);
    router.reset();
    assert!(router.active.get().is_none());
    let (state, message) = report(Path::Regional, Ok(reply(429)), &hint);
    assert_eq!(state, "limited");
    assert!(message.contains("403") && message.contains("429") && message.contains("soundwave"));
    assert_eq!(
        router
            .select(|| panic!("reprobed recent settings check"))
            .unwrap(),
        Path::Regional
    );
    router.invalidate();
    assert!(hint.recent().is_none());
    assert_eq!(router.select(|| Ok(reply(401))).unwrap(), Path::Direct);
    router.reset();
    hint.remember(Path::Regional);
    hint.0.lock().unwrap().as_mut().unwrap().0 -= Duration::from_secs(31);
    assert_eq!(router.select(|| Ok(reply(401))).unwrap(), Path::Direct);
}

#[test]
fn failed_checks_do_not_warm_the_reserve() {
    for status in [301, 403, 404, 500, 502] {
        let hint = Hint::default();
        assert_eq!(report(Path::Regional, Ok(reply(status)), &hint).0, "error");
        assert!(hint.recent().is_none());
    }
    let hint = Hint::default();
    let (state, msg) = report(Path::Regional, Ok(reply(401)), &hint);
    assert_eq!(state, "ok");
    assert!(msg.contains("soundwave") && !msg.contains("Windows"));
    assert_eq!(hint.recent(), Some(Path::Regional));
}

#[test]
fn never_retry_signed_http_responses_certificates_or_writes() {
    for path in [Path::Direct, Path::Regional, Path::Offline] {
        for status in [200, 302, 401, 403, 404, 429, 451, 502] {
            let router = Router::default();
            let mut attempts = vec![];
            let result = router.dispatch(path, true, |out| {
                attempts.push(out);
                Ok(cloudfront(status, COUNTRY))
            });
            assert_eq!(result.unwrap().status(), status);
            assert_eq!(attempts, [path]);
        }
        for read in [true, false] {
            let router = Router::default();
            let mut attempts = 0;
            assert!(router
                .dispatch(path, read, |_| {
                    attempts += 1;
                    Err(Error::Tls("invalid certificate"))
                })
                .is_err());
            assert_eq!(attempts, 1);
        }
        let router = Router::default();
        let mut attempts = vec![];
        assert!(router
            .dispatch(path, false, |out| {
                attempts.push(out);
                Err(Error::ConnectionFailed)
            })
            .is_err());
        assert_eq!(attempts, [path]);
    }
}

#[test]
fn only_an_interrupted_direct_read_can_retry_once_and_a_dead_route_is_not_sticky() {
    let router = Router::default();
    let mut attempts = vec![];
    router
        .dispatch(Path::Direct, true, |out| {
            attempts.push(out);
            if out == Path::Direct {
                Err(Error::ConnectionFailed)
            } else {
                Ok(reply(200))
            }
        })
        .unwrap();
    assert_eq!(attempts, [Path::Direct, Path::Offline]);
    assert_eq!(
        router.select(|| panic!("route should be warm")).unwrap(),
        Path::Offline
    );
    attempts.clear();
    assert!(router
        .dispatch(Path::Offline, true, |out| {
            attempts.push(out);
            Err(Error::ConnectionFailed)
        })
        .is_err());
    assert_eq!(attempts, [Path::Offline]);
    assert!(router.active.get().is_none());
    attempts.clear();
    assert!(router
        .dispatch(Path::Direct, true, |out| {
            attempts.push(out);
            Err(Error::ConnectionFailed)
        })
        .is_err());
    assert_eq!(attempts, [Path::Direct, Path::Offline]);
    assert!(router.active.get().is_none());
}

#[test]
fn warmed_route_delivers_profile_and_library_in_order_on_loopback() {
    // The test replaces the internal agent with loopback only. No user session,
    // secret or external host is involved.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let paths = ["/me", "/me/likes/tracks?limit=1"];
    let peer = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        for endpoint in paths {
            let mut socket = loop {
                assert!(Instant::now() < deadline, "no request");
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => panic!("loopback: {e}"),
                }
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut req = vec![0u8; 2048];
            let mut len = 0;
            while !req[..len].ends_with(b"\r\n\r\n") {
                let read = socket.read(&mut req[len..]).unwrap();
                assert_ne!(read, 0);
                len += read;
            }
            let request = String::from_utf8_lossy(&req[..len]);
            assert!(request.starts_with(&format!("GET {endpoint} ")));
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: oauth fixture"));
            socket.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}").unwrap();
        }
    });
    let r = Router::default();
    r.hint.remember(Path::Regional);
    r.relay.set(new_agent(None)).ok().unwrap();
    let direct = relay::client(&Default::default());
    for path in paths {
        let req = Request::get(format!("http://{address}{path}"))
            .header("Authorization", "OAuth fixture")
            .body(())
            .unwrap();
        let mut response = r.run(&direct, req, Duration::from_secs(3)).unwrap();
        assert!(response.extensions().get::<ViaRelay>().is_some());
        assert_eq!(response.status(), 200);
        assert_eq!(response.body_mut().read_to_string().unwrap(), "{}");
    }
    peer.join().unwrap();
}
