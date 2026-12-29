use super::*;
use std::net::TcpListener;

fn response(status: u16, text: &str) -> Response<ureq::Body> {
    Response::builder()
        .status(status)
        .body(ureq::Body::builder().data(text))
        .unwrap()
}

#[test]
fn retry_delay_uses_bounded_seconds_and_honors_the_reset_time() {
    let now = 1_798_067_200;
    let mut headers = ureq::http::HeaderMap::new();
    assert_eq!(retry_seconds(&headers, now), None);
    headers.insert("x-ratelimit-reset", "1798067242".parse().unwrap());
    assert_eq!(retry_seconds(&headers, now), Some(42));
    headers.insert("Retry-After", "7".parse().unwrap());
    assert_eq!(retry_seconds(&headers, now), Some(7));
    headers.insert("Retry-After", "0".parse().unwrap());
    assert_eq!(retry_seconds(&headers, now), Some(1));
    for invalid in ["+1", "-1", "not-a-number", "999999999999999999999", "90000"] {
        headers.insert("retry-after", invalid.parse().unwrap());
        assert_eq!(retry_seconds(&headers, now), Some(42));
    }
    assert_eq!(retry_seconds(&headers, now + 43), None);
    assert_eq!(retry_seconds(&headers, now - 86400), None);
    let mut r = response(429, "");
    r.headers_mut().insert("Retry-After", "33".parse().unwrap());
    let limited = validate_api_reply(r).unwrap_err();
    assert_eq!(retry_after(&limited), Some(33));
    assert_eq!(super::super::describe_error(&limited).0, 429);
    let generic = validate_api_reply(response(429, "")).unwrap_err();
    assert_eq!(retry_after(&generic), Some(60));
    assert_eq!(retry_after(&ureq::Error::StatusCode(403)), None);
    assert_eq!(Issue::Offline.describe().0, 504);
    assert_ne!(Issue::Tls.describe().0, 401);
    assert_ne!(Issue::Broker.describe().0, 401);
}

#[test]
fn catalog_only_routes_do_not_receive_account_or_oauth_traffic() {
    let matcher = Matcher::from_system();
    for url in ["https://accounts.invalid/", "https://auth.invalid/"] {
        for mode in [
            Mode::Direct,
            Mode::Zapret,
            Mode::ZapretAuto,
            Mode::Relay,
            Mode::RelayBackup,
            Mode::Gateway,
        ] {
            assert!(mode.service_proxy(url, &matcher).is_none());
        }
        for raw in [
            br#"{"mode":"http","port":7777}"#.as_slice(),
            br#"{"mode":"socks5","port":7777}"#.as_slice(),
        ] {
            let mode = Mode::profile_check(raw).unwrap();
            assert_eq!(mode.account_mode(), Mode::Direct);
            assert_eq!(
                serde_json::to_value(mode).unwrap(),
                serde_json::from_slice::<Value>(raw).unwrap()
            );
            let mut selected = json!(mode);
            selected["account"] = json!(true);
            let bytes = serde_json::to_vec(&selected).unwrap();
            let both = Mode::restore(&bytes).unwrap();
            assert_eq!(both.account_mode(), both);
            assert_eq!(
                both.account_mode().service_proxy(url, &matcher),
                mode.service_proxy(url, &matcher)
            );
            let proxy = mode.service_proxy(url, &matcher).unwrap();
            assert_eq!(proxy.host(), "127.0.0.1");
            assert_eq!(proxy.port(), 7777);
            assert!(!proxy.resolve_target());
        }
    }
}

#[test]
fn relay_check_gets_one_retry_for_transient_failures_only() {
    let mut budgets = vec![];
    let reply = relay_probe(|remaining| {
        budgets.push(remaining);
        if budgets.len() == 1 {
            Err(ureq::Error::Timeout(ureq::Timeout::Connect))
        } else {
            Ok(response(401, ""))
        }
    })
    .unwrap();
    assert_eq!(reply.status(), 401);
    assert_eq!(budgets.len(), 2);
    assert_eq!(budgets[0], Duration::from_secs(6));
    assert!(budgets[1] < budgets[0]);
    let mut attempts = 0;
    assert!(relay_probe(|_| {
        attempts += 1;
        Err(ureq::Error::ConnectionFailed)
    })
    .is_err());
    assert_eq!(attempts, 2);
    for status in [200, 401, 403, 429, 503] {
        attempts = 0;
        let result = relay_probe(|_| {
            attempts += 1;
            Ok(response(status, ""))
        })
        .unwrap();
        assert_eq!(result.status().as_u16(), status);
        assert_eq!(attempts, 1);
    }
    attempts = 0;
    assert!(relay_probe(|_| {
        attempts += 1;
        Err(ureq::Error::Tls("certificate failure"))
    })
    .is_err());
    assert_eq!(attempts, 1);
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
    let mut route = MediaRoute::new(mode.clone());
    assert!(route.agent().is_none());
    for selected in [
        Mode::Direct,
        Mode::Gateway,
        Mode::Relay,
        Mode::RelayBackup,
        Mode::Zapret,
        Mode::ZapretAuto,
    ] {
        *mode.lock().unwrap() = selected;
        let client = route.agent().unwrap();
        assert!(client.config().proxy().is_none());
        assert_eq!(client.config().max_redirects(), 0);
    }
    let port = NonZeroU16::new(10808).unwrap();
    *mode.lock().unwrap() = Mode::Socks5 {
        port,
        account: false,
    };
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
    // Same "Off" setting, a Windows VPN starting/stopping without an app restart.
    let vpn = Matcher::builder().all("127.0.0.1:12080").build();
    transport.refresh(&vpn);
    assert_eq!(transport.agent.config().proxy().unwrap().port(), 12080);
    transport.refresh(&Matcher::builder().build());
    assert!(transport.agent.config().proxy().is_none());
    let active = Mode::Http {
        port: NonZeroU16::new(10809).unwrap(),
        account: true,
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
    let mode = Mode::Http {
        port,
        account: false,
    };
    let system = Matcher::from_system();
    let transport = Transport {
        access: Default::default(),
        mode: Arc::new(Mutex::new(mode)),
        active: mode,
        agent: new_agent(mode.proxy(&system)),
        checked_backup: relay::Hint::default(),
        backup: None,
        zapret: zapret::Router::default(),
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
        access: Default::default(),
        mode: Arc::new(Mutex::new(mode)),
        active: mode,
        agent: new_agent(None),
        checked_backup: relay::Hint::default(),
        backup: None,
        zapret: zapret::Router::default(),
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
fn primary_and_windows_refusals_are_not_conflated() {
    let blocked = || {
        response(
            403,
            "The Amazon CloudFront distribution is configured to block access from your country.",
        )
    };
    let (state, denial) = check_result(Mode::RelayBackup, true, Ok(blocked()));
    assert_eq!(state, "error");
    assert!(denial.contains("Windows"));
    let mut via_windows = blocked();
    via_windows.extensions_mut().insert(WindowsFallback);
    let cause = validate_api_reply(via_windows).unwrap_err();
    assert_eq!(super::super::describe_error(&cause), (504, denial));
    let (state, primary) = check_result(Mode::RelayBackup, false, Ok(blocked()));
    assert_eq!(state, "error");
    assert!(primary.contains("сети сервера"));
    assert!(!primary.contains("Windows"));
    assert_eq!(
        check_result(Mode::RelayBackup, false, Ok(response(429, ""))).0,
        "limited"
    );
    assert_eq!(
        check_result(Mode::RelayBackup, true, Ok(response(401, ""))).0,
        "ok"
    );
    let (state, limited) = check_result(Mode::RelayBackup, true, Ok(response(429, "")));
    assert_eq!(state, "limited");
    assert!(limited.contains("Windows") && limited.contains("429"));
    let (state, offline) =
        check_result(Mode::RelayBackup, true, Err(ureq::Error::ConnectionFailed));
    assert_eq!(state, "error");
    assert!(offline.contains("Windows") && offline.contains("soundwave"));
    assert_eq!(
        check_result(Mode::RelayBackup, false, Ok(response(401, ""))).0,
        "ok"
    );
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
    let auto = br#"{"mode":"zapretauto"}"#;
    assert_eq!(
        Mode::profile_check(auto),
        relay::ip().map(|_| Mode::ZapretAuto)
    );
    assert!(Mode::restore(auto).is_none());
    assert_eq!(Mode::ZapretAuto.account_mode(), Mode::Direct);
    assert_eq!(Mode::Zapret.stored(), json!({"mode":"zapret"}));
    assert_eq!(Mode::restore(br#"{"mode":"zapret"}"#), Some(Mode::Zapret));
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
        br#"{"mode":"zapretauto","approved":"192.0.2.1"}"#,
        br#"{"mode":"zapretauto","host":"other.invalid"}"#,
        br#"{"mode":"zapretauto","account":true}"#,
        br#"{"mode":"zapretauto","port":10809}"#,
        br#"{"mode":"zapret","backup":true}"#,
    ] {
        assert!(Mode::parse(invalid).is_none());
        assert!(Mode::restore(invalid).is_none());
    }
    for mode in [Mode::Relay, Mode::RelayBackup, Mode::ZapretAuto] {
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
