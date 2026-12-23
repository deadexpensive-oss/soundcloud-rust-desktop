use crate::{audio, catalog::Catalog, discord::Presence, links, update};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use std::{error::Error, ffi::c_void, io, path::PathBuf};
use tao::{
    dpi::{LogicalSize, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::windows::{IconExtWindows, WindowBuilderExtWindows},
    window::{Icon, WindowBuilder},
};
use wry::http::{HeaderMap, Method, Response};
use wry::{MemoryUsageLevel, NewWindowResponse, WebContext, WebViewBuilder, WebViewExtWindows};

pub(crate) enum AppEvent {
    Icon(u16),
    Audio(audio::Event),
    Update(update::Event),
    Link(links::Event),
}

const HOME: &str = "http://player.localhost/";
const API_HELP: &str =
    "https://help.soundcloud.com/hc/en-us/articles/115003446727-SoundCloud-Public-APIs";
const DISCORD_PORTAL: &str = "https://discord.com/developers/applications";
const CONTENT_POLICY: &str = concat!(
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; ",
    "img-src 'self' https://*.sndcdn.com; ",
    "connect-src 'self'; ",
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'; ",
    "require-trusted-types-for 'script'; trusted-types soundwave-panels"
);

pub(crate) fn response(status: u16, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .header("Content-Security-Policy", CONTENT_POLICY)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .body(body)
        .expect("static response headers")
}

pub fn run() -> Result<(), Box<dyn Error>> {
    let profile = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "LOCALAPPDATA is missing"))?
        .join("SoundCloudRust");
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--configure")
        && !crate::account::Credentials::configure(&profile)?
    {
        return Ok(());
    }
    let Some(mut links) = links::Inbox::open(&profile)? else {
        return Ok(());
    };
    let catalog = Catalog::open(profile.clone())?;
    let mut random = [0; 32];
    getrandom::fill(&mut random)
        .map_err(|_| io::Error::other("Не удалось защитить локальный интерфейс."))?;
    let request_token = URL_SAFE_NO_PAD.encode(random);
    let page = include_str!("player.html")
        .replace(
            "__SOUNDWAVE_COVERS__",
            if catalog.media_route().is_system() {
                "system"
            } else {
                "routed"
            },
        )
        .replace(
            "__SOUNDWAVE_LOGIN__",
            if catalog.requires_login() {
                "required"
            } else {
                "standalone"
            },
        )
        .replace(
            "__SOUNDWAVE_INVITE_ONLY__",
            if option_env!("SOUNDWAVE_INVITE_ONLY") == Some("1") {
                "true"
            } else {
                "false"
            },
        )
        .replace(
            "__SOUNDWAVE_ICON_COUNT__",
            &crate::app_icons::count().to_string(),
        )
        .replace("__PLAYER_REQUEST_TOKEN__", &request_token)
        .replace("__SOUNDWAVE_VERSION__", env!("CARGO_PKG_VERSION"));
    let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();

    let window = WindowBuilder::new()
        .with_title("soundwave")
        .with_window_icon(Icon::from_resource(1, Some(PhysicalSize::new(32, 32))).ok())
        .with_taskbar_icon(Icon::from_resource(1, Some(PhysicalSize::new(64, 64))).ok())
        .with_inner_size(LogicalSize::new(1150.0, 780.0))
        .with_min_inner_size(LogicalSize::new(480.0, 360.0))
        .build(&event_loop)?;

    let (presence, worker) = Presence::start()?;
    let mut presence_worker = Some(worker);
    let presence_protocol = presence.clone();
    let proxy = event_loop.create_proxy();
    links.listen(proxy.clone())?;
    let mut audio = audio::Output::new(proxy.clone(), catalog.media_route());
    let mut updater = update::Updater::new(profile.clone(), proxy.clone());
    let update_token = request_token.clone();
    let has_icon_access = catalog.icon_access();
    let ready = format!(r#"{{"links":"ready","token":"{request_token}"}}"#);
    let mut context = WebContext::new(Some(profile.join("WebView2")));
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_ipc_handler(move |request| {
            if request.uri() == HOME && request.body().len() <= 16_384 {
                if request.body() == &ready {
                    let _ = proxy.send_event(AppEvent::Link(links::Event::Ready));
                } else if let Ok(command) = serde_json::from_str(request.body()) {
                    let _ = proxy.send_event(AppEvent::Audio(audio::Event::Command(command)));
                } else if let Some(event) = update::parse(request.body(), &update_token) {
                    let _ = proxy.send_event(AppEvent::Update(event));
                } else if let Some(icon) =
                    crate::app_icons::parse(request.body(), &update_token, &has_icon_access)
                {
                    let _ = proxy.send_event(AppEvent::Icon(icon));
                }
            }
        })
        .with_asynchronous_custom_protocol("player".into(), move |_, request, responder| {
            let path = request.uri().path();
            if path.starts_with("/api/") || path == "/discord/presence" {
                if !is_player_fetch(request.headers(), &request_token) {
                    responder.respond(response(403, "application/json", b"{}".to_vec()));
                } else if path == "/discord/presence" {
                    presence_protocol.handle(&request, responder);
                } else {
                    catalog.handle(&request, responder);
                }
                return;
            }
            if request.method() != Method::GET {
                responder.respond(response(405, "text/plain", Vec::new()));
                return;
            }
            if path.starts_with("/artwork/") && request.uri().query().is_none() {
                catalog.handle(&request, responder);
                return;
            }

            if path == "/app-icons/list.json" {
                responder.respond(response(200, "application/json", crate::app_icons::list()));
                return;
            }
            if let Some(icon) = crate::app_icons::preview(path) {
                responder.respond(response(200, "image/x-icon", icon.to_vec()));
                return;
            }
            macro_rules! settings_icon {
                ($name:literal) => {
                    (
                        "image/svg+xml",
                        include_bytes!(concat!("assets/settings/", $name, ".svg")).as_slice(),
                    )
                };
            }
            macro_rules! player_icon {
                ($name:literal) => {
                    (
                        "image/svg+xml",
                        include_bytes!(concat!("assets/player/", $name, ".svg")).as_slice(),
                    )
                };
            }
            let (kind, body) = match request.uri().path() {
                "/" => ("text/html; charset=utf-8", page.as_bytes()),
                "/names.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("names.js").as_slice(),
                ),
                "/names.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("names.css").as_slice(),
                ),
                "/direct.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("direct.js").as_slice(),
                ),
                "/direct.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("direct.css").as_slice(),
                ),
                "/social.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("social.js").as_slice(),
                ),
                "/vape.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("vape.js").as_slice(),
                ),
                "/vape.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("vape.css").as_slice(),
                ),
                "/onboarding.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("onboarding.js").as_slice(),
                ),
                "/rooms.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("rooms.js").as_slice(),
                ),
                "/social.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("social.css").as_slice(),
                ),
                "/mix.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("mix.js").as_slice(),
                ),
                "/mix.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("mix.css").as_slice(),
                ),
                "/ui/house-simple.svg" => player_icon!("house-simple"),
                "/ui/vape-wave.svg" => player_icon!("vape-wave"),
                "/admin.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("admin.js").as_slice(),
                ),
                "/admin.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("admin.css").as_slice(),
                ),
                "/ui/grid-four.svg" => player_icon!("grid-four"),
                "/ui/magnifying-glass.svg" => player_icon!("magnifying-glass"),
                "/ui/caret-right.svg" => player_icon!("caret-right"),
                "/ui/caret-left.svg" => player_icon!("caret-left"),
                "/ui/plus.svg" => player_icon!("plus"),
                "/ui/shuffle.svg" => player_icon!("shuffle"),
                "/ui/repeat.svg" => player_icon!("repeat"),
                "/ui/repeat-once.svg" => player_icon!("repeat-once"),
                "/ui/speaker-high.svg" => player_icon!("speaker-high"),
                "/ui/speaker-low.svg" => player_icon!("speaker-low"),
                "/ui/speaker-slash.svg" => player_icon!("speaker-slash"),
                "/ui/list-plus.svg" => player_icon!("list-plus"),
                "/ui/minus-circle.svg" => player_icon!("minus-circle"),
                "/ui/sign-out.svg" => player_icon!("sign-out"),
                "/ui/play-fill.svg" => player_icon!("play-fill"),
                "/ui/pause-fill.svg" => player_icon!("pause-fill"),
                "/ui/skip-back-fill.svg" => player_icon!("skip-back-fill"),
                "/ui/skip-forward-fill.svg" => player_icon!("skip-forward-fill"),
                "/ui/heart-fill.svg" => player_icon!("heart-fill"),
                "/explore.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("explore.css").as_slice(),
                ),
                "/explore.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("explore.js").as_slice(),
                ),
                "/settings.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("settings.css").as_slice(),
                ),
                "/settings/desktop.svg" => settings_icon!("desktop"),
                "/settings/globe.svg" => settings_icon!("globe"),
                "/settings/music-note.svg" => settings_icon!("music-note"),
                "/settings/prohibit.svg" => settings_icon!("prohibit"),
                "/settings/sparkle.svg" => settings_icon!("sparkle"),
                "/settings/link-simple.svg" => settings_icon!("link-simple"),
                "/settings/lock-simple.svg" => settings_icon!("lock-simple"),
                "/settings/gear-six.svg" => settings_icon!("gear-six"),
                "/settings/heart.svg" => settings_icon!("heart"),
                "/settings/clock-counter-clockwise.svg" => {
                    settings_icon!("clock-counter-clockwise")
                }
                "/settings/user.svg" => settings_icon!("user"),
                "/settings/users.svg" => settings_icon!("users"),
                "/settings/upload-simple.svg" => settings_icon!("upload-simple"),
                "/settings/info.svg" => settings_icon!("info"),
                "/settings/playlist.svg" => settings_icon!("playlist"),
                "/settings/x.svg" => settings_icon!("x"),
                "/settings/headphones.svg" => settings_icon!("headphones"),
                "/settings/arrow-left.svg" => settings_icon!("arrow-left"),
                "/player.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("player.css").as_slice(),
                ),
                "/player.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("player.js").as_slice(),
                ),
                "/playback.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("playback.js").as_slice(),
                ),
                "/windows-audio.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("windows-audio.js").as_slice(),
                ),
                "/discord.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("discord.js").as_slice(),
                ),
                "/settings.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("settings.js").as_slice(),
                ),
                "/links.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("links.js").as_slice(),
                ),
                "/links.css" => (
                    "text/css; charset=utf-8",
                    include_bytes!("links.css").as_slice(),
                ),
                "/updates.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("updates.js").as_slice(),
                ),
                "/wave.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("wave.js").as_slice(),
                ),
                "/overview.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("overview.js").as_slice(),
                ),
                "/playlist-library.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("playlist-library.js").as_slice(),
                ),
                "/soundcloud-source.png" => (
                    "image/png",
                    include_bytes!("assets/soundcloud-source.png").as_slice(),
                ),
                "/soundwave-logo.svg" => (
                    "image/svg+xml",
                    include_bytes!("assets/soundwave-logo.svg").as_slice(),
                ),
                "/soundwave-icon.svg" => (
                    "image/svg+xml",
                    include_bytes!("assets/soundwave-icon.svg").as_slice(),
                ),
                "/player-vinyl.png" => (
                    "image/png",
                    include_bytes!("assets/player-vinyl.png").as_slice(),
                ),
                "/manrope-latin.woff2" => (
                    "font/woff2",
                    include_bytes!("assets/manrope-latin.woff2").as_slice(),
                ),
                "/manrope-cyrillic.woff2" => (
                    "font/woff2",
                    include_bytes!("assets/manrope-cyrillic.woff2").as_slice(),
                ),
                _ => {
                    responder.respond(response(404, "text/plain", Vec::new()));
                    return;
                }
            };
            responder.respond(response(200, kind, body.to_vec()));
        })
        .with_url("player://localhost/")
        .with_navigation_handler(|address| address == HOME)
        .with_new_window_req_handler(|address, _| {
            if address == API_HELP || address == DISCORD_PORTAL || is_soundcloud_source(&address) {
                crate::account::open_browser(&address);
            }
            NewWindowResponse::Deny
        })
        .build(&window)?;

    let mut minimized = false;
    event_loop.run(move |event, _, flow| {
        let _keep_alive = (&webview, &window, &context);
        *flow = ControlFlow::Wait;
        let close = match event {
            Event::UserEvent(AppEvent::Icon(resource)) => {
                crate::app_icons::set(&window, resource);
                false
            }
            Event::UserEvent(AppEvent::Audio(event)) => {
                audio.handle(event, &webview);
                false
            }
            Event::UserEvent(AppEvent::Update(event)) => updater.handle(event, &webview),
            Event::UserEvent(AppEvent::Link(event)) => {
                links.handle(event, &window, &webview);
                false
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(_) | WindowEvent::Focused(_),
                ..
            } => {
                // Keep the native audio session and room control messages running.
                // A suspended WebView could miss the end of the current track.
                let next = window.is_minimized();
                if next != minimized {
                    minimized = next;
                    let _ = webview.set_visible(!minimized);
                    let _ = webview.set_memory_usage_level(if minimized {
                        MemoryUsageLevel::Low
                    } else {
                        MemoryUsageLevel::Normal
                    });
                }
                false
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => true,
            _ => false,
        };
        if close {
            presence.close();
            if let Some(worker) = presence_worker.take() {
                let _ = worker.join();
            }
            *flow = ControlFlow::Exit;
            return;
        }
        if let Some(next) = audio.update(&webview) {
            *flow = ControlFlow::WaitUntil(next);
        }
    })
}

fn is_player_fetch(headers: &HeaderMap, request_token: &str) -> bool {
    headers
        .get("x-soundwave-token")
        .is_some_and(|token| token == request_token)
}

fn is_soundcloud_source(address: &str) -> bool {
    url::Url::parse(address).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str() == Some("soundcloud.com")
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.query().is_none()
    })
}

pub fn startup_error(error: &str) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(owner: *mut c_void, text: *const u16, title: *const u16, flags: u32) -> i32;
    }

    let text: Vec<u16> = format!("Could not start soundwave.\n\n{error}")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let title: Vec<u16> = "soundwave\0".encode_utf16().collect();
    // The UTF-16 buffers are NUL-terminated and live through the synchronous call.
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), 0x10) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn internal_routes_require_the_current_player_token() {
        let mut headers = HeaderMap::new();
        assert!(!is_player_fetch(&headers, "current"));
        headers.insert("x-soundwave-token", "old-instance".parse().unwrap());
        assert!(!is_player_fetch(&headers, "current"));
        headers.insert("x-soundwave-token", "current".parse().unwrap());
        assert!(is_player_fetch(&headers, "current"));
    }
}
