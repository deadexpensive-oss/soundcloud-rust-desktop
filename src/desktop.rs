use crate::native::{self, Host};
use crate::{audio, catalog::Catalog, discord::Presence, links, tray, update};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use http::{HeaderMap, Request, Response};
pub(crate) use native::NativeUi;
use std::{error::Error, ffi::c_void, io, path::PathBuf};
use tao::{
    dpi::{LogicalSize, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows},
    window::{Icon, WindowBuilder},
};

pub(crate) struct RequestAsyncResponder(pub(crate) Box<dyn FnOnce(Response<Vec<u8>>) + Send>);
impl RequestAsyncResponder {
    pub fn respond(self, res: Response<Vec<u8>>) {
        (self.0)(res)
    }
}

pub(crate) enum AppEvent {
    Frame,
    Image(native::Loaded),
    Host(u64, Host),
    Reply(u64, u32, u16, Vec<u8>),
    Icon(u16),
    Tray(tray::Action),
    Audio(audio::Event),
    Update(update::Event),
    Link(links::Event),
}
impl AppEvent {
    // Both UI tasks and their asynchronous results belong to a particular
    // account context. A fresh QuickJS instance starts request IDs from one.
    pub(crate) fn from_previous_ui(&self, generation: u64) -> bool {
        match self {
            Self::Host(epoch, _) | Self::Reply(epoch, ..) => *epoch != generation,
            _ => false,
        }
    }
}

const API_HELP: &str =
    "https://help.soundcloud.com/hc/en-us/articles/115003446727-SoundCloud-Public-APIs";
const DISCORD_PORTAL: &str = "https://discord.com/developers/applications";
pub(crate) fn response(status: u16, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .body(body)
        .expect("static response")
}

fn application_request(
    url: &str,
    method: &str,
    headers: &str,
    body: String,
    token: &str,
) -> Option<Request<Vec<u8>>> {
    if url.len() > 16384
        || !url.starts_with('/')
        || url.starts_with("//")
        || url.contains(['#', '\\'])
        || headers.len() > 8192
        || body.len() > 4 * 1024 * 1024
    {
        return None;
    }
    let mut builder = Request::builder().method(method).uri(url);
    let fields: std::collections::BTreeMap<String, String> = serde_json::from_str(headers).ok()?;
    for (name, value) in fields {
        if matches!(name.as_str(), "content-type" | "x-soundwave-token") {
            builder = builder.header(name, value)
        }
    }
    let req = builder.body(body.into_bytes()).ok()?;
    if !is_player_fetch(req.headers(), token) || req.uri().authority().is_some() {
        return None;
    }
    let path = req.uri().path();
    (path.starts_with("/api/") || matches!(path, "/discord/presence" | "/app-icons/list.json"))
        .then_some(req)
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
        .replace("__SOUNDWAVE_ROOM_PAGE__", crate::links::room_page())
        .replace("__SOUNDWAVE_VERSION__", env!("CARGO_PKG_VERSION"));
    let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();

    let window = WindowBuilder::new()
        .with_title("soundwave")
        .with_visible(false)
        .with_window_icon(Icon::from_resource(1, Some(PhysicalSize::new(32, 32))).ok())
        .with_taskbar_icon(Icon::from_resource(1, Some(PhysicalSize::new(64, 64))).ok())
        .with_inner_size(LogicalSize::new(1150.0, 780.0))
        .with_min_inner_size(LogicalSize::new(480.0, 360.0))
        .build(&event_loop)?;

    let (presence, worker) = Presence::start()?;
    let mut presence_worker = Some(worker);
    let proxy = event_loop.create_proxy();
    let mut tray = tray::Tray::new(&window, proxy.clone());
    links.listen(proxy.clone())?;
    let mut audio = audio::Output::new(proxy.clone(), catalog.media_route());
    let mut updater = update::Updater::new(profile.clone(), proxy.clone());
    let update_token = request_token.clone();
    let has_icon_access = catalog.icon_access();
    let ready = format!(r#"{{"links":"ready","token":"{request_token}"}}"#);
    let tray_on = format!(r#"{{"tray":true,"token":"{request_token}"}}"#);
    let tray_off = format!(r#"{{"tray":false,"token":"{request_token}"}}"#);
    let hwnd = window.hwnd();
    let tx = proxy.clone();
    let mut generation = 0u64;
    let open_ui = move |epoch: u64| {
        let tx = tx.clone();
        NativeUi::new(
            &page,
            profile.join("native-ui-v1.json"),
            hwnd,
            move |host| {
                let _ = tx.send_event(AppEvent::Host(epoch, host));
            },
        )
    };
    let mut ui = open_ui(generation)?;
    let mut surface = native::Surface::new(&window, &ui)?;
    window.set_visible(true);

    let frame_proxy = proxy.clone();
    let mut frames =
        native::FrameClock::new(move || frame_proxy.send_event(AppEvent::Frame).is_ok());
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        let check_visibility = matches!(
            &event,
            Event::WindowEvent {
                event: WindowEvent::Focused(_)
                    | WindowEvent::Resized(_)
                    | WindowEvent::CloseRequested,
                ..
            } | Event::UserEvent(AppEvent::Tray(_) | AppEvent::Link(_) | AppEvent::Icon(_))
        );
        let compose = matches!(&event, Event::MainEventsCleared);
        let close = match event {
            Event::UserEvent(ref task) if task.from_previous_ui(generation) => false,
            Event::UserEvent(AppEvent::Frame) => {
                frames.delivered();
                false
            }
            Event::UserEvent(AppEvent::Image(image)) => {
                surface.image(image);
                false
            }
            Event::RedrawRequested(_) => {
                surface.redraw();
                false
            }
            // A logout, session revocation or binding change discards the
            // complete UI context, including cached pages and pending jobs.
            Event::UserEvent(AppEvent::Host(_, Host::Reload)) => {
                generation += 1;
                ui.flush();
                audio = audio::Output::new(proxy.clone(), catalog.media_route());
                presence.clear_activity();
                links.reset_ui();
                match open_ui(generation).and_then(|next| {
                    let display = native::Surface::new(&window, &next)?;
                    Ok((next, display))
                }) {
                    Ok((next, display)) => {
                        ui = next;
                        surface = display;
                        surface.visibility(
                            &ui,
                            tray.hidden() || window.is_minimized(),
                            window.is_focused(),
                        );
                        false
                    }
                    Err(error) => {
                        startup_error(&error.to_string());
                        true
                    }
                }
            }
            Event::UserEvent(AppEvent::Host(epoch, host)) => {
                match host {
                    Host::Request(id, url, m, h, b) => {
                        let tx = proxy.clone();
                        let responder = RequestAsyncResponder(Box::new(move |res| {
                            let _ = tx.send_event(AppEvent::Reply(
                                epoch,
                                id,
                                res.status().as_u16(),
                                res.into_body(),
                            ));
                        }));
                        if let Some(req) = application_request(&url, &m, &h, b, &request_token) {
                            match req.uri().path() {
                                "/discord/presence" => presence.handle(&req, responder),
                                "/app-icons/list.json" => responder.respond(response(
                                    200,
                                    "application/json",
                                    crate::app_icons::list(),
                                )),
                                _ => catalog.handle(&req, responder),
                            }
                        } else {
                            responder.respond(response(403, "application/json", b"{}".to_vec()))
                        }
                    }
                    Host::Choose(id, s) => ui.choice(id, native::choose(hwnd, s)),
                    Host::Navigate(address) => {
                        if address == API_HELP
                            || address == DISCORD_PORTAL
                            || is_soundcloud_source(&address)
                        {
                            crate::account::open_browser(&address);
                        }
                    }
                    Host::Ipc(body) if body.len() <= 16_384 => {
                        if body == ready {
                            let _ = proxy.send_event(AppEvent::Link(links::Event::Ready));
                        } else if body == tray_on || body == tray_off {
                            let _ = proxy
                                .send_event(AppEvent::Tray(tray::Action::Enabled(body == tray_on)));
                        } else if let Ok(command) = serde_json::from_str(&body) {
                            audio.handle(audio::Event::Command(command), &ui);
                        } else if let Some(event) = update::parse(&body, &update_token) {
                            let _ = proxy.send_event(AppEvent::Update(event));
                        } else if let Some(icon) =
                            crate::app_icons::parse(&body, &update_token, &has_icon_access)
                        {
                            let _ = proxy.send_event(AppEvent::Icon(icon));
                        }
                    }
                    _ => (),
                }
                false
            }
            Event::UserEvent(AppEvent::Reply(_, id, status, bytes)) => {
                ui.reply(id, status, bytes);
                false
            }
            Event::UserEvent(AppEvent::Icon(resource)) => {
                crate::app_icons::set(&window, resource);
                tray.set_icon(&window, resource);
                false
            }
            Event::UserEvent(AppEvent::Audio(event)) => {
                audio.handle(event, &ui);
                false
            }
            Event::UserEvent(AppEvent::Update(event)) => updater.handle(event, &ui),
            Event::UserEvent(AppEvent::Tray(action)) => tray.handle(action, &window),
            Event::UserEvent(AppEvent::Link(event)) => {
                if tray.hidden() && matches!(event, links::Event::Open(_)) {
                    tray.restore(&window);
                }
                links.handle(event, &window, &ui);
                false
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => !tray.hide(&window),
            Event::WindowEvent { event, .. } => {
                surface.event(&event, &window, &ui);
                false
            }
            _ => false,
        };
        if close {
            ui.flush();
            tray.remove(&window);
            presence.close();
            if let Some(worker) = presence_worker.take() {
                let _ = worker.join();
            }
            *flow = ControlFlow::Exit;
            return;
        }
        if check_visibility {
            surface.visibility(
                &ui,
                tray.hidden() || window.is_minimized(),
                window.is_focused(),
            );
        }
        let audio_tick = audio.update(&ui);
        if compose {
            ui.pump();
            surface.update(&ui, &window, &catalog, &proxy);
        }
        if let Some(next) = audio_tick
            .into_iter()
            .chain(ui.deadline())
            .chain(frames.schedule(surface.deadline()))
            .min()
        {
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
