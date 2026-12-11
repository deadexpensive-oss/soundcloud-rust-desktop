use crate::{catalog::Catalog, discord::Presence};
use std::{error::Error, ffi::c_void, io, path::PathBuf};
use tao::{
    dpi::{LogicalSize, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    platform::windows::{IconExtWindows, WindowBuilderExtWindows},
    window::{Icon, WindowBuilder},
};
use wry::http::{Method, Response};
use wry::{NewWindowResponse, WebContext, WebViewBuilder};

const HOME: &str = "http://player.localhost/";
const API_HELP: &str =
    "https://help.soundcloud.com/hc/en-us/articles/115003446727-SoundCloud-Public-APIs";
const DISCORD_PORTAL: &str = "https://discord.com/developers/applications";
const CONTENT_POLICY: &str = concat!(
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; ",
    "img-src 'self' https://*.sndcdn.com; ",
    "connect-src 'self' https://playback.media-streaming.soundcloud.cloud https://*.sndcdn.com; ",
    "media-src blob: https://playback.media-streaming.soundcloud.cloud https://*.sndcdn.com; ",
    "base-uri 'none'; form-action 'none'"
);

pub(crate) fn response(status: u16, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .header("Content-Security-Policy", CONTENT_POLICY)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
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
    let event_loop = EventLoop::new();

    let window = WindowBuilder::new()
        .with_title("soundwave")
        .with_window_icon(Icon::from_resource(1, Some(PhysicalSize::new(32, 32))).ok())
        .with_taskbar_icon(Icon::from_resource(1, Some(PhysicalSize::new(64, 64))).ok())
        .with_inner_size(LogicalSize::new(1150.0, 780.0))
        .with_min_inner_size(LogicalSize::new(480.0, 360.0))
        .build(&event_loop)?;

    let catalog = Catalog::open(profile.clone())?;
    let (presence, worker) = Presence::start()?;
    let mut presence_worker = Some(worker);
    let presence_protocol = presence.clone();
    let mut context = WebContext::new(Some(profile.join("WebView2")));
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_asynchronous_custom_protocol("player".into(), move |_, request, responder| {
            if request.uri().path() == "/discord/presence" {
                presence_protocol.handle(&request, responder);
                return;
            }
            if request.uri().path().starts_with("/api/") {
                catalog.handle(&request, responder);
                return;
            }
            if request.method() != Method::GET {
                responder.respond(response(405, "text/plain", Vec::new()));
                return;
            }

            let (kind, body) = match request.uri().path() {
                "/" => (
                    "text/html; charset=utf-8",
                    include_bytes!("player.html").as_slice(),
                ),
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
                "/discord.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("discord.js").as_slice(),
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
                "/hls.light.min.js" => (
                    "text/javascript; charset=utf-8",
                    include_bytes!("assets/hls.light.min.js").as_slice(),
                ),
                "/soundcloud-source.png" => (
                    "image/png",
                    include_bytes!("assets/soundcloud-source.png").as_slice(),
                ),
                "/wave-hero.jpg" => (
                    "image/jpeg",
                    include_bytes!("assets/wave-hero.jpg").as_slice(),
                ),
                "/soundwave-cat.png" => (
                    "image/png",
                    include_bytes!("assets/soundwave-cat.png").as_slice(),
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
        .with_clipboard(true)
        .with_navigation_handler(|address| address == HOME)
        .with_new_window_req_handler(|address, _| {
            if address == API_HELP || address == DISCORD_PORTAL || is_soundcloud_source(&address) {
                crate::account::open_browser(&address);
            }
            NewWindowResponse::Deny
        })
        .build(&window)?;

    event_loop.run(move |event, _, flow| {
        let _keep_alive = (&webview, &window, &context);
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                presence.close();
                if let Some(worker) = presence_worker.take() {
                    let _ = worker.join();
                }
                *flow = ControlFlow::Exit;
            }
            _ => {}
        }
    })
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
