use super::*;
use std::net::TcpListener;

fn response(status: u16, text: &str) -> Response<ureq::Body> {
    Response::builder()
        .status(status)
        .body(ureq::Body::builder().data(text))
        .unwrap()
}

#[test]
fn no_custom_address_or_zero_port_in_settings() {
    for invalid in [
        r#"{"mode":"system","port":999}"#,
        r#"{"mode":"direct","url":"https://example.invalid"}"#,
        r#"{"mode":"http","host":"other.invalid","port":10809}"#,
        r#"{"mode":"http","port":0}"#,
        r#"{"mode":"http","port":65536}"#,
        r#"{"mode":"mtproto","port":1443}"#,
        r#"{"mode":"socks5","port":"10808"}"#,
        r#"{"mode":"gateway","approved":"https://other.invalid/"}"#,
        r#"{"mode":"http"}"#,
    ] {
        assert!(Mode::parse(invalid.as_bytes()).is_none(), "{invalid}");
    }
    assert!(Mode::parse(&[b' '; 129]).is_none());
    assert_eq!(Mode::parse(br#"{"mode":"system"}"#), Some(Mode::System));
    assert_eq!(Mode::parse(br#"{"mode":"direct"}"#), Some(Mode::Direct));
    assert_eq!(Mode::restore(br#"{"mode":"zapret"}"#), Some(Mode::Zapret));
    assert!(Mode::parse(br#"{"mode":"stream"}"#).is_none());
}

#[test]
fn media_uses_the_selected_route_without_sending_audio_to_the_catalog() {
    let mode = Arc::new(Mutex::new(Mode::System));
    let route = MediaRoute(mode.clone());
    assert!(route.agent().is_none());
    for selected in [
        Mode::Direct,
        Mode::Gateway,
        Mode::Relay,
        Mode::RelayBackup,
        Mode::Zapret,
    ] {
        *mode.lock().unwrap() = selected;
        let client = route.agent().unwrap();
        assert!(client.config().proxy().is_none());
        assert_eq!(client.config().max_redirects(), 0);
    }
    let port = NonZeroU16::new(10808).unwrap();
    *mode.lock().unwrap() = Mode::Socks5 { port };
    let player = route.agent().unwrap();
    *mode.lock().unwrap() = Mode::System;
    assert_eq!(player.config().proxy().unwrap().port(), port.get());
    assert!(route.agent().is_none());
}

#[test]
fn proxies_are_loopback_clients_with_remote_dns() {
    let system = Matcher::from_system();
    for (name, port) in [("socks5", 10808), ("http", 10809)] {
        let data = serde_json::to_vec(&json!({"mode":name,"port":port})).unwrap();
        let mode = Mode::parse(&data).unwrap();
        let proxy = mode.proxy(&system).unwrap();
        assert_eq!(proxy.host(), "127.0.0.1");
        assert_eq!(proxy.port(), port);
        assert!(!proxy.resolve_target());
        assert_eq!(Mode::restore(&data), Some(mode));
    }
    assert!(Mode::Direct.proxy(&system).is_none());
}

#[test]
fn profile_changes_are_committed_between_requests_and_survive_restart() {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).unwrap();
    let dir = std::env::temp_dir().join(format!(
        "soundwave-network-{:032x}",
        u128::from_le_bytes(random)
    ));
    let settings = Settings::open(&dir);
    let matcher = Matcher::from_system();
    let mut transport = settings.transport(&matcher);
    assert_eq!(transport.active, Mode::System);
    let active = Mode::Http {
        port: NonZeroU16::new(10809).unwrap(),
    };
    settings.save(active).unwrap();
    assert_eq!(transport.active, Mode::System);
    transport.refresh(&matcher);
    assert_eq!(transport.active, active);
    assert_eq!(transport.agent.config().proxy().unwrap().port(), 10809);
    assert_eq!(*Settings::open(&dir).mode.lock().unwrap(), active);
    settings.save(Mode::Direct).unwrap();
    transport.refresh(&matcher);
    assert!(transport.agent.config().proxy().is_none());
    fs::write(&settings.path, b"{").unwrap();
    assert_eq!(*Settings::open(&dir).mode.lock().unwrap(), Mode::System);
    fs::remove_file(settings.path).unwrap();
    fs::remove_dir(dir).unwrap();
}

#[test]
fn local_proxy_failure_does_not_fall_back_to_system_or_expose_account() {
    use std::io::Write;
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = NonZeroU16::new(listener.local_addr().unwrap().port()).unwrap();
    let mode = Mode::Http { port };
    let system = Matcher::from_system();
    let transport = Transport {
        mode: Arc::new(Mutex::new(mode)),
        active: mode,
        agent: new_agent(mode.proxy(&system)),
        backup: None,
    };
    let peer = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut bytes = [0u8; 2048];
        let mut count = 0;
        while !bytes[..count].ends_with(b"\r\n\r\n") {
            let n = socket.read(&mut bytes[count..]).unwrap();
            assert_ne!(n, 0);
            count += n;
        }
        let request = String::from_utf8_lossy(&bytes[..count]);
        assert!(request.starts_with("CONNECT api.soundcloud.com:443 "));
        assert!(!request.contains("test-fixture") && !request.contains("/me"));
        socket
            .write_all(b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n")
            .unwrap();
    });
    let bad = transport
        .request(
            Method::GET,
            "https://api.soundcloud.com/me",
            "OAuth test-fixture",
            None,
        )
        .unwrap_err();
    peer.join().unwrap();
    assert_eq!(super::super::describe_error(&bad).0, 504);
    assert!(!super::super::search_can_retry(&bad));
}

#[test]
fn catalog_transport_does_not_forward_authorization_outside_api() {
    let mode = Mode::Direct;
    let transport = Transport {
        mode: Arc::new(Mutex::new(mode)),
        active: mode,
        agent: new_agent(None),
        backup: None,
    };
    for invalid in [
        "https://soundcloud.com/me",
        "https://api.soundcloud.com.example.invalid/me",
        "http://api.soundcloud.com/me",
        "https://api.soundcloud.com:81/me",
        "https://user@api.soundcloud.com/me",
        "https://api.soundcloud.com/me#abc",
        "https://playback.media-streaming.soundcloud.cloud/test.m3u8",
        "https://secure.soundcloud.com/oauth/token",
    ] {
        assert!(matches!(
            transport.request(Method::GET, invalid, "OAuth fixture", None),
            Err(ureq::Error::StatusCode(400))
        ));
    }
}

#[test]
fn api_denial_does_not_look_like_a_missing_track() {
    let denied = validate_api_reply(response(
        403,
        "The Amazon CloudFront distribution is configured to block access from your country.",
    ))
    .unwrap_err();
    assert_eq!(super::super::describe_error(&denied).0, 451);
    assert!(!super::super::search_can_retry(&denied));
    for status in [401, 403, 404, 410, 422, 429, 451, 502] {
        assert!(
            matches!(validate_api_reply(response(status,"track not available")),
            Err(ureq::Error::StatusCode(actual)) if actual == status)
        );
    }
    assert!(validate_api_reply(response(302, "")).is_ok());
}

#[test]
fn relay_requires_a_matching_build_destination_and_explicit_selection() {
    assert_eq!(
        Mode::parse(br#"{"mode":"relay"}"#).is_some(),
        relay::ip().is_some()
    );
    assert!(Mode::restore(br#"{"mode":"relay"}"#).is_none());
    assert!(Mode::restore(br#"{"mode":"relaybackup"}"#).is_none());
    assert_eq!(
        Mode::parse(br#"{"mode":"relaybackup"}"#).is_some(),
        relay::ip().is_some()
    );
    for invalid in [
        br#"{"mode":"relay","approved":"192.0.2.1"}"#.as_slice(),
        br#"{"mode":"relay","port":443}"#,
        br#"{"mode":"relay","ip":"127.0.0.1"}"#,
    ] {
        assert!(Mode::parse(invalid).is_none());
        assert!(Mode::restore(invalid).is_none());
    }
    for mode in [Mode::Relay, Mode::RelayBackup] {
        let bytes = serde_json::to_vec(&mode.stored()).unwrap();
        assert_eq!(Mode::restore(&bytes), relay::ip().map(|_| mode));
    }
    if relay::ip().is_some() {
        assert!(gateway().is_none());
    }
}

#[test]
fn no_dynamic_catalog_backend_or_implicit_consent() {
    assert!(valid_gateway("https://music-demo.example.deno.net/"));
    for invalid in [
        "https://test.deno.net/",
        "https://deno.net/",
        "http://app.example.deno.net/",
        "https://u@a.b.deno.net/",
        "https://foo.bar.deno.net:1111/",
        "https://foo.bar.deno.net/?url=https://a.b.deno.net/",
        "https://foo.bar.deno.net.other.invalid/",
        "https://a.b.deno.net/v1/",
        "https://-demo.bad.deno.net/",
        "https://..deno.net/",
        "https://a.b.deno.net./",
    ] {
        assert!(!valid_gateway(invalid), "{invalid}");
    }
    assert!(Mode::restore(br#"{"mode":"gateway"}"#).is_none());
    assert!(
        Mode::restore(br#"{"mode":"gateway","approved":"https://invalid.invalid/"}"#).is_none()
    );
    let saved = serde_json::to_vec(&Mode::Gateway.stored()).unwrap();
    assert_eq!(Mode::restore(&saved).is_some(), gateway().is_some());
    assert_eq!(
        Mode::parse(br#"{"mode":"gateway"}"#).is_some(),
        gateway().is_some()
    );
}

#[test]
fn errors_from_hosting_provider_never_log_the_user_out() {
    for code in [200, 302, 401, 403, 404, 503] {
        let err = validate_gateway_reply(response(code, "not catalog data")).unwrap_err();
        assert_eq!(super::super::describe_error(&err).0, 504);
    }
    assert!(matches!(
        validate_gateway_reply(response(429, "")),
        Err(ureq::Error::StatusCode(429))
    ));
    let mut upstream = response(401, "{}");
    upstream
        .headers_mut()
        .insert("X-Soundwave-Catalog", "1".parse().unwrap());
    assert!(matches!(
        validate_gateway_reply(upstream),
        Err(ureq::Error::StatusCode(401))
    ));
}
