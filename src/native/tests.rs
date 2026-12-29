use super::*;
use std::{cell::RefCell, path::PathBuf, rc::Rc};
const TEMPLATE: &str = include_str!("../player.html");
fn boot() -> (NativeUi, Rc<RefCell<Vec<Host>>>) {
    boot_with_preferences(PathBuf::new())
}
fn boot_with_preferences(prefs: PathBuf) -> (NativeUi, Rc<RefCell<Vec<Host>>>) {
    let out = Rc::new(RefCell::new(Vec::new()));
    let send = out.clone();
    let page = TEMPLATE
        .replace("__SOUNDWAVE_LOGIN__", "required")
        .replace("__SOUNDWAVE_COVERS__", "routed")
        .replace("__SOUNDWAVE_ICON_COUNT__", "1")
        .replace("__SOUNDWAVE_INVITE_ONLY__", "false")
        .replace(
            "__SOUNDWAVE_ROOM_PAGE__",
            "https://deadexpensive-oss.github.io/soundcloud-rust-desktop/",
        )
        .replace("__SOUNDWAVE_VERSION__", env!("CARGO_PKG_VERSION"))
        .replace("__PLAYER_REQUEST_TOKEN__", "fixture");
    let ui = NativeUi::new(&page, prefs, 0, move |host| send.borrow_mut().push(host)).unwrap();
    (ui, out)
}
fn settle(ui: &mut NativeUi, events: &RefCell<Vec<Host>>) {
    for _ in 0..5 {
        for event in events.take() {
            if let Host::Request(id, path, _, headers, _) = event {
                assert!(headers.contains("fixture"), "Missing token for {path}");
                let (status, result) = match path.as_str() {
                    "/discord/presence" => (200, r#"{"application_id":"123456789012345678"}"#),
                    "/api/network" => (200, r#"{"selected":{"mode":"system"},"relay":true}"#),
                    "/api/status" => (200, r#"{"connected":false,"configured":true}"#),
                    p if p.starts_with("/api/stream?") => {
                        (200, r#"{"url":"https://media.example.invalid/fixture"}"#)
                    }
                    "/api/social/registration-code" | "/api/social/password-code" => {
                        (200, r#"{"challenge":"12345678901234567890123456789012"}"#)
                    }
                    p if p.starts_with("/api/social/") => (401, r#"{"error":"unauthorized"}"#),
                    _ => (
                        200,
                        r#"{"tracks":[],"playlists":[],"users":[],"collection":[],"next":null}"#,
                    ),
                };
                ui.reply(id, status, result.as_bytes().to_vec());
            }
        }
        ui.pump();
    }
}
const OPEN_HOME: &str = r#"window.soundwaveAccess={username:'listener',ready:true,signedIn:true,canCheckProfile:true,unlinkSoundCloud:async()=>{}};
account.connected=true;account.checked=true;account.username='listener';catalogConfigured=true;
document.body.dataset.login='ready';$('#welcome').hidden=true;document.body.removeAttribute('inert');
for(const e of document.querySelectorAll('[inert]'))e.inert=false;showOverview()"#;

#[test]
fn native_boot() {
    let start = std::time::Instant::now();
    let (mut ui, events) = boot();
    assert!(events
        .borrow()
        .iter()
        .any(|e| matches!(e,Host::Request(_,p,_,_,_) if p=="/api/social/me")));
    settle(&mut ui, &events);
    assert_eq!(
        ui.eval::<String>("$('#welcome-title').textContent"),
        "Войти в soundwave"
    );
    let welcome = ui.snapshot(true).unwrap();
    assert!(welcome.contains("Войти в soundwave"));
    eprintln!(
        "native login boot {:?} ({} bytes)",
        start.elapsed(),
        welcome.len()
    );
    ui.eval::<()>(OPEN_HOME);
    settle(&mut ui, &events);
    let home = ui.snapshot(true).unwrap();
    assert!(home.contains("Моя волна"));
    ui.eval::<()>("$('#discord-settings').click()");
    settle(&mut ui, &events);
    let panel = ui.snapshot(true).unwrap();
    assert!(ui.eval::<bool>("$('#discord-dialog').open"));
    assert!(panel.contains("Настройки") || panel.contains("Приложение"));
    eprintln!(
        "native UI ready {:?} ({},{})",
        start.elapsed(),
        home.len(),
        panel.len()
    );
}

#[test]
fn native_text() {
    let mut t = text::Text::new().unwrap();
    assert!(t.check_font());
    let run = t
        .get("Моя волна", text::Font::default(), 600., true)
        .unwrap();
    eprintln!("Manrope {}x{}", run.width, run.height);
    assert!(run.width > 50. && run.width < 120.);
    assert_eq!(run.char_at(0., 2.), 0);
    assert!(run.caret(6).0 > 10.);
}

fn layout(ui: &NativeUi, t: &mut text::Text, old: &scene::Scene) -> scene::Scene {
    let dump = ui.snapshot(true).unwrap();
    let view = scene::View::decode(&dump).unwrap();
    let frame = scene::Scene::create(view, 1150., 740., t, old).unwrap();
    ui.send("geometryUpdate", (frame.geometry(),));
    frame
}
#[test]
fn native_layout() {
    let (mut ui, events) = boot();
    ui.resize(1150., 740., 1., false);
    let mut text = text::Text::new().unwrap();
    let mut old = scene::Scene::default();
    for name in ["welcome", "home", "settings", "discord", "about"] {
        match name {
            "home" => ui.eval::<()>(OPEN_HOME),
            "settings" => ui.eval::<()>("$('#discord-settings').click()"),
            "discord" => ui.eval::<()>("$('[data-panel=integrations]').click()"),
            "about" => ui.eval::<()>("$('[data-panel=about]').click()"),
            _ => (),
        }
        settle(&mut ui, &events);
        let frame = layout(&mut ui, &mut text, &old);
        eprintln!(
            "\n{name}: {} items, {} visible",
            frame.items.len(),
            frame.paint.len()
        );
        for it in &frame.items {
            let n = &it.node;
            if !n.id.is_empty() || n.has("welcome-panel") || n.has("sidebar-inner") {
                let b = it.rect;
                eprintln!(
                    "{} {:25} {:4.0} {:4.0} {:4.0} {:4.0} {}",
                    n.u,
                    if n.id.is_empty() { &n.c } else { &n.id },
                    b.x,
                    b.y,
                    b.w,
                    b.h,
                    if it.visible { "" } else { "hidden" }
                );
            }
        }
        if name == "about" {
            assert!(ui.eval::<bool>("!$('[data-settings=about]').hidden&&!$('[data-settings=about] img')&&!$('[data-settings=about] h3')"));
            assert!(frame
                .items
                .iter()
                .any(|e| e.visible && e.node.text.contains("Плеер для SoundCloud")));
        }
        assert!(frame.paint.len() > 12);
        capture(name, &frame, &mut text, 1.);
        old = frame;
    }
}

fn capture(name: &str, s: &scene::Scene, cache: &mut text::Text, dpi: f32) {
    use windows::Win32::System::Com::*;
    let Some(path) = std::env::var_os("SW_TEST_OUT") else {
        return;
    };
    let w = (s.screen.w * dpi) as u32;
    let h = (s.screen.h * dpi) as u32;
    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        {
            let (d, bmp) = draw::Canvas::memory(w, h, dpi).unwrap();
            let mut painter = paint::Painter::default();
            painter.sync(s);
            painter.paint(&d, s, cache, true).unwrap();
            let mut dest = vec![0u8; w as usize * h as usize * 4];
            bmp.CopyPixels(std::ptr::null(), w * 4, &mut dest).unwrap();
            for p in dest.chunks_exact_mut(4) {
                p.swap(0, 2)
            }
            let path = std::path::Path::new(&path).join(format!("{name}.png"));
            image::save_buffer(path, &dest, w, h, image::ColorType::Rgba8).unwrap()
        }
        if hr.is_ok() {
            CoUninitialize()
        }
    }
}

#[test]
fn native_email_hint() {
    let mut font = text::Text::new().unwrap();
    for (name, button) in [("signup", "switch"), ("recovery", "forgot")] {
        let (mut ui, events) = boot();
        ui.resize(1150., 740., 1., false);
        settle(&mut ui, &events);
        ui.eval::<()>(&format!("$('#welcome-{button}').click()"));
        settle(&mut ui, &events);
        assert!(!ui.snapshot(true).unwrap().contains("welcome-spam-hint"));
        ui.eval::<()>(
            "$('#welcome-email').value='listener@example.invalid';$('#welcome-submit').click()",
        );
        settle(&mut ui, &events);
        let frame = layout(&mut ui, &mut font, &scene::Scene::default());
        let hint = frame
            .items
            .iter()
            .find(|e| e.node.id == "welcome-spam-hint" && e.visible);
        capture(name, &frame, &mut font, 1.);
        assert!(
            hint.is_some_and(|e| e.node.text.contains("«Спам»")),
            "{name}"
        );
    }
}

const FILL_HOME: &str = r#"
const titles=['Невесомость','Лунный свет','Ночной трамвай','Разговор','Только лето','Больше не спится','Вечернее небо','Рассвет','Звуки в проводах','Ветер','Мосты','Снег'];
overview.recent=titles.map((title,i)=>normalizeTrack({title,urn:'soundcloud:tracks:'+(i+1),artist:'Ночной трамвай',url:'https://soundcloud.com/test/'+(i+1), duration:154000,access:'playable',playable:true,liked:i===1}));
overview.playlists=titles.slice(0,8).map((title,i)=>({title,urn:'soundcloud:playlists:'+(i+1),count:0,artist:'listener',section:'playlists'}));
renderPlaylistShelf();render(true);
setPlaybackQueue(overview.recent);playback.index=1;showPlayingTrack(overview.recent[1]);playbackPosition();
"#;

fn populated() -> (NativeUi, Rc<RefCell<Vec<Host>>>) {
    let (mut ui, events) = boot();
    ui.resize(1150., 740., 1., false);
    settle(&mut ui, &events);
    ui.eval::<()>(OPEN_HOME);
    settle(&mut ui, &events);
    ui.eval::<()>(FILL_HOME);
    settle(&mut ui, &events);
    (ui, events)
}
fn pointer(ui: &NativeUi, s: &scene::Scene, x: f32, y: f32, button: i32) {
    let id = s.hit(x, y);
    for kind in ["move", "down", "up"] {
        ui.send(
            "input",
            (serde_json::json!({"id":id,"kind":kind,"x":x,"y":y,"button":button}).to_string(),),
        );
    }
}
#[test]
fn native_player() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    capture("populated", &frame, &mut font, 1.);
    for item in frame
        .items
        .iter()
        .filter(|e| e.visible && (!e.node.id.is_empty() || e.node.has("track-play")))
    {
        let b = item.rect;
        let hit = frame
            .by_id(frame.hit(b.cx(), b.cy()))
            .map(|t| format!("{} {}", t.node.id, t.node.c))
            .unwrap_or_default();
        eprintln!(
            "{} {} {:.0},{:.0} {:.0}x{:.0} hit: {hit}",
            item.node.id, item.node.c, b.x, b.y, b.w, b.h
        );
    }
    let b = frame.find("volume").unwrap().rect;
    pointer(&ui, &frame, b.x + b.w * 0.25, b.cy(), 0);
    settle(&mut ui, &events);
    assert_eq!(ui.eval::<String>("$('#volume').value"), "25");
    frame = layout(&mut ui, &mut font, &frame);
    let b = frame
        .items
        .iter()
        .find(|t| t.node.has("track-play") && t.visible)
        .unwrap()
        .rect;
    pointer(&ui, &frame, b.cx(), b.cy(), 2);
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    capture("track-actions", &frame, &mut font, 1.);
    assert!(frame.find("track-menu").is_some_and(|e| e.visible));
    ui.send(
        "input",
        (r#"{"kind":"key","key":"Escape","code":"Escape"}"#.to_string(),),
    );
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("$('#track-menu').hidden"));
    let b = frame.find("discord-settings").unwrap().rect;
    pointer(&ui, &frame, b.cx(), b.cy(), 0);
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("$('#discord-dialog').open"));
}

#[test]
fn native_frames() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    settle(&mut ui, &events);
    let mut increments = 0;
    for i in 0..5 {
        ui.eval::<()>(&format!("$('#seek').value=String({i});showSliderLevel($('#seek'),{i},154);$('#elapsed').textContent='0:0{i}';$('#seek').setAttribute('aria-valuetext','0:0{i} из 2:34')"));
        let start = std::time::Instant::now();
        let data = ui.snapshot(false).unwrap();
        let snapshot = start.elapsed();
        if data.is_empty() {
            eprintln!("Clean at {i}");
            continue;
        }
        if let Some(time) = data.strip_prefix('@') {
            increments += 1;
            frame.apply_paint(time, &mut font).unwrap();
            assert_eq!(frame.find("seek").unwrap().node.value, i.to_string());
            assert_eq!(frame.find("elapsed").unwrap().node.text, format!("0:0{i}"));
            eprintln!("Clock {i} {} bytes {:?}", data.len(), start.elapsed());
            continue;
        }
        let view = scene::View::decode(&data).unwrap();
        let decode = start.elapsed() - snapshot;
        frame = scene::Scene::create(view, 1150., 740., &mut font, &frame).unwrap();
        let layout = start.elapsed() - snapshot - decode;
        ui.send("geometryUpdate", (frame.geometry(),));
        ui.pump();
        eprintln!("Frame {i} {}B {} objects snap {snapshot:?}, decode {decode:?}, layout {layout:?}, total: {:?}",data.len(),frame.items.len(),start.elapsed());
    }
    assert!(increments >= 4, "the clock reflowed the library");
}

#[test]
fn native_hover_changes_only_row() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    let b = frame
        .items
        .iter()
        .find(|t| t.node.has("track-play") && t.visible)
        .unwrap()
        .rect;
    let id = frame.hit(b.cx(), b.cy());
    let t = std::time::Instant::now();
    ui.send(
        "input",
        (serde_json::json!({"kind":"move","id":id,"x":b.cx(),"y":b.cy()}).to_string(),),
    );
    let data = ui.snapshot(false).unwrap();
    eprintln!(
        "Hover {} bytes {:?} {}",
        data.len(),
        t.elapsed(),
        data.chars().take(78).collect::<String>()
    );
    frame
        .apply_paint(
            data.strip_prefix('@').expect("expected an ink change"),
            &mut font,
        )
        .unwrap();
    let action = frame
        .items
        .iter()
        .find(|e| e.node.has("track-add") && e.visible)
        .unwrap();
    assert_eq!(action.opacity, 1.);
    assert_eq!(
        frame
            .items
            .iter()
            .find(|e| e.node.has("duration") && e.visible)
            .unwrap()
            .opacity,
        0.
    );
    capture("hover", &frame, &mut font, 1.);
    ui.send("input", (r#"{"kind":"leave"}"#.to_string(),));
    let data = ui.snapshot(false).unwrap();
    frame
        .apply_paint(data.strip_prefix('@').unwrap(), &mut font)
        .unwrap();
    assert_eq!(
        frame
            .items
            .iter()
            .find(|e| e.node.has("track-add") && e.visible)
            .unwrap()
            .opacity,
        0.
    );
}

fn type_text(ui: &NativeUi, value: &str) {
    ui.send(
        "input",
        (serde_json::json!({"kind":"text","text":value}).to_string(),),
    )
}
fn key(ui: &NativeUi, key: &str, code: &str, ctrl: bool) {
    ui.send(
        "input",
        (serde_json::json!({"kind":"key","key":key,"code":code,"ctrl":ctrl}).to_string(),),
    )
}
fn visit(ui: &NativeUi, frame: &scene::Scene, selector: &str) {
    let id = ui.eval::<u32>(&format!("__native.uid($('{selector}'))"));
    let item = frame
        .by_id(id)
        .unwrap_or_else(|| panic!("missing {selector}"));
    let b = item.visible_part();
    assert!(
        b.visible(),
        "{selector} outside the window: {:?}",
        item.rect
    );
    pointer(ui, frame, b.cx(), b.cy(), 0);
}

#[test]
fn native_navigation() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    visit(&ui, &frame, "#discord-settings");
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    assert!(frame.modal != 0);
    for name in [
        "general",
        "audio",
        "integrations",
        "import",
        "network",
        "about",
    ] {
        visit(&ui, &frame, &format!("[data-panel={name}]"));
        settle(&mut ui, &events);
        frame = layout(&mut ui, &mut font, &frame);
        capture(&format!("panel-{name}"), &frame, &mut font, 1.);
        assert!(
            ui.eval::<bool>(&format!("!$('[data-settings={name}]').hidden")),
            "wrong panel {name}"
        );
        if name == "import" {
            assert!(
                ui.eval::<bool>("!!window.soundwavePlaylistImport&&!$('#import-content').hidden"),
                "playlist import unavailable"
            );
        }
    }
    key(&ui, "Escape", "Escape", false);
    settle(&mut ui, &events);
    assert!(!ui.eval::<bool>("$('#discord-dialog').open"));
    key(&ui, "k", "KeyK", true);
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("document.activeElement===$('#query')"));
    type_text(&ui, "Лунный свет");
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("view.name==='search'&&view.search==='Лунный свет'"));
    key(&ui, "Enter", "Enter", false);
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    assert_eq!(frame.find("query").unwrap().node.text, "Лунный свет");
    visit(&ui, &frame, "[data-search-kind=playlists]");
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("view.searchKind==='playlists'"));
    capture("search", &layout(&mut ui, &mut font, &frame), &mut font, 1.);
}

#[test]
fn native_keyboard_login() {
    let (mut ui, events) = boot();
    let mut font = text::Text::new().unwrap();
    ui.resize(1150., 740., 1., false);
    settle(&mut ui, &events);
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    assert_eq!(frame.by_id(frame.active).unwrap().node.id, "welcome-email");
    type_text(&ui, "listener@example.invalid");
    key(&ui, "Tab", "Tab", false);
    assert!(ui.eval::<bool>("document.activeElement===$('#welcome-forgot')||document.activeElement===$('#welcome-password')"));
    visit(&ui, &frame, "#welcome-password");
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    type_text(&ui, "fixture-only");
    let data = ui.snapshot(false).unwrap();
    assert!(
        !data.contains("fixture-only"),
        "password was exposed to the painter"
    );
    frame
        .apply_paint(
            data.strip_prefix('@')
                .expect("password input changed layout"),
            &mut font,
        )
        .unwrap();
    assert_eq!(
        frame.find("welcome-password").unwrap().node.text,
        "•".repeat(12)
    );
    key(&ui, "a", "KeyA", true);
    key(&ui, "Backspace", "Backspace", false);
    assert!(ui.eval::<bool>("$('#welcome-password').value===''"));
    visit(&ui, &frame, "#welcome-forgot");
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    visit(&ui, &frame, "#welcome-email");
    key(&ui, "a", "KeyA", true);
    type_text(&ui, "listener@example.invalid");
    key(&ui, "Enter", "Enter", false);
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("!$('#welcome-code-field').hidden"));
    type_text(&ui, "01234567");
    assert_eq!(ui.eval::<String>("$('#welcome-code').value"), "012345");
}

#[test]
fn native_adaptive_layout() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = scene::Scene::default();
    for (w, h, scale) in [
        (480., 360., 1.),
        (760., 564., 1.),
        (1366., 768., 1.25),
        (1707., 912., 1.5),
    ] {
        ui.resize(w, h, scale, false);
        settle(&mut ui, &events);
        let view = scene::View::decode(&ui.snapshot(true).unwrap()).unwrap();
        frame = scene::Scene::create(view, w, h, &mut font, &frame).unwrap();
        ui.send("geometryUpdate", (frame.geometry(),));
        capture(&format!("player-{w}"), &frame, &mut font, scale);
        for id in [
            "toggle-play",
            "seek",
            "volume",
            "query",
            "discord-settings",
            "next",
        ] {
            let control = frame
                .find(id)
                .unwrap_or_else(|| panic!("missing {id} at width {w}"));
            let b = control.rect;
            assert!(
                control.visible
                    && b.x >= -0.5
                    && b.y >= -0.5
                    && b.right() <= w + 0.5
                    && b.bottom() <= h + 0.5,
                "{}: {id} is clipped at {:?}",
                w,
                b
            );
        }
        let original = frame.find("query").unwrap().rect;
        let id = frame.find("home-playlists").unwrap().node.u;
        if frame.scroll(id, false, 9999.) {
            frame.position(&mut font);
            let search = frame.find("query").unwrap().rect;
            assert!(
                search.y >= 0.0 && search.y <= original.y + 1.0,
                "search scrolled out"
            );
            assert!(frame.scroll(id, false, -9999.));
            frame.position(&mut font);
        }
    }
}

#[test]
fn native_player_has_no_owner_panel() {
    let (mut ui, events) = boot();
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("!$('#admin-open')&&!$('#admin-dialog')&&!__native.panels['/admin.js']&&!__native.panels['/admin.css']"));
}

#[test]
fn native_playback_messages() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    let b = frame
        .items
        .iter()
        .find(|t| t.node.has("track-play") && t.visible)
        .unwrap()
        .rect;
    pointer(&ui, &frame, b.cx(), b.cy(), 0);
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("typeof ''.toWellFormed==='function'"));
    assert!(
        ui.eval::<bool>("playback.ready&&playback.index===0&&!audio.paused"),
        "a row did not issue the load and play commands"
    );
    assert_eq!(
        ui.eval::<String>("$('#playing-title').textContent"),
        "Невесомость"
    );
    // Send only synthetic Windows player messages. The host above records all
    // IPC and never dispatches the load to a media decoder or external URL.
    let id=ui.eval::<u32>("(()=>{let id;const save=ipc.postMessage;ipc.postMessage=s=>id=JSON.parse(s).id;audio.controls(true,true);ipc.postMessage=save;return id})()");
    let emit = |ui: &NativeUi, event: &str, position: f64| {
        ui.emit(
            "audio",
            &serde_json::json!({"id":id,"event":event,"position":position,"duration":154.0})
                .to_string(),
        );
    };
    emit(&ui, "playing", 0.);
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    assert!(ui.eval::<bool>("document.body.classList.contains('meters-active')"));
    assert!(!frame.find("seek").unwrap().node.disabled);
    let mut full = 0;
    for i in 1..=12 {
        emit(&ui, "timeupdate", i as f64 * 0.25);
        settle(&mut ui, &events);
        let data = ui.snapshot(false).unwrap();
        if let Some(patch) = data.strip_prefix('@') {
            frame.apply_paint(patch, &mut font).unwrap();
        } else if !data.is_empty() {
            full += 1;
            frame = layout(&mut ui, &mut font, &frame);
        }
    }
    eprintln!("Full layouts on 12 playback ticks: {full}");
    assert_eq!(frame.find("elapsed").unwrap().node.text, "0:03");
    assert!(full <= 2);
    capture("playing", &frame, &mut font, 1.);
    visit(&ui, &frame, "#toggle-play");
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("audio.paused&&!document.body.classList.contains('meters-active')"));
    ui.emit(
        "audio",
        &serde_json::json!({"id":id,"key":"play"}).to_string(),
    );
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("!audio.paused"));
    ui.emit(
        "audio",
        &serde_json::json!({"id":id,"key":"next"}).to_string(),
    );
    settle(&mut ui, &events);
    assert_eq!(
        ui.eval::<String>("$('#playing-title').textContent"),
        "Лунный свет"
    );
    emit(&ui, "ended", 154.);
    settle(&mut ui, &events);
    assert_eq!(
        ui.eval::<String>("$('#playing-title').textContent"),
        "Лунный свет"
    );
}

#[test]
fn native_large_library() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    settle(&mut ui, &events);
    let start = Instant::now();
    ui.eval::<()>(r#"beginTask();view.name='account';account.section='likes';account.busy=false;account.next=null;
      account.tracks=Array.from({length:1000},(_,k)=>({...overview.recent[k%12],urn:'soundcloud:tracks:'+(100+k),url:'https://soundcloud.com/test/'+(100+k),title:'Запись '+(k+1),liked:true}));rememberTrackLikes(account.tracks,true);render(true)"#);
    settle(&mut ui, &events);
    let controller = start.elapsed();
    let dump = ui.snapshot(true).unwrap();
    let snapshot = start.elapsed() - controller;
    let view = scene::View::decode(&dump).unwrap();
    let decoded = start.elapsed() - controller - snapshot;
    frame = scene::Scene::create(view, 1150., 740., &mut font, &frame).unwrap();
    let layout_time = start.elapsed() - controller - snapshot - decoded;
    ui.send("geometryUpdate", (frame.geometry(),));
    let tracks = frame.find("tracks").unwrap();
    let first = frame.items.iter().find(|t| t.node.has("track")).unwrap();
    eprintln!("Library {:?} controller {controller:?}, snap {snapshot:?}, decode {decoded:?}, layout {layout_time:?}, {} nodes, {} bytes, page {} tracks {:?} first {:?}", start.elapsed(),frame.items.len(),dump.len(),frame.page_height,tracks.rect,first.rect);
    assert!(frame.page_height >= 52000.);
    assert!(frame.items.len() < 640);
    let height = frame.page_height;
    assert!(frame
        .items
        .iter()
        .any(|e| e.node.text == "Запись 1" && e.visible));
    capture("library", &frame, &mut font, 1.);
    let start = Instant::now();
    assert!(frame.scroll(0, false, 1e6));
    frame.position(&mut font);
    ui.send("geometryUpdate", (frame.geometry(),));
    let moved = start.elapsed();
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    eprintln!(
        "End moved {moved:?}, total {:?} page {} pos {}",
        start.elapsed(),
        frame.page_height,
        frame.page_y
    );
    assert!(frame
        .items
        .iter()
        .any(|e| e.node.text == "Запись 1000" && e.visible));
    assert!((frame.page_height - height).abs() < 1.);
    assert!(frame.items.len() < 640);
    capture("library-end", &frame, &mut font, 1.);
    let r = frame
        .items
        .iter()
        .rev()
        .find(|e| e.node.has("track-play") && e.visible)
        .unwrap()
        .rect;
    pointer(&ui, &frame, r.cx(), r.cy(), 0);
    assert!(ui.eval::<bool>("playback.queue.length===1000 && playback.index===999"));
    // The full library also remains available when going back up the list.
    assert!(frame.scroll(0, false, -26000.));
    frame.position(&mut font);
    ui.send("geometryUpdate", (frame.geometry(),));
    frame = layout(&mut ui, &mut font, &frame);
    assert!(frame
        .items
        .iter()
        .any(|e| e.node.text == "Запись 500" && e.visible));
    assert!(frame.items.len() < 640);
    assert!((frame.page_height - height).abs() < 1.);
}

#[test]
fn native_search_grid() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    ui.eval::<()>(r#"beginTask();view.name='search';view.search='Поиск';view.searchKind='tracks';view.loading=false;
      view.results=Array.from({length:173},(_,k)=>({...overview.recent[k%12],urn:'soundcloud:tracks:'+(200+k),url:'https://soundcloud.com/test/'+(200+k),title:'Запись '+(k+1),liked:true}));rememberTrackLikes(view.results,true);render(true)"#);
    settle(&mut ui, &events);
    let mut frame = scene::Scene::default();
    for (w, h) in [(1150., 740.), (730., 620.), (1376., 800.)] {
        ui.resize(w, h, 1., false);
        for at_end in [false, true] {
            ui.eval::<()>(if at_end {
                "window.scrollTo(0,10000000)"
            } else {
                "window.scrollTo(0,0)"
            });
            let mut size = 0.;
            for step in 0..4 {
                let dump = ui.snapshot(true).unwrap();
                let view = scene::View::decode(&dump).unwrap();
                frame = scene::Scene::create(view, w, h, &mut font, &frame).unwrap();
                ui.send("geometryUpdate", (frame.geometry(),));
                settle(&mut ui, &events);
                eprintln!(
                    "Grid w={w} step={step} size={} y={} nodes={}",
                    frame.page_height,
                    frame.page_y,
                    frame.items.len()
                );
                if step == 3 {
                    assert!(
                        (size - frame.page_height).abs() < 1.,
                        "grid changed height repeatedly"
                    )
                }
                size = frame.page_height;
            }
            capture(
                &format!(
                    "results-{}-{}",
                    w as i32,
                    if at_end { "end" } else { "start" }
                ),
                &frame,
                &mut font,
                1.,
            );
            let label = if at_end {
                "Запись 173"
            } else {
                "Запись 1"
            };
            assert!(
                frame
                    .items
                    .iter()
                    .any(|e| e.node.text == label && e.visible),
                "{label} width {w}"
            );
            assert!(frame.items.len() < 950);
        }
    }
}

#[test]
fn native_volume_delta() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    let r = frame.find("volume").unwrap().rect;
    let id = frame.hit(r.cx(), r.cy());
    assert_eq!(frame.find("volume").unwrap().node.u, id);
    let send = |kind: &str, level: f32| {
        ui.send("input",(serde_json::json!({"kind":kind,"x":r.x+r.w*level/100.,"y":r.cy(),"button":0,"id":id}).to_string(),));
    };
    send("down", 50.);
    frame = layout(&ui, &mut font, &frame);
    let start = Instant::now();
    for level in (10..50).rev() {
        send("move", level as f32);
        let dump = ui.snapshot(false).unwrap();
        frame
            .apply_paint(
                dump.strip_prefix('@').expect("volume did a full layout"),
                &mut font,
            )
            .unwrap();
        assert_eq!(
            frame.find("volume-value").unwrap().node.text,
            format!("{level}%")
        );
        assert_eq!(frame.find("volume").unwrap().node.value, level.to_string());
    }
    eprintln!("40 drag events {:?}", start.elapsed());
    send("up", 10.);
    assert!(ui.eval::<bool>(
        "$('#volume').value==='10' && localStorage.getItem('soundcloud-volume')==='10'"
    ));
    pointer(&ui, &frame, r.x + 0.15, r.cy(), 0);
    assert!(ui.eval::<bool>("$('#mute').getAttribute('aria-pressed')==='true'"));
    ui.eval::<()>("$('#mute').click()");
    assert!(ui.eval::<bool>("$('#volume').value==='10'"));
}

#[test]
fn native_animation_lifecycle() {
    use windows::Win32::System::Com::*;
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&mut ui, &mut font, &scene::Scene::default());
    settle(&mut ui, &events);
    frame = layout(&mut ui, &mut font, &frame);
    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        {
            let (d, _bmp) = draw::Canvas::memory(1150, 740, 1.).unwrap();
            let mut set = paint::Painter::default();
            set.sync(&frame);
            set.paint(&d, &frame, &mut font, true).unwrap();
            assert!(set.deadline(&frame, true).is_some(), "wave stopped");
            assert!(set.deadline(&frame, false).is_none(), "background wake");
            set.paint(&d, &frame, &mut font, false).unwrap();
            let start = Instant::now();
            for _ in 0..40 {
                set.render(&d, &frame, &mut font, true, true).unwrap()
            }
            eprintln!(
                "Halftone on memory canvas {:?} per frame",
                start.elapsed() / 40
            );
            assert!(frame.scroll(0, false, 1e6));
            frame.position(&mut font);
            set.sync(&frame);
            set.paint(&d, &frame, &mut font, true).unwrap();
            assert!(
                set.deadline(&frame, true).is_none(),
                "invisible wave kept animating"
            );
        }
        if hr.is_ok() {
            CoUninitialize()
        }
    }
}

// Exercise the real linked-account startup and lazy social panels while all
// host calls stay inside this in-memory fixture, including long polling.
fn social_fixture(ui: &mut NativeUi, events: &RefCell<Vec<Host>>, mismatch: bool) {
    profile_fixture(ui, events, mismatch, false);
}
fn profile_fixture(ui: &mut NativeUi, events: &RefCell<Vec<Host>>, mismatch: bool, owner: bool) {
    use serde_json::json;
    for _ in 0..14 {
        ui.pump();
        let pending = events.take();
        if pending.is_empty() {
            break;
        }
        for e in pending {
            let Host::Request(id, path, _, headers, _) = e else {
                continue;
            };
            assert!(headers.contains("fixture"));
            let scope = "a".repeat(64);
            let response = match path.split('?').next().unwrap() {
                "/api/social/me" => {
                    json!({"user":{"id":"fixture-local","username":"Listener","admin":owner,"soundcloud":{"username":"Test","waveScope":scope}}})
                }
                "/api/network" => json!({"selected":{"mode":"system"},"relay":true}),
                "/api/status" => json!({"connected":true,"configured":true}),
                "/api/profile" => {
                    json!({"username":"Test","waveScope":if mismatch{"b".repeat(64)}else{scope}})
                }
                "/api/social/direct/watch" => continue,
                "/api/social/direct/setup" => json!({"ready":true}),
                "/api/social/direct/inbox" => json!({"dialogs":[],"more":false,"unread":0}),
                "/api/social/direct/friends" => {
                    json!({"friends":[],"outgoing":[],"incoming":[],"recent":[{"id":"fixture-peer","username":"Friend","canWrite":true}]})
                }
                "/api/social/rooms/current" => json!({"room":null}),
                "/discord/presence" => json!({"application_id":"123456789012345678"}),
                _ => json!({"tracks":[],"playlists":[],"users":[],"collection":[],"next":null}),
            };
            ui.reply(id, 200, response.to_string().into_bytes());
        }
    }
}

#[test]
fn native_public_settings_stay_unprivileged_for_all_profiles() {
    for (owner, mismatch) in [(true, false), (false, false), (true, true)] {
        let (mut ui, events) = boot();
        ui.resize(1150., 740., 1., false);
        profile_fixture(&mut ui, &events, mismatch, owner);
        assert!(ui.eval::<bool>("!$('#admin-open')"));
        if mismatch {
            continue;
        }
        let mut font = text::Text::new().unwrap();
        let mut frame = layout(&ui, &mut font, &scene::Scene::default());
        visit(&ui, &frame, "#discord-settings");
        profile_fixture(&mut ui, &events, false, owner);
        frame = layout(&ui, &mut font, &frame);
        assert!(frame.find("admin-open").is_none());
        assert!(!ui.eval::<bool>("!!window.createSoundwaveAdmin"));
    }
}

#[test]
fn native_auth_checks_binding_and_loads_messages() {
    let (mut wrong, bad) = boot();
    wrong.resize(1150., 740., 1., false);
    social_fixture(&mut wrong, &bad, true);
    assert!(!wrong.eval::<bool>("window.soundwaveAccess.ready"));
    assert!(wrong.eval::<bool>(
        "!$('#welcome').hidden && $('#welcome').textContent.includes('Профили не совпадают')"
    ));
    drop(wrong);
    let (mut ui, events) = boot();
    ui.resize(1150., 740., 1., false);
    social_fixture(&mut ui, &events, false);
    assert!(ui.eval::<bool>(
        "window.soundwaveAccess.ready && $('#welcome').hidden && account.username==='Test'"
    ));
    assert!(ui.eval::<bool>("!$('#direct-open').hidden && !window.createDirectView"));
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    capture("signed-in", &frame, &mut font, 1.);
    visit(&ui, &frame, "#rooms-open");
    social_fixture(&mut ui, &events, false);
    frame = layout(&ui, &mut font, &frame);
    capture("rooms", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>(
        "$('#social-dialog').open && $('#social-content').textContent.includes('Войти по коду')"
    ));
    let tabs = frame
        .items
        .iter()
        .find(|i| i.node.has("room-tabs"))
        .unwrap()
        .rect;
    let hint = frame
        .items
        .iter()
        .find(|i| i.node.text.contains("Друзья не увидят"))
        .unwrap()
        .rect;
    assert!(tabs.h >= 40. && tabs.bottom() < hint.y);
    visit(&ui, &frame, ".room-tab[data-mode=friends]");
    social_fixture(&mut ui, &events, false);
    assert!(ui.eval::<bool>("$('#social-content').textContent.includes('без кода')"));
    key(&ui, "Escape", "Escape", false);
    social_fixture(&mut ui, &events, false);
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#direct-open");
    social_fixture(&mut ui, &events, false);
    frame = layout(&ui, &mut font, &frame);
    capture("inbox", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>(
        "!$('#direct-pane').hidden && $('#direct-pane').textContent.includes('Пока нет диалогов')"
    ));
    assert!(frame
        .items
        .iter()
        .any(|e| e.visible && e.node.text.contains("Пока нет диалогов")));
    assert!(frame
        .items
        .iter()
        .any(|e| e.visible && e.node.svg.contains("stroke=\"currentColor\"")));
    ui.eval::<()>(r#"window.soundwaveShareTrack({...normalizeTrack({title:'Тест',urn:'soundcloud:tracks:274',artist:'Test',url:'https://soundcloud.com/test/track',duration:154000,access:'playable',playable:true}),public:true});undefined"#);
    social_fixture(&mut ui, &events, false);
    frame = layout(&ui, &mut font, &frame);
    capture("share", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>("$('#dm-share')?.open && !!$('.dm-recipient')"));
    visit(&ui, &frame, ".dm-recipient");
    assert!(ui.eval::<bool>("$('.dm-recipient').getAttribute('aria-pressed')==='true'"));
    key(&ui, "Escape", "Escape", false);
    assert!(ui.eval::<bool>("!$('#dm-share')?.open"));
}

#[test]
fn native_account_reset_rejects_old_tasks() {
    let (mut old, events) = boot();
    old.resize(1150., 740., 1., false);
    social_fixture(&mut old, &events, false);
    assert!(old.eval::<bool>("window.soundwaveAccess.ready"));
    let old_track = old.eval::<u32>("__nextMediaId()");
    old.eval::<()>("window.soundwaveAccess.reset()");
    assert!(old.eval::<bool>("!$('#welcome').hidden && document.body.dataset.login==='required'"));
    assert_eq!(
        events
            .take()
            .into_iter()
            .filter(|task| matches!(task, Host::Reload))
            .count(),
        1
    );
    drop(old);
    let (mut fresh, events) = boot();
    let new_track = fresh.eval::<u32>("__nextMediaId()");
    assert_ne!(old_track, new_track);
    fresh.resize(1150., 740., 1., false);
    let id = events
        .borrow()
        .iter()
        .find_map(|task| match task {
            Host::Request(id, path, _, _, _) if path == "/api/social/me" => Some(*id),
            _ => None,
        })
        .expect("account request at startup");
    let stale = AppEvent::Reply(1, id, 200, b"{}".to_vec());
    assert!(stale.from_previous_ui(2));
    assert!(AppEvent::Host(1, Host::Reload).from_previous_ui(2));
    assert!(!AppEvent::Reply(2, id, 401, b"{}".to_vec()).from_previous_ui(2));
    settle(&mut fresh, &events);
    assert!(!fresh.eval::<bool>("window.soundwaveAccess.ready"));
    assert!(fresh.eval::<bool>("!$('#welcome').hidden && $('#direct-open').hidden"));
    let dump = fresh.snapshot(true).unwrap();
    assert!(!dump.contains("Listener"));
}

#[test]
fn native_artwork_retries_only_the_current_cover() {
    let (ui, _) = populated();
    let mut font = text::Text::new().unwrap();
    ui.eval::<()>(
        r#"showPlayingTrack({...overview.recent[0],artwork:'https://i1.sndcdn.com/artworks-123-large.jpg'})"#,
    );
    let frame = layout(&ui, &mut font, &scene::Scene::default());
    let item = frame.find("playing-artwork").unwrap();
    assert!(item.visible);
    let id = item.node.u;
    let first = "/artwork/i1.sndcdn.com/artworks-123-large.jpg";
    let second = "/artwork/i2.sndcdn.com/artworks-123-large.jpg";
    assert_eq!(item.node.src, first);
    ui.send("imageDone", (id, first, false));
    let frame = layout(&ui, &mut font, &frame);
    assert_eq!(frame.find("playing-artwork").unwrap().node.src, second);
    ui.send("imageDone", (id, second, true));
    assert_eq!(ui.eval::<String>("preferredCoverHost"), "i2.sndcdn.com");
    ui.eval::<()>(
        r#"showPlayingTrack({...overview.recent[1],artwork:'https://i1.sndcdn.com/artworks-456-large.jpg'})"#,
    );
    ui.send("imageDone", (id, second, false));
    let frame = layout(&ui, &mut font, &frame);
    let current = frame.find("playing-artwork").unwrap();
    assert_eq!(
        current.node.src,
        "/artwork/i2.sndcdn.com/artworks-456-large.jpg"
    );
    ui.send("imageDone", (id, current.node.src.clone(), false));
    ui.send(
        "imageDone",
        (id, "/artwork/i1.sndcdn.com/artworks-456-large.jpg", false),
    );
    assert!(ui.eval::<bool>("$('#playing-artwork').hidden"));
    let pixels = images::Pixels::decode(include_bytes!("../assets/player-vinyl.png"), 48).unwrap();
    assert_eq!(pixels.w.max(pixels.h), 48);
    assert_eq!(pixels.data.len(), (pixels.w * pixels.h * 4) as usize);
    assert!(pixels
        .data
        .chunks_exact(4)
        .all(|p| p[0] <= p[3] && p[1] <= p[3] && p[2] <= p[3]));
    assert!(images::Pixels::decode(b"not an image", 48).is_none());
}

// Let Windows translate actual key messages in a hidden, non-focusable
// test window. The host is mocked, so no password is requested or sent.
#[test]
fn native_windows_character_commits() {
    use tao::{
        event::{Event, WindowEvent},
        event_loop::{ControlFlow, EventLoopBuilder},
        platform::{
            run_return::EventLoopExtRunReturn,
            windows::{EventLoopBuilderExtWindows, WindowExtWindows},
        },
        window::WindowBuilder,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_KEYDOWN};
    let (mut ui, events) = boot();
    ui.resize(1150., 740., 1., false);
    {
        settle(&mut ui, &events);
        ui.eval::<()>("$('#welcome-password').focus()");
    }
    // Replace the clipboard reader inside this fixture before testing paste.
    assert!(ui.eval::<bool>(
        r#"(() => {
        globalThis.fixtureEdits=0;
        document.activeElement.addEventListener('input',()=>fixtureEdits++);
        const paste=()=>'ЮюAAbb!77';
        globalThis.__paste=paste;
        return __paste===paste;
    })()"#
    ));
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    let mut painter = paint::Painter::default();
    let mut input = input::Input::default();
    let mut event_loop = EventLoopBuilder::<()>::with_user_event()
        .with_any_thread(true)
        .build();
    let window = WindowBuilder::new()
        .with_visible(false)
        .with_focused(false)
        .with_focusable(false)
        .build(&event_loop)
        .unwrap();
    // Two equal letters, a space, a digit, Backspace, Ctrl+A, Ctrl+V.
    let keys = [
        (0x41, 0x1e, false),
        (0x41, 0x1e, false),
        (0x20, 0x39, false),
        (0x31, 0x02, false),
        (0x08, 0x0e, false),
        (0x41, 0x1e, true),
        (0x56, 0x2f, true),
    ];
    let post = |i: usize| {
        let (vk, scan, ctrl) = keys[i];
        // Use a neutral modifier state for this test thread's private input
        // queue, independent of keys currently held in other applications.
        let mut state = [0u8; 256];
        if ctrl {
            state[0x11] = 0x80;
            state[0xa2] = 0x80;
        }
        // SAFETY: the buffer has all 256 entries and stays alive for the call.
        assert_ne!(
            unsafe {
                windows_sys::Win32::UI::Input::KeyboardAndMouse::SetKeyboardState(state.as_ptr())
            },
            0
        );
        // SAFETY: this test owns the still-live window on this thread.
        assert_ne!(
            unsafe { PostMessageW(window.hwnd() as _, WM_KEYDOWN, vk, 1 | (scan << 16)) },
            0
        );
    };
    let mut lengths = Vec::new();
    let mut pressed = 0;
    let end = Instant::now() + Duration::from_secs(4);
    post(0);
    event_loop.run_return(|event, _, flow| {
        *flow = ControlFlow::WaitUntil(end);
        if Instant::now() >= end || lengths.len() == keys.len() {
            *flow = ControlFlow::Exit;
            return;
        }
        let Event::WindowEvent {
            event, window_id, ..
        } = event
        else {
            return;
        };
        if window_id != window.id() {
            return;
        }
        if matches!(event, WindowEvent::KeyboardInput { .. }) {
            pressed += 1;
        }
        input.event(&event, &ui, &mut frame, &mut font, &window, &mut painter);
        if matches!(&event, WindowEvent::KeyboardInput { event, is_synthetic:false, .. }
            if event.state==tao::event::ElementState::Pressed)
        {
            lengths.push(ui.eval::<u32>("document.activeElement.value.length"));
            if lengths.len() == keys.len() {
                *flow = ControlFlow::Exit;
            } else {
                post(lengths.len());
            }
        }
    });
    assert_eq!(pressed, keys.len());
    assert_eq!(lengths, [1, 2, 3, 4, 3, 3, 9]);
    // IME commits without a corresponding key press must still work. Stray
    // control codes must never become part of a password.
    for event in [
        WindowEvent::ModifiersChanged(tao::keyboard::ModifiersState::empty()),
        WindowEvent::ReceivedImeText("ЖЖ".into()),
        WindowEvent::ReceivedImeText("\r".into()),
        WindowEvent::ReceivedImeText("\t".into()),
        WindowEvent::ReceivedImeText("\u{16}".into()),
    ] {
        input.event(&event, &ui, &mut frame, &mut font, &window, &mut painter);
    }
    assert_eq!(ui.eval::<u32>("fixtureEdits"), 7);
    assert!(ui.eval::<bool>("document.activeElement.value==='ЮюAAbb!77ЖЖ'"));
    let frame = layout(&ui, &mut font, &frame);
    assert_eq!(frame.by_id(frame.active).unwrap().node.text, "•".repeat(11));
}

#[test]
fn native_update_prompt_works_before_login() {
    fn count(events: &RefCell<Vec<Host>>, action: &str) -> usize {
        events
            .borrow()
            .iter()
            .filter(|msg| {
                let Host::Ipc(s) = msg else {
                    return false;
                };
                serde_json::from_str::<serde_json::Value>(s)
                    .is_ok_and(|v| v["update"] == action && v["token"] == "fixture")
            })
            .count()
    }
    let (mut ui, events) = boot();
    ui.resize(1150., 740., 1., false);
    assert_eq!(count(&events, "check"), 1);
    settle(&mut ui, &events);
    let mut font = text::Text::new().unwrap();
    ui.emit(
        "update",
        r#"{"state":"offer","version":"1.0.0","bytes":5242880}"#,
    );
    let frame = layout(&ui, &mut font, &scene::Scene::default());
    assert!(ui.eval::<bool>("$('#update-dialog').open && !$('#update-later').hidden && $('#update-version').textContent==='v1.0.0'"));
    for selector in [".update-logo", ".update-record"] {
        let id = ui.eval::<u32>(&format!("__native.uid($('{selector}'))"));
        let img = frame.by_id(id).unwrap();
        assert!(
            img.visible_part().h >= img.rect.h - 1.,
            "{selector} is clipped"
        );
    }
    capture("update-offer", &frame, &mut font, 1.);
    visit(&ui, &frame, "#update-later");
    assert_eq!(count(&events, "later"), 1);
    assert_eq!(count(&events, "install"), 0);
    assert!(!ui.eval::<bool>("$('#update-dialog').open"));
    ui.eval::<()>("window.soundwaveRequireUpdate('1.0.0')");
    assert!(ui.eval::<bool>("$('#update-dialog').open && $('#update-later').hidden"));
    ui.emit(
        "update",
        r#"{"state":"offer","version":"1.0.0","bytes":5242880}"#,
    );
    let frame = layout(&ui, &mut font, &frame);
    capture("update-required", &frame, &mut font, 1.);
    visit(&ui, &frame, "#update-install");
    assert_eq!(count(&events, "install"), 1);
    assert_eq!(count(&events, "check"), 0);
    ui.emit("update", r#"{"state":"progress","progress":41}"#);
    assert!(
        ui.eval::<bool>("$('#update-install').disabled && $('#update-label').textContent==='41%'")
    );
}

// Exercise the same non-forced snapshots and pointer hit testing as the desktop.
fn hotfix_frame(
    ui: &NativeUi,
    text: &mut text::Text,
    old: &scene::Scene,
    w: f32,
    h: f32,
) -> scene::Scene {
    let raw = ui.snapshot(false).unwrap();
    assert!(
        raw.starts_with('{'),
        "layout required, got {} bytes",
        raw.len()
    );
    let view = scene::View::decode(&raw).unwrap();
    let frame = scene::Scene::create(view, w, h, text, old).unwrap();
    ui.send("geometryUpdate", (frame.geometry(),));
    frame
}

const ENABLE_APPEARANCE: &str = r#"
    { const me={id:'fixture',username:'listener',vape:{mode:'off',lifetime:true}};
      window.soundwaveVape.update(me);
      window.soundwaveNames.update(me); }
"#;
#[test]
fn native_room_participants_actions_and_confirmation() {
    use serde_json::json;
    for host in [true, false] {
        let (mut ui, events) = boot();
        ui.resize(1150., 740., 1., false);
        profile_fixture(&mut ui, &events, false, false);
        let mut font = text::Text::new().unwrap();
        let mut frame = layout(&ui, &mut font, &scene::Scene::default());
        visit(&ui, &frame, "#rooms-open");
        profile_fixture(&mut ui, &events, false, false);
        frame = layout(&ui, &mut font, &frame);
        visit(&ui, &frame, ".room-box .accent");
        ui.pump();
        let req = events
            .take()
            .into_iter()
            .find_map(|task| match task {
                Host::Request(id, path, _, _, _) if path == "/api/social/rooms" => Some(id),
                _ => None,
            })
            .expect("create request");
        let data = json!({"serverTime":100000,"room":{"revision":1,"code":"ABCDEFGH","visibility":"friends",
            "hostId":if host {"fixture-local"}else{"friend"},"members":[
                {"id":"fixture-local","username":"Listener","vape":true},
                {"id":"friend","username":"Luna"},
                {"id":"guest","username":"RadioWaveWithAVeryLongName123456","vape":true}
            ],"updatedAt":99000,"positionMs":0,"track":null,"playing":false}});
        ui.reply(req, 200, data.to_string().into_bytes());
        ui.pump();
        frame = layout(&ui, &mut font, &frame);
        capture(
            if host { "room-host" } else { "room-guest" },
            &frame,
            &mut font,
            1.,
        );
        assert!(ui.eval::<bool>("document.querySelectorAll('.room-member').length===3 && $('.room-members').textContent.includes('Luna')"));
        assert!(ui.eval::<bool>("$('.member-host').textContent.includes('Ведущий')"));
        for selector in [
            ".member-avatar",
            ".room-member .sw-name strong",
            ".room-member:last-child",
            ".room-code",
        ] {
            let id = ui.eval::<u32>(&format!("__native.uid($('{selector}'))"));
            let b = frame.by_id(id).unwrap().visible_part();
            assert!(b.h >= 12. && b.w >= 16., "invisible {selector} {b:?}");
        }
        if host {
            assert_eq!(
                ui.eval::<u32>("document.querySelectorAll('.member-kick').length"),
                2
            );
            visit(&ui, &frame, ".member-kick");
            ui.pump();
            frame = layout(&ui, &mut font, &frame);
            assert!(ui.eval::<bool>(
                "$('#room-confirm').open && $('#room-confirm-text').textContent.includes('Luna')"
            ));
            capture("room-remove", &frame, &mut font, 1.);
            visit(&ui, &frame, "#room-cancel");
            ui.pump();
            assert!(ui.eval::<bool>("!$('#room-confirm').open"));
            assert!(!events
                .borrow()
                .iter()
                .any(|e| matches!(e,Host::Request(_,path,_,_,_) if path.ends_with("/kick"))));
            ui.resize(490., 620., 1., false);
            frame = hotfix_frame(&ui, &mut font, &frame, 490., 620.);
            capture("room-compact", &frame, &mut font, 1.);
            let end = ui.eval::<u32>("__native.uid($('.room-end'))");
            assert!(
                frame.by_id(end).unwrap().visible_part().h >= 28.,
                "end control clipped"
            );
            assert!(ui.eval::<bool>("$('.room-pair').children.length===2"));
            let poll = events
                .take()
                .into_iter()
                .find_map(|task| match task {
                    Host::Request(id, path, _, _, _)
                        if path.starts_with("/api/social/rooms/current?after=") =>
                    {
                        Some(id)
                    }
                    _ => None,
                })
                .expect("active room receives member changes");
            let mut many = data.clone();
            many["room"]["revision"] = json!(2);
            for i in 3..100 {
                many["room"]["members"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"id":format!("u{i}"),"username":format!("Guest{i}")}));
            }
            ui.reply(poll, 200, many.to_string().into_bytes());
            ui.pump();
            frame = hotfix_frame(&ui, &mut font, &frame, 490., 620.);
            assert_eq!(
                ui.eval::<u32>("document.querySelectorAll('.room-member').length"),
                100
            );
            visit(&ui, &frame, ".member-next");
            ui.pump();
            frame = hotfix_frame(&ui, &mut font, &frame, 490., 620.);
            assert!(ui.eval::<bool>("$('.room-members').scrollTop >= 50"));
            capture("room-many", &frame, &mut font, 1.);
            ui.eval::<()>("$('.room-members').scrollTop=6000");
            frame = hotfix_frame(&ui, &mut font, &frame, 490., 620.);
            let last = ui.eval::<u32>("__native.uid($('.room-member:last-child .member-link'))");
            assert!(
                frame.by_id(last).unwrap().visible_part().h >= 20.,
                "last member must be reachable"
            );
            ui.eval::<()>("$('.room-members').scrollTop=0");
            frame = hotfix_frame(&ui, &mut font, &frame, 490., 620.);
            visit(&ui, &frame, ".member-kick");
            ui.pump();
            frame = hotfix_frame(&ui, &mut font, &frame, 490., 620.);
            visit(&ui, &frame, "#room-accept");
            ui.pump();
            assert_eq!(events.borrow().iter().filter(|e|matches!(e,Host::Request(_,path,_,_,_) if path=="/api/social/rooms/kick")).count(),1);
        } else {
            assert!(ui.eval::<bool>("!$('.member-kick') && !$('.room-end') && !$('.room-manage-link') && !$('.room-tab')"));
        }
    }
}

#[test]
fn native_nick_palette_and_live_motion() {
    use windows::Win32::System::Com::*;
    let (mut ui, events) = populated();
    ui.eval::<()>(ENABLE_APPEARANCE);
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    for name in [
        "#discord-settings",
        "[data-panel=appearance]",
        "[data-kind=gradient]",
        "#nick-from",
    ] {
        visit(&ui, &frame, name);
        settle(&mut ui, &events);
        frame = layout(&ui, &mut font, &frame);
    }
    assert!(ui.eval::<bool>("!__native.chooser && !$('#nick-picker').hidden"));
    let plane = frame.find("nick-plane").unwrap().rect;
    assert!(plane.w > 300. && plane.h >= 100., "{plane:?}");
    let hue = frame.find("nick-hue").unwrap().rect;
    assert!(hue.w > 100., "{hue:?}");
    pointer(&ui, &frame, hue.cx(), hue.cy(), 0);
    pointer(&ui, &frame, plane.cx(), plane.cy(), 0);
    assert_eq!(
        ui.eval::<String>("$('#nick-from-hex').textContent"),
        "#408080"
    );
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#nick-hex");
    key(&ui, "a", "KeyA", true);
    type_text(&ui, "#fe426c");
    key(&ui, "Enter", "Enter", false);
    assert!(ui.eval::<bool>("$('#nick-picker').hidden && $('#nick-from-hex').textContent==='#FE426C' && $('#discord-dialog').open"));
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#nick-to");
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#nick-hex");
    key(&ui, "a", "KeyA", true);
    type_text(&ui, "79cbff");
    assert_eq!(
        ui.eval::<String>("$('#nick-to-hex').textContent"),
        "#79CBFF"
    );
    for effect in ["wave", "shine", "pulse", "gradient"] {
        frame = layout(&ui, &mut font, &frame);
        visit(&ui, &frame, &format!("[data-motion={effect}]"));
        settle(&mut ui, &events);
        frame = layout(&ui, &mut font, &frame);
        let preview = frame.find("nick-preview").unwrap();
        assert_eq!(preview.node.ink, effect);
        assert!(preview.visible);
        if effect == "shine" {
            capture("nick-palette", &frame, &mut font, 1.);
        }
        let mut painter = paint::Painter::default();
        painter.sync(&frame);
        assert_eq!(
            painter.deadline(&frame, true).is_some(),
            effect != "gradient",
            "{effect}"
        );
        assert!(painter.deadline(&frame, false).is_none());
        if effect == "gradient" {
            continue;
        }
        // Exercise the same retained-frame path as the desktop window.
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        {
            let (d, bmp) = draw::Canvas::memory(1150, 740, 1.).unwrap();
            let read = || {
                let mut bytes = vec![0u8; 1150 * 740 * 4];
                unsafe {
                    bmp.CopyPixels(std::ptr::null(), 1150 * 4, &mut bytes)
                        .unwrap();
                }
                bytes
            };
            painter.paint(&d, &frame, &mut font, true).unwrap();
            let before = read();
            std::thread::sleep(std::time::Duration::from_millis(90));
            painter.render(&d, &frame, &mut font, true, true).unwrap();
            let after = read();
            let area = preview.rect.inset(-3.);
            let mut changed = 0;
            for (i, (a, b)) in before
                .chunks_exact(4)
                .zip(after.chunks_exact(4))
                .enumerate()
            {
                if a != b {
                    assert!(
                        area.inside((i % 1150) as f32, (i / 1150) as f32),
                        "motion outside preview"
                    );
                    changed += 1;
                }
            }
            assert!(changed > 15, "{effect}: {changed} changed pixels");
        }
        if hr.is_ok() {
            unsafe { CoUninitialize() }
        }
        frame.reduce = true;
        painter.sync(&frame);
        assert!(painter.deadline(&frame, true).is_none());
    }
    ui.resize(480., 640., 1.5, false);
    settle(&mut ui, &events);
    frame = hotfix_frame(&ui, &mut font, &frame, 480., 640.);
    let pid = frame.find("nick-hex").unwrap().node.u;
    frame.reveal(pid);
    frame.position(&mut font);
    assert!(frame.find("nick-hue").unwrap().rect.w >= 72.);
    capture("nick-compact", &frame, &mut font, 1.);
    ui.eval::<()>("window.soundwaveNames.cancel()");
    assert!(ui.eval::<bool>("$('#nick-picker').hidden && !window.soundwaveNames.changed()"));
}

#[test]
fn native_hotfix_appearance() {
    let (mut ui, events) = populated();
    ui.eval::<()>(ENABLE_APPEARANCE);
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    for name in [
        "#discord-settings",
        "[data-panel=appearance]",
        "[data-kind=gradient]",
        "[data-palette=iris]",
        "[data-progress=panel]",
    ] {
        let id = ui.eval::<u32>(&format!("__native.uid($('{name}'))"));
        if frame
            .by_id(id)
            .is_some_and(|it| it.visible_part().h < it.rect.h)
        {
            frame.reveal(id);
            frame.position(&mut font);
            ui.send("geometryUpdate", (frame.geometry(),));
        }
        visit(&ui, &frame, name);
        settle(&mut ui, &events);
        frame = hotfix_frame(&ui, &mut font, &frame, 1150., 740.);
        if name == "[data-panel=appearance]" {
            assert!(ui.eval::<bool>("!$('[data-settings=appearance]').hidden"));
            assert!(frame.find("nick-from").unwrap().visible);
            capture("appearance", &frame, &mut font, 1.);
        } else if name == "[data-palette=iris]" {
            capture("palettes", &frame, &mut font, 1.);
            for mode in ["classic", "iris", "lagoon", "sunset"] {
                let uid = ui.eval::<u32>(&format!(
                    "__native.uid($('#palettes button[data-palette={mode}] i'))"
                ));
                let thumb = frame.by_id(uid).expect("missing palette preview");
                assert!(
                    thumb.rect.w >= 120. && thumb.rect.h >= 52.,
                    "preview {mode}: {:?}",
                    thumb.rect
                );
            }
        }
    }
    assert!(ui.eval::<bool>(
        "document.body.dataset.palette==='iris' && document.body.dataset.progress==='panel'"
    ));
}
#[test]
fn native_hotfix_resize() {
    let (mut ui, events) = populated();
    ui.eval::<()>(ENABLE_APPEARANCE);
    ui.eval::<()>(r#"beginTask();view.name='account';account.section='likes';account.busy=false;account.next=null;
      account.tracks=Array.from({length:300},(_,k)=>({...overview.recent[k%12],urn:'soundcloud:tracks:'+(100+k),url:'https://soundcloud.com/test/'+(100+k),title:'Запись '+(k+1),liked:true}));rememberTrackLikes(account.tracks,true);render(true);document.body.classList.add('meters-active')"#);
    settle(&mut ui, &events);
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    assert!(frame.scroll(0, false, 1550.));
    frame.position(&mut font);
    ui.send("geometryUpdate", (frame.geometry(),));
    settle(&mut ui, &events);
    frame = layout(&ui, &mut font, &frame);
    for (w, h, dpi) in [
        (2000., 1050., 1.),
        (1706.667, 912., 1.5),
        (925., 640., 1.25),
        (1150., 740., 1.),
    ] {
        ui.eval::<()>("$('#seek').value='35.2';__native.pointerChanged()");
        ui.resize(w, h, dpi, false);
        settle(&mut ui, &events);
        frame = hotfix_frame(&ui, &mut font, &frame, w, h);
        let b = frame.find("now-playing").unwrap().rect;
        eprintln!(
            "size {w} {h} dock {:?}, tracks {:?}, scroll {}",
            b,
            frame.find("tracks").unwrap().rect,
            frame.page_y
        );
        assert!(
            b.right() > w - 40. && b.bottom() > h - 40. && b.w > w - 80.,
            "stale dock {b:?}"
        );
        let tracks = frame.find("tracks").unwrap().rect;
        assert!(
            tracks.w >= w - 300.
                && tracks.right() > w - 35.
                && (tracks.cx() - (w + 236.) / 2.).abs() < 38.
        );
        assert!(frame.page_y > 1400.);
        let vol = frame.find("volume").unwrap();
        assert_eq!(frame.hit(vol.rect.cx(), vol.rect.cy()), vol.node.u);
        capture(&format!("resize-{w}"), &frame, &mut font, dpi);
    }
}
#[test]
fn native_hotfix_winter() {
    let (mut ui, events) = populated();
    ui.eval::<()>("$('#discord-settings').click();$('[data-panel=general]').click();$('#holiday-enabled').click();$('#settings-save').click()");
    settle(&mut ui, &events);
    let mut font = text::Text::new().unwrap();
    let frame = layout(&ui, &mut font, &scene::Scene::default());
    assert!(frame.find("holiday-snow").is_some_and(|i| i.visible));
    let dock = frame.find("now-playing").unwrap();
    eprintln!("winter dock {:?} screen {:?}", dock.rect, frame.screen);
    capture("winter", &frame, &mut font, 1.);
    assert!(!dock
        .children
        .iter()
        .any(|&i| frame.items[i].node.t == "before"));
    let b = frame.find("toggle-play").unwrap().rect;
    assert!(frame.hit(b.cx(), b.cy()) != frame.find("holiday-snow").unwrap().node.u);
}

#[test]
fn native_hotfix_avatar_load_and_retry() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    ui.eval::<()>(
        "account.avatar='https://i1.sndcdn.com/avatars-fixture-large.jpg';renderProfile()",
    );
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    for (parent, host, ok) in [
        ("profile-avatar", "i1", false),
        ("profile-avatar", "i2", true),
        ("settings-avatar", "i1", false),
        ("settings-avatar", "i2", true),
    ] {
        let uid = ui.eval::<u32>(&format!("__native.uid($('#{parent} img'))"));
        let photo = frame
            .by_id(uid)
            .expect("native loader needs a visible avatar");
        assert!(photo.visible && frame.paint.contains(frame.ids.get(&uid).unwrap()));
        let b = frame.find(parent).unwrap().rect;
        assert!(
            (photo.rect.w - b.w).abs() < 1. && (photo.rect.cx() - b.cx()).abs() < 1.,
            "{parent} {:?} {b:?}",
            photo.rect
        );
        assert_eq!(
            photo.node.src,
            format!("/artwork/{host}.sndcdn.com/avatars-fixture-large.jpg"),
            "{parent}"
        );
        ui.send("imageDone", (uid, photo.node.src.clone(), ok));
        settle(&mut ui, &events);
        if ok && parent == "profile-avatar" {
            visit(&ui, &frame, "#discord-settings");
            settle(&mut ui, &events);
        }
        frame = layout(&ui, &mut font, &frame);
    }
    ui.eval::<()>("account.avatar='';renderProfile()");
    frame = layout(&ui, &mut font, &frame);
    assert!(!frame.items.iter().any(|i| i.node.has("account-avatar")));
    assert_eq!(frame.find("profile-initial").unwrap().node.text, "L");
}

// Exercise real WM_SIZE dispatch without taking focus or using a live account.
#[test]
fn native_hotfix_windows_restore_and_click() {
    use tao::{
        dpi::PhysicalSize,
        event::Event,
        event_loop::{ControlFlow, EventLoopBuilder},
        platform::{run_return::EventLoopExtRunReturn, windows::EventLoopBuilderExtWindows},
        window::WindowBuilder,
    };
    let (mut ui, events) = populated();
    ui.eval::<()>(ENABLE_APPEARANCE);
    let mut event_loop = EventLoopBuilder::<()>::with_user_event()
        .with_any_thread(true)
        .build();
    let window = WindowBuilder::new()
        .with_visible(false)
        .with_focused(false)
        .with_focusable(false)
        .with_inner_size(PhysicalSize::new(1150, 740))
        .build(&event_loop)
        .unwrap();
    let mut surface = Surface::new(&window, &ui).unwrap();
    let sizes = [
        (1920, 1040),
        (1150, 740),
        (2002, 1046),
        (1024, 696),
        (1600, 900),
        (1150, 740),
    ];
    let mut step = 0;
    let mut delivered = 0;
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut sent = false;
    let wake = event_loop.create_proxy();
    event_loop.run_return(|event, _, flow| {
        *flow = ControlFlow::WaitUntil(deadline);
        if Instant::now() >= deadline || step == sizes.len() {
            *flow = ControlFlow::Exit;
            return;
        }
        match event {
            Event::WindowEvent {
                event, window_id, ..
            } if window_id == window.id() => {
                if matches!(event, WindowEvent::Resized(_)) {
                    delivered += 1;
                }
                surface.event(&event, &window, &ui);
            }
            Event::MainEventsCleared => {
                if sent {
                    if !surface.size_pending {
                        return;
                    }
                    if step % 2 == 1 {
                        surface.visibility(&ui, false, true);
                    }
                    settle(&mut ui, &events);
                    surface.compose(&ui, &window).unwrap();
                    let (w, h) = sizes[step];
                    let percent = [120, 100, 150, 90, 110, 100][step];
                    ui.eval::<()>(&format!(
                        "__native.changeZoom(0); __native.changeZoom({});void 0",
                        percent as i32 - 100
                    ));
                    surface.compose(&ui, &window).unwrap();
                    let scale = chrome::scale(w, h, window.scale_factor() as f32, percent);
                    assert_eq!(surface.size.2, scale);
                    let b = surface.scene.find("now-playing").unwrap().rect;
                    assert!(
                        (b.w * scale - w as f32).abs() < 1.
                            && (b.bottom() * scale - h as f32).abs() < 1.,
                        "{step} {b:?}"
                    );
                    surface.redraw();
                    assert!(surface.canvas.is_some());
                    if step % 2 == 0 {
                        visit(&ui, &surface.scene, "#discord-settings");
                        settle(&mut ui, &events);
                        surface.compose(&ui, &window).unwrap();
                        visit(&ui, &surface.scene, "[data-panel=appearance]");
                    } else {
                        assert!(surface.scene.find("nick-from").is_some_and(|v| v.visible));
                        visit(&ui, &surface.scene, "[data-panel=audio]");
                        settle(&mut ui, &events);
                        surface.compose(&ui, &window).unwrap();
                        assert!(surface
                            .scene
                            .find("settings-volume")
                            .is_some_and(|v| v.visible));
                        key(&ui, "Escape", "Escape", false);
                    }
                    settle(&mut ui, &events);
                    surface.compose(&ui, &window).unwrap();
                    assert_eq!(surface.scene.modal != 0, step % 2 == 0);
                    step += 1;
                }
                if step == sizes.len() {
                    *flow = ControlFlow::Exit;
                    return;
                }
                if step % 2 == 1 {
                    surface.visibility(&ui, true, false);
                }
                let (w, h) = sizes[step];
                window.set_inner_size(PhysicalSize::new(w, h));
                // A hidden HWND generates no redraw to wake a waiting loop.
                wake.send_event(()).unwrap();
                sent = true;
            }
            _ => (),
        }
    });
    assert_eq!(step, sizes.len(), "received {delivered} resize events");
    assert!(delivered >= sizes.len());
    // A malformed transient frame may not strand a dialog or its hit map.
    ui.eval::<()>("void (()=>{const snap=__native.snapshot;__native.snapshot=force=>{__native.snapshot=snap;return '{'}})();$('#discord-settings').click()");
    settle(&mut ui, &events);
    surface.compose(&ui, &window).unwrap();
    assert!(surface.scene.modal != 0);
    visit(&ui, &surface.scene, "[data-panel=appearance]");
    settle(&mut ui, &events);
    surface.compose(&ui, &window).unwrap();
    assert!(surface.scene.find("nick-from").is_some_and(|v| v.visible));
}

#[test]
fn native_profile_message_tabs_and_account_cards() {
    let (mut ui, events) = boot();
    ui.resize(1150., 740., 1., false);
    social_fixture(&mut ui, &events, false);
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    visit(&ui, &frame, "#direct-open");
    social_fixture(&mut ui, &events, false);
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, ".dm-rail .dm-find input");
    frame = layout(&ui, &mut font, &frame);
    capture("profile-dm", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>("document.activeElement===$('.dm-rail .dm-find input')"));
    let tabs = frame
        .items
        .iter()
        .find(|it| it.node.has("dm-tabs"))
        .unwrap();
    let left = &frame.items[tabs.children[0]];
    let right = &frame.items[tabs.children[1]];
    assert!(
        (left.rect.w - right.rect.w).abs() <= 1. && left.rect.w > tabs.rect.w * 0.43,
        "{:?} {:?} {:?}",
        tabs.rect,
        left.rect,
        right.rect
    );
    pointer(&ui, &frame, right.rect.right() - 8., right.rect.cy(), 0);
    social_fixture(&mut ui, &events, false);
    frame = layout(&ui, &mut font, &frame);
    capture("profile-friends", &frame, &mut font, 1.);
    assert!(
        ui.eval::<bool>("$('.dm-tabs button:last-child').getAttribute('aria-pressed')==='true'")
    );
    assert!(ui.eval::<bool>("!$('.dm-verify')&&!$('.dm-fingerprint')"));
    ui.eval::<()>("$('#soundwave-account').click()");
    social_fixture(&mut ui, &events, false);
    for mode in ["free", "lifetime"] {
        if mode == "lifetime" {
            ui.eval::<()>(ENABLE_APPEARANCE);
            ui.eval::<()>("$('.room-manage').click()");
            social_fixture(&mut ui, &events, false);
            ui.eval::<()>("$('.room-manage').click()");
            social_fixture(&mut ui, &events, false);
        }
        frame = layout(&ui, &mut font, &frame);
        capture(&format!("profile-account-{mode}"), &frame, &mut font, 1.);
        let card = frame
            .items
            .iter()
            .find(|i| i.node.has("vape-card"))
            .unwrap();
        let cloud = frame.items.iter().find(|i| i.node.has("room-box")).unwrap();
        assert!(
            card.rect.h > 95. && card.rect.bottom() + 8. <= cloud.rect.y,
            "{:?} {:?}",
            card.rect,
            cloud.rect
        );
        for &idx in &card.children {
            let item = &frame.items[idx];
            assert!(
                item.rect.y >= card.rect.y && item.rect.bottom() <= card.rect.bottom(),
                "{:?} {:?}",
                card.rect,
                item.rect
            );
        }
    }
}

#[test]
fn native_profile_select_value_keeps_middle_option() {
    let (ui, _) = boot();
    for opt in ["custom", "cover", "none", "artist", "profile"] {
        ui.eval::<()>(&format!("$('#rpc-art').value='{opt}';undefined"));
        assert_eq!(ui.eval::<String>("$('#rpc-art').value"), opt);
        assert!(ui.eval::<bool>("$('#rpc-art').querySelectorAll('option[selected]').length===1"));
    }
}

#[test]
fn native_profile_dropdown_settings_mouse_and_keyboard() {
    let (mut ui, events) = boot();
    ui.resize(1150., 740., 1., false);
    social_fixture(&mut ui, &events, false);
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    visit(&ui, &frame, "#discord-settings");
    social_fixture(&mut ui, &events, false);
    ui.eval::<()>("$('[data-panel=integrations]').click();if(!$('#discord-enabled').checked)$('#discord-enabled').click()");
    social_fixture(&mut ui, &events, false);
    frame = layout(&ui, &mut font, &frame);
    capture("profile-discord", &frame, &mut font, 1.);
    visit(&ui, &frame, "#rpc-art");
    frame = layout(&ui, &mut font, &frame);
    capture("profile-dropdown", &frame, &mut font, 1.);
    let list = frame.find("native-listbox").unwrap().rect;
    assert!(list.y > 0. && list.bottom() < 740. && list.w >= 229.);
    assert!(frame.find("native-option-4").unwrap().visible);
    visit(&ui, &frame, "#native-option-3");
    social_fixture(&mut ui, &events, false);
    assert!(ui.eval::<bool>(
        "!$('#native-listbox') && $('#rpc-art').value==='custom' && !$('#rpc-custom-art').hidden"
    ));
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#rpc-art");
    key(&ui, "Home", "Home", false);
    key(&ui, "ArrowDown", "ArrowDown", false);
    key(&ui, "Enter", "Enter", false);
    assert!(ui.eval::<bool>(
        "!$('#native-listbox') && $('#rpc-art').value==='artist' && $('#rpc-custom-art').hidden"
    ));
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#rpc-art");
    key(&ui, "ArrowDown", "ArrowDown", false);
    key(&ui, "Escape", "Escape", false);
    assert!(ui.eval::<bool>(
        "$('#discord-dialog').open && !$('#native-listbox') && $('#rpc-art').value==='artist'"
    ));
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#rpc-layout");
    frame = layout(&ui, &mut font, &frame);
    assert!(ui.eval::<bool>("!!$('#native-listbox')"));
    pointer(&ui, &frame, 4., 20., 0);
    assert!(ui.eval::<bool>("!$('#native-listbox') && $('#discord-dialog').open"));
    frame = layout(&ui, &mut font, &frame);
    let before = ui.eval::<String>("$('#rpc-second').textContent");
    visit(&ui, &frame, "#rpc-layout");
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#native-option-1");
    social_fixture(&mut ui, &events, false);
    assert_eq!(ui.eval::<String>("$('#rpc-layout').value"), "artist");
    assert!(!before.is_empty());
    assert_eq!(ui.eval::<String>("$('#rpc-first').textContent"), before);
    frame = layout(&ui, &mut font, &frame);
    capture("discord-artist-first", &frame, &mut font, 1.);
    visit(&ui, &frame, "#settings-save");
    social_fixture(&mut ui, &events, false);
    assert!(ui.eval::<bool>("!$('#discord-dialog').open && JSON.parse(localStorage.getItem('soundcloud-discord-settings')).view.art==='artist'"));
    ui.eval::<()>("$('#discord-settings').click();$('[data-panel=integrations]').click()");
    social_fixture(&mut ui, &events, false);
    assert_eq!(ui.eval::<String>("$('#rpc-art').value"), "artist");
    assert_eq!(ui.eval::<String>("$('#rpc-layout').value"), "artist");
}

#[test]
fn native_chat_tracks_play_inline_and_draft_grows() {
    let (mut ui, events) = boot();
    ui.resize(1150., 740., 1., false);
    social_fixture(&mut ui, &events, false);
    ui.eval::<()>(r#"
    {
      const oldFetch=playerFetch, oldApi=api;
      const peer={id:'peer1',username:'Mira',protection:'encrypted',canWrite:true};
      const messages=[
        {text:'Очень нравится этот трек',mine:false},
        {text:'♫ забытой кажешься\nmaykendal\nsoundcloud:tracks:101',mine:false},
        {text:'♫ французы\nтёмный принц\nsoundcloud:tracks:102',mine:true},
        {text:'♫ Ночной город и его огни — очень длинное название для проверки\nКосмос\nsoundcloud:tracks:103',mine:true}
      ].map((m,i)=>({...m,id:i+1,protection:'encrypted',at:Date.now()-60000*(4-i)}));
      playerFetch=async (url,opts)=>{
        const data=url==='/api/social/direct/inbox'
            ?{dialogs:[{peer,last:messages[2],unread:0}],more:false,unread:0}
            :url==='/api/social/direct/history'?{messages,peer,more:false,unread:0}:null;
        return data?{ok:true,status:200,json:async()=>data}:oldFetch(url,opts);
      };
      globalThis.mockLookup=0;
      globalThis.mockStream=0;
      globalThis.mockSignal=null;
      globalThis.mockMode='normal';
      api=async (url,opts)=>{
        if(url.startsWith('/api/room-track?')){
          mockLookup++;
          const urn=new URLSearchParams(url.split('?')[1]).get('urn');
          mockSignal=opts.signal;
          if(mockMode==='wait')await new Promise(resolve=>globalThis.resolveSong=resolve);
          const id=urn.split(':')[2];
          return {track:{urn,public:true,access:mockMode==='preview'?'preview':'playable',
              title:'Song '+id,artist:'Mira',url:'https://soundcloud.com/fixture/'+id,duration:180000}};
        }
        if(url.startsWith('/api/stream?')){
          mockStream++;
          return new Promise(()=>{});
        }
        return oldApi(url,opts);
      };
      $('#direct-open').click();
    }"#);
    social_fixture(&mut ui, &events, false);
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    visit(&ui, &frame, ".dm-row");
    social_fixture(&mut ui, &events, false);
    frame = layout(&ui, &mut font, &frame);
    capture("chat-tracks", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>("$('.dm-log').querySelectorAll('.dm-listen').length===3 && mockLookup===0 && mockStream===0"));
    assert!(ui.eval::<bool>(
        "!$('.dm-heading .dm-verify') && !$('.dm-fingerprint') && $('.dm-form').hidden===false"
    ));
    let editor = |f: &scene::Scene| {
        f.items
            .iter()
            .find(|x| x.node.has("dm-editor"))
            .unwrap()
            .rect
            .h
    };
    assert!(editor(&frame) <= 26., "empty editor {}", editor(&frame));
    type_text(&ui, "Добрый вечер");
    frame = layout(&ui, &mut font, &frame);
    assert!(editor(&frame) <= 26.);
    type_text(&ui, "!");
    let patch = ui.snapshot(false).unwrap();
    assert_eq!(
        frame
            .apply_paint(patch.strip_prefix('@').expect("text only edit"), &mut font)
            .unwrap(),
        scene::Impact::Paint
    );
    type_text(&ui, "\nКак дела?\nСлушаешь?");
    let patch = ui.snapshot(false).unwrap();
    assert_eq!(
        frame
            .apply_paint(
                patch.strip_prefix('@').expect("wrapped text edit"),
                &mut font
            )
            .unwrap(),
        scene::Impact::Reflow
    );
    frame = layout(&ui, &mut font, &frame);
    capture("chat-composer", &frame, &mut font, 1.);
    assert!(
        (65.0..=105.0).contains(&editor(&frame)),
        "3-line editor {}",
        editor(&frame)
    );
    key(&ui, "a", "KeyA", true);
    key(&ui, "Backspace", "Backspace", false);
    ui.eval::<()>(r#"
      playback.queue=['a','b','c'].map((title,i)=>({title,urn:'soundcloud:tracks:'+(10+i),artist:'Mira',url:'https://soundcloud.com/fixture/'+title,public:true,playable:true,access:'playable'}));
      playback.index=0;
      playback.shuffle=true;
      globalThis.before=playbackOrder().map(t=>t.title).join();
    "#);
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, ".dm-listen");
    ui.pump();
    frame = layout(&ui, &mut font, &frame);
    capture("chat-playing", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>("mockLookup===1 && mockStream===1 && playback.wantsPlay && playback.queue[playback.index].urn==='soundcloud:tracks:101'"));
    assert!(ui.eval::<bool>(
        "!$('#direct-pane').hidden && !$('dialog[open]') && $('.dm-listen').textContent==='Пауза'"
    ));
    assert!(ui.eval::<bool>(
        "playbackOrder().filter(t=>t.title!=='Song 101').map(t=>t.title).join()===before"
    ));
    visit(&ui, &frame, ".dm-listen");
    ui.pump();
    assert!(ui.eval::<bool>("!playback.wantsPlay && $('.dm-listen').textContent==='Продолжить' && mockLookup===1 && mockStream===1"));
    ui.eval::<()>("$('#toggle-play').click()");
    assert!(ui.eval::<bool>("playback.wantsPlay && $('.dm-listen').textContent==='Пауза'"));
    ui.eval::<()>("mockMode='preview';document.querySelectorAll('.dm-listen')[1].click()");
    assert!(ui.eval::<bool>("mockStream===1 && !document.querySelectorAll('.dm-song-error')[1].hidden && playback.index===1"));
    ui.eval::<()>("mockMode='wait';document.querySelectorAll('.dm-listen')[2].click()");
    assert!(ui.eval::<bool>("document.querySelectorAll('.dm-listen')[2].textContent==='Отменить'"));
    ui.eval::<()>("$('.dm-exit').click();resolveSong()");
    assert!(ui.eval::<bool>(
        "mockSignal.aborted && mockStream===1 && playback.index===1 && $('#direct-pane').hidden"
    ));
}

#[test]
#[ignore = "local timing probe, synthetic UI, no network"]
fn native_frame_benchmark() {
    fn percentiles(label: &str, samples: &mut [(u128, bool)]) {
        samples.sort_by_key(|r| r.0);
        let n = samples.len();
        let sum: u128 = samples.iter().map(|r| r.0).sum();
        eprintln!(
            "FPS {label}: n={n}, full={}, mean={}us, median={}us, p95={}us, max={}us",
            samples.iter().filter(|r| r.1).count(),
            sum / n as u128,
            samples[n / 2].0,
            samples[n * 95 / 100].0,
            samples[n - 1].0
        );
    }
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    settle(&mut ui, &events);
    ui.eval::<()>(r#"beginTask();view.name='account';account.section='likes';account.busy=false;account.next=null;
      account.tracks=Array.from({length:1000},(_,k)=>({...overview.recent[k%12],urn:'soundcloud:tracks:'+(100+k),url:'https://soundcloud.com/test/'+(100+k),title:'Запись '+(k+1),liked:true}));rememberTrackLikes(account.tracks,true);render(true)"#);
    settle(&mut ui, &events);
    frame = layout(&ui, &mut font, &frame);
    let mut totals = Vec::new();
    let mut pos = Vec::new();
    let mut geom = Vec::new();
    let mut snap = Vec::new();
    let mut build = Vec::new();
    for tick in 0..96 {
        let start = Instant::now();
        assert!(frame.scroll(0, false, 37.));
        frame.position(&mut font);
        let t1 = Instant::now();
        ui.send("pageMoved", (frame.page_y, frame.page_positions()));
        let t2 = Instant::now();
        let raw = ui.snapshot(false).unwrap();
        let t3 = Instant::now();
        let full = !raw.is_empty() && !raw.starts_with('@');
        if full {
            frame = scene::Scene::create(
                scene::View::decode(&raw).unwrap(),
                1150.,
                740.,
                &mut font,
                &frame,
            )
            .unwrap();
            ui.send("geometryUpdate", (frame.geometry(),));
        } else if let Some(patch) = raw.strip_prefix('@') {
            if frame.apply_paint(patch, &mut font).unwrap() == scene::Impact::Geometry {
                ui.send("geometryUpdate", (frame.added_geometry(), true));
            }
        }
        let t4 = Instant::now();
        totals.push(((t4 - start).as_micros(), full));
        pos.push(((t1 - start).as_micros(), full));
        geom.push(((t2 - t1).as_micros(), full));
        if full {
            eprintln!("Complete scene at scroll step {tick}, y={}", frame.page_y);
            snap.push(((t3 - t2).as_micros(), true));
            build.push(((t4 - t3).as_micros(), true));
        }
    }
    assert!(frame
        .items
        .iter()
        .any(|e| e.node.text == "Запись 75" && e.visible));
    assert!(
        snap.is_empty(),
        "a hidden shelf invalidated the track list during scrolling"
    );
    for (name, series) in [
        ("scroll", &mut totals),
        ("position", &mut pos),
        ("notify", &mut geom),
        ("snapshot", &mut snap),
        ("layout", &mut build),
    ] {
        if !series.is_empty() {
            percentiles(name, series);
        }
    }
}

#[test]
fn native_scrolled_rows_keep_right_track_and_geometry() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut scene = layout(&ui, &mut font, &scene::Scene::default());
    settle(&mut ui, &events);
    ui.eval::<()>(r#"beginTask();view.name='account';account.section='likes';account.busy=false;account.next=null;
        account.tracks=Array.from({length:1000},(_,k)=>({...overview.recent[k%12],urn:'soundcloud:tracks:'+(100+k),url:'https://soundcloud.com/test/'+(100+k),title:'Запись '+(k+1),liked:true}));
        rememberTrackLikes(account.tracks,true);render(true)"#);
    settle(&mut ui, &events);
    scene = layout(&ui, &mut font, &scene);
    let extent = scene.page_height;
    // Hidden overview shelves have no arrow state to update. A full
    // reflow here delays the first wheel tick on a large library.
    assert!(!ui.snapshot(false).unwrap().starts_with('{'));
    let mut updates = 0;
    for offset in [
        0., 100., 460., 595., 643., 1490., 2335., 2110., 1200., 9000., 1e6, 0., -610., -5300.,
        -51., -1e6, 1330., 1440.,
    ] {
        scene.scroll(0, false, offset);
        scene.position(&mut font);
        ui.send("pageMoved", (scene.page_y, scene.page_positions()));
        let raw = ui.snapshot(false).unwrap();
        if let Some(patch) = raw.strip_prefix('@') {
            if scene.apply_paint(patch, &mut font).unwrap() == scene::Impact::Geometry {
                ui.send("geometryUpdate", (scene.added_geometry(), true));
                updates += 1;
            }
        } else if !raw.is_empty() {
            scene = layout(&ui, &mut font, &scene);
        }
        assert!((scene.page_height - extent).abs() < 0.5);
        assert!(scene.items.len() < 640);
        assert!(ui.eval::<bool>("__native.nodes.size<640 && __native.geometry.size<640 && __native.visibleNodes.length<640"));
        // Hit targets, coordinates returned to the context menu and the
        // actual row model must agree even after scrolling backwards.
        let id = scene.hit(481., 350.);
        let item = scene.by_id(id).expect("play target");
        assert!(
            item.node.has("track-play"),
            "unexpected target: {} at {}",
            item.node.c,
            scene.page_y
        );
        let row = ui.eval::<String>(&format!("rowTracks.get(__native.nodes.get({id})).title"));
        let displayed = scene
            .items
            .iter()
            .find(|it| {
                it.node.text.starts_with("Запись ") && (it.rect.cy() - item.rect.cy()).abs() < 23.
            })
            .unwrap();
        assert_eq!(row, displayed.node.text);
        let top = ui.eval::<f32>(&format!(
            "__native.nodes.get({id}).getBoundingClientRect().top"
        ));
        assert!(
            (item.rect.y - top).abs() < 0.5,
            "y {} vs {}",
            item.rect.y,
            top
        );
        for (&uid, &idx) in &scene.ids {
            assert_eq!(scene.items[idx].node.u, uid);
        }
        for (i, item) in scene.items.iter().enumerate() {
            for &child in &item.children {
                assert_eq!(scene.items[child].parent, Some(i));
            }
        }
    }
    assert!(
        updates >= 10,
        "expected incremental window updates, got {updates}"
    );
    let target = scene.hit(481., 350.);
    let title = ui.eval::<String>(&format!(
        "rowTracks.get(__native.nodes.get({target})).title"
    ));
    capture("library-window", &scene, &mut font, 1.);
    let rebuilt = layout(&ui, &mut font, &scene);
    assert_eq!(rebuilt.hit(481., 350.), target);
    assert!(
        (rebuilt.by_id(target).unwrap().rect.y - scene.by_id(target).unwrap().rect.y).abs() < 0.5
    );
    pointer(&ui, &scene, 481., 350., 0);
    assert_eq!(
        ui.eval::<String>("playback.queue[playback.index].title"),
        title
    );
    assert!(ui.eval::<bool>("playback.queue.length===1000"));
}

// The old Windows backend could re-enter its own non-recursive keyboard
// state lock while PeekMessageW dispatched a synchronous focus notification.
// Exercise both paths on the test process's own hidden, non-focusable HWND.
#[test]
#[ignore = "isolated Windows message-pump stress test"]
fn native_focus_stress() {
    use tao::{
        event::Event,
        event_loop::{ControlFlow, EventLoopBuilder},
        platform::{
            run_return::EventLoopExtRunReturn,
            windows::{EventLoopBuilderExtWindows, WindowExtWindows},
        },
        window::WindowBuilder,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        PostMessageW, SendMessageTimeoutW, SMTO_ABORTIFHUNG, WM_KEYDOWN, WM_KEYUP, WM_KILLFOCUS,
        WM_SETFOCUS,
    };
    let mut event_loop = EventLoopBuilder::<()>::with_user_event()
        .with_any_thread(true)
        .build();
    let window = WindowBuilder::new()
        .with_visible(false)
        .with_focused(false)
        .with_focusable(false)
        .build(&event_loop)
        .unwrap();
    let handle = window.hwnd() as usize;
    let proxy = event_loop.create_proxy();
    const N: usize = 1600;
    let helper = std::thread::spawn(move || {
        let mut count = 0;
        for i in 0..N {
            // SAFETY: only this test's living hidden HWND receives these messages.
            // No foreground window, keyboard hook or global input is involved.
            unsafe {
                if PostMessageW(handle as _, WM_KEYDOWN, 0x41, 0x1e0001) == 0 {
                    break;
                }
                if PostMessageW(handle as _, WM_KEYUP, 0x41, 0xc01e0001u32 as isize) == 0 {
                    break;
                }
                let msg = if i % 2 == 0 {
                    WM_KILLFOCUS
                } else {
                    WM_SETFOCUS
                };
                if SendMessageTimeoutW(
                    handle as _,
                    msg,
                    0,
                    0,
                    SMTO_ABORTIFHUNG,
                    1500,
                    std::ptr::null_mut(),
                ) == 0
                {
                    break;
                }
            }
            count += 1;
        }
        let _ = proxy.send_event(());
        count
    });
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut complete = false;
    let mut down = 0usize;
    let mut up = 0usize;
    event_loop.run_return(|event, _, flow| {
        *flow = ControlFlow::WaitUntil(deadline);
        match event {
            Event::UserEvent(()) => complete = true,
            Event::WindowEvent {
                event:
                    WindowEvent::KeyboardInput {
                        event,
                        is_synthetic: false,
                        ..
                    },
                window_id,
                ..
            } if window_id == window.id() => {
                if event.state == tao::event::ElementState::Pressed {
                    down += 1
                } else {
                    up += 1
                }
            }
            _ => (),
        }
        if Instant::now() >= deadline || complete && up >= N {
            *flow = ControlFlow::Exit;
        }
    });
    let sent = helper.join().unwrap();
    eprintln!("Windows focus changes {sent}, down {down}, up {up}");
    assert_eq!(sent, N);
    assert!(complete);
    assert_eq!(up, N);
    assert_eq!(down, N);
}

// Timing only. A hidden app-owned window, fixed fixture data, no network
// requests, no changes to the system timer resolution.
#[test]
#[ignore = "local Direct2D scheduling measurement"]
fn native_animation_windows_probe() {
    measure_native_animation(false);
}

#[test]
#[ignore = "local Direct2D scheduling measurement for the mood selector"]
fn native_animation_windows_probe_studio() {
    measure_native_animation(true);
}

fn measure_native_animation(studio: bool) {
    use tao::{
        dpi::PhysicalSize,
        event::Event,
        event_loop::{ControlFlow, EventLoopBuilder},
        platform::{run_return::EventLoopExtRunReturn, windows::EventLoopBuilderExtWindows},
        window::WindowBuilder,
    };
    let (mut ui, events) = populated();
    let mut event_loop = EventLoopBuilder::<()>::with_user_event()
        .with_any_thread(true)
        .build();
    let window = WindowBuilder::new()
        .with_visible(false)
        .with_focused(false)
        .with_focusable(false)
        .with_inner_size(PhysicalSize::new(1150, 740))
        .build(&event_loop)
        .unwrap();
    if studio {
        ui.eval::<()>(r#"retryPreparationAfter=Date.now()+60000;$('.sidebar [data-view=wave]').click();$('#wave-moods [data-mood=calm]').click();void 0"#);
        assert!(ui.eval::<bool>(
            "view.name==='wave' && !$('#wave-studio').hidden && $('#wave-feature').hidden"
        ));
    }
    let mut surface = Surface::new(&window, &ui).unwrap();
    settle(&mut ui, &events);
    surface.compose(&ui, &window).unwrap();
    surface.redraw();
    let mut stamps = vec![];
    let mut costs = vec![];
    let mut wakes = 0;
    let start = Instant::now();
    let mut last = start;
    let end = start + Duration::from_secs(5);
    let mut due = surface.deadline().expect("animation must run");
    let proxy = event_loop.create_proxy();
    let mut frames = FrameClock::new(move || proxy.send_event(()).is_ok());
    event_loop.create_proxy().send_event(()).unwrap();
    event_loop.run_return(|event, _, flow| {
        let now = Instant::now();
        if let Event::UserEvent(()) = event {
            frames.delivered();
        }
        if now >= end || stamps.len() >= 160 {
            *flow = ControlFlow::Exit;
            return;
        }
        if let Event::MainEventsCleared = event {
            wakes += 1;
            if now >= due {
                stamps.push((now - last).as_micros());
                last = now;
                ui.pump();
                surface.compose(&ui, &window).unwrap();
                surface.motion_only = !surface.dirty;
                surface.dirty = false;
                surface.redraw();
                costs.push(now.elapsed().as_micros());
                due = surface.deadline().expect("animation stopped");
            }
        }
        *flow = ControlFlow::WaitUntil(frames.schedule(Some(due)).unwrap_or(end).min(end));
    });
    let count = stamps.len();
    assert!(count > 20);
    stamps.sort_unstable();
    costs.sort_unstable();
    eprintln!("Windows timing: studio={studio} n={count} wakes={wakes} interval median={}us p95={}us p99={}us max={}us render median={}us p95={}us, avg={:.1}Hz",
        stamps[count/2],stamps[count*95/100],stamps[count*99/100],stamps[count-1],costs[count/2],costs[count*95/100],
        count as f64/start.elapsed().as_secs_f64());
    surface.visibility(&ui, true, false);
    assert!(
        surface.deadline().is_none(),
        "tray should not schedule animation"
    );
}

#[test]
fn native_subscriptions_artists_and_new_releases() {
    let (mut ui, events) = populated();
    ui.eval::<()>(r#"beginTask();view.name='account';account.section='following';account.followingMode='artists';account.busy=false;account.next=null;
      account.followings=Array.from({length:11},(_,i)=>({urn:'soundcloud:users:'+(i+1),name:['Маяк','Лунный свет','Артист с длинным именем','Север','fable','Сентябрь'][i%6],avatar:i%3===0?'https://i1.sndcdn.com/avatars-fixture-large.jpg':null,followers:[1,27,141,223,1500,81300][i%6]}));render();"#);
    let mut font = text::Text::new().unwrap();
    let mut frame = scene::Scene::default();
    for (w, h, dpi) in [
        (780., 620., 1.),
        (1172., 745., 1.25),
        (1920., 1080., 1.),
        (1150., 740., 1.),
    ] {
        ui.resize(w, h, dpi, false);
        settle(&mut ui, &events);
        frame = hotfix_frame(&ui, &mut font, &frame, w, h);
        capture(&format!("subscribed-{w}"), &frame, &mut font, dpi);
        let card = frame
            .items
            .iter()
            .find(|it| it.node.has("artist-card"))
            .unwrap();
        let link = &frame.items[card.children[0]];
        let host = &frame.items[link.children[0]];
        let photo = host.rect;
        let image = &frame.items[host.children[0]];
        assert_eq!(image.node.t, "img");
        assert!(
            (image.rect.w - photo.w).abs() < 1.
                && (image.rect.h - photo.h).abs() < 1.
                && (image.rect.cx() - photo.cx()).abs() < 1.
        );
        let name = frame.items[link.children[1]].rect;
        let count = frame.items[card.children[1]].rect;
        assert!(
            photo.w > 100.
                && (photo.w - photo.h).abs() < 1.
                && photo.bottom() <= name.y
                && name.bottom() <= count.y,
            "avatar={photo:?} name={name:?} count={count:?}"
        );
        assert!((photo.cx() - name.cx()).abs() < 1. && (name.cx() - count.cx()).abs() < 1.);
    }
    ui.eval::<()>(r#"globalThis.mockReleases=overview.recent.slice(0,6).map((t,i)=>({...t,date:'2026-12-0'+(i+1)}));
      libraryPage=async()=>({tracks:mockReleases});api=async()=>({tracks:[]});"#);
    visit(&ui, &frame, "[data-following-kind=tracks]");
    settle(&mut ui, &events);
    frame = layout(&ui, &mut font, &frame);
    capture("subscribed-releases", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>("account.followingMode==='tracks' && account.tracks.length===6 && account.tracks[0].date==='2026-12-06'"));
    assert!(frame
        .items
        .iter()
        .any(|it| it.node.has("release-date") && it.visible));
}

#[test]
fn native_wave_studio_uses_profile_settings_and_one_transport() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    ui.eval::<()>(r#"setWaveProfile('c'.repeat(64));retryPreparationAfter=Date.now()+60000;globalThis.keepQueue=playback.queue;void 0"#);
    visit(&ui, &frame, ".sidebar [data-view=wave]");
    settle(&mut ui, &events);
    frame = layout(&ui, &mut font, &frame);
    capture("studio-home", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>("view.name==='wave' && $('#wave-feature').hidden && !$('#wave-studio').hidden && $('#wave-genre').value==='all'"));
    visit(&ui, &frame, "#wave-moods [data-mood=calm]");
    frame = layout(&ui, &mut font, &frame);
    assert!(
        ui.eval::<bool>("waveSettings.mood==='calm' && $('#wave-studio').dataset.mood==='calm'")
    );
    visit(&ui, &frame, "#wave-genre");
    frame = layout(&ui, &mut font, &frame);
    capture("studio-genres", &frame, &mut font, 1.);
    visit(&ui, &frame, "#native-option-5");
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#wave-discoveries");
    frame = layout(&ui, &mut font, &frame);
    capture("studio-calm", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>(r#"waveSettings.genre==='indie' && waveSettings.discoveries && playback.queue===keepQueue && playback.index===1 && JSON.parse(localStorage.getItem('soundwave.wave.v1.'+'c'.repeat(64))).mood==='calm'"#));
    ui.eval::<()>(r#"wave=newWave();wave.queue=playback.queue;wave.busy=false;playback.wantsPlay=true;
      globalThis.studioPlay=0;$('#toggle-play').onclick=()=>{studioPlay++;playback.wantsPlay=!playback.wantsPlay;updatePlayButton()};
      updateQueueButtons();render(true)"#);
    settle(&mut ui, &events);
    frame = layout(&ui, &mut font, &frame);
    capture("studio-playing", &frame, &mut font, 1.);
    ui.eval::<()>("playback.queue[1].artwork='https://i1.sndcdn.com/artworks-fixture-large.jpg';updatePlayButton();");
    frame = layout(&ui, &mut font, &frame);
    let jacket = frame.find("wave-jacket").unwrap();
    let image = &frame.items[jacket.children[0]];
    let media = frame.find("wave-media").unwrap();
    assert!(image.node.src.ends_with("artworks-fixture-t500x500.jpg"));
    assert!(
        image.visible
            && image.rect.w > 160.
            && (image.rect.w - image.rect.h).abs() < 1.
            && (image.rect.cx() - media.rect.cx()).abs() < 1.
            && (image.rect.cy() - media.rect.cy()).abs() < 1.,
        "image={:?} media={:?}",
        image.rect,
        media.rect
    );
    // Stand-in from the app resources to verify the cover clip without a network request.
    ui.eval::<()>("$('#wave-jacket img').src='/soundwave-icon.svg';$('#wave-jacket').style.background='#191523';void 0");
    frame = layout(&ui, &mut font, &frame);
    capture("studio-cover", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>("$('#wave-song').textContent==='Лунный свет' && $('#wave-listen').dataset.action==='pause' && !$('#wave-next').disabled"));
    visit(&ui, &frame, "#wave-listen");
    assert!(ui.eval::<bool>(
        "studioPlay===1 && !playback.wantsPlay && $('#wave-listen').dataset.action==='play'"
    ));
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#wave-moods [data-mood=energy]");
    frame = layout(&ui, &mut font, &frame);
    capture("studio-energy", &frame, &mut font, 1.);
    assert!(ui.eval::<bool>(
        "waveSettings.mood==='energy' && wave.settings.mood==='calm' && playback.queue===keepQueue"
    ));
    visit(&ui, &frame, "#wave-reset");
    assert!(ui.eval::<bool>(
        "waveSettings.genre==='all' && waveSettings.mood==='mine' && !waveSettings.discoveries"
    ));
    ui.eval::<()>("stopWave();retryPreparationAfter=Date.now()+60000;render()");
    for (w, h, dpi) in [
        (760., 610., 1.),
        (950., 660., 1.25),
        (1536., 864., 1.25),
        (2000., 1050., 1.),
    ] {
        ui.resize(w, h, dpi, false);
        settle(&mut ui, &events);
        frame = hotfix_frame(&ui, &mut font, &frame, w, h);
        capture(&format!("studio-{w}"), &frame, &mut font, dpi);
        let field = frame.find("wave-genre").unwrap().rect;
        let listen = frame.find("wave-listen").unwrap().rect;
        let dock = frame.find("now-playing").unwrap().rect;
        assert!(
            field.right() < listen.x && listen.bottom() < dock.y,
            "width={w} field={field:?} play={listen:?} dock={dock:?}"
        );
    }
}

#[test]
fn native_wave_on_compact_window() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &scene::Scene::default());
    ui.eval::<()>(r#"retryPreparationAfter=Date.now()+60000;void 0"#);
    visit(&ui, &frame, ".sidebar [data-view=wave]");
    ui.eval::<()>(
        r#"updateWaveSettings({mood:'blue', genre:'electronic',discoveries:true});void 0"#,
    );
    for (w, h, dpi) in [
        (480., 700., 1.),
        (540., 540., 1.25),
        (610., 620., 1.),
        (790., 700., 1.),
        (920., 770., 1.),
    ] {
        ui.resize(w, h, dpi, false);
        settle(&mut ui, &events);
        frame = hotfix_frame(&ui, &mut font, &frame, w, h);
        capture(&format!("studio-compact-{w}"), &frame, &mut font, dpi);
        let c = frame.find("wave-studio").unwrap().rect;
        let play = frame.find("wave-listen").unwrap().rect;
        let field = frame.find("wave-genre").unwrap().rect;
        assert!(
            play.right() <= c.right() + 1.
                && field.right() <= c.right() + 1.
                && !field.intersect(play).visible(),
            "width={w} field={field:?} play={play:?} outer={c:?}"
        );
    }
}

#[test]
fn native_controls_zoom_survives_restart_and_rejects_unsafe_values() {
    use std::{fs, time::SystemTime};
    let nonce = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("sw-zoom-{}-{nonce}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let file = dir.join("prefs.json");
    {
        let (mut ui, _) = boot_with_preferences(file.clone());
        assert_eq!(ui.zoom.get(), 100);
        ui.eval::<()>("localStorage.setItem('keep', 'untouched')");
        key(&ui, "+", "Equal", true);
        key(&ui, "+", "Equal", true);
        ui.flush();
    }
    for expected in [120, 100] {
        let (mut ui, _) = boot_with_preferences(file.clone());
        assert_eq!(ui.zoom.get(), expected);
        assert_eq!(
            ui.eval::<String>("localStorage.getItem('keep')"),
            "untouched"
        );
        key(&ui, "0", "Digit0", true);
        ui.flush();
    }
    for invalid in ["0", "101", "9999", "NaN"] {
        fs::write(&file, format!(r#"{{"soundwave.zoom.v1":"{invalid}"}}"#)).unwrap();
        let (ui, _) = boot_with_preferences(file.clone());
        assert_eq!(ui.zoom.get(), 100);
    }
    fs::remove_file(&file).unwrap();
    fs::remove_file(file.with_extension("json.bak")).unwrap();
    fs::remove_dir(&dir).unwrap();
}

#[test]
fn native_controls_zoom_caption_and_shortcuts() {
    let (mut ui, events) = populated();
    ui.eval::<()>(ENABLE_APPEARANCE);
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &Default::default());
    assert_eq!(chrome::surface_colour(&frame), 0x090909);
    for selector in ["#discord-settings", "[data-panel=general]"] {
        visit(&ui, &frame, selector);
        settle(&mut ui, &events);
        frame = layout(&ui, &mut font, &frame);
    }
    visit(&ui, &frame, "#scale-up");
    assert_eq!(ui.zoom.get(), 110);
    assert_eq!(
        ui.eval::<String>("localStorage.getItem('soundwave.zoom.v1')"),
        "110"
    );
    for (width, height, zoom) in [
        (1150., 740., 110),
        (1920., 1080., 150),
        (960., 660., 150),
        (480., 360., 150),
        (1150., 740., 80),
    ] {
        for _ in 0..8 {
            if ui.zoom.get() < zoom {
                key(&ui, "+", "Equal", true)
            } else if ui.zoom.get() > zoom {
                key(&ui, "-", "Minus", true)
            } else {
                break;
            }
        }
        assert_eq!(ui.zoom.get(), zoom);
        let scale = chrome::scale(width as u32, height as u32, 1., zoom);
        ui.send("zoomApplied", ((scale * 100.).round() as u16,));
        ui.resize(width / scale, height / scale, scale, false);
        settle(&mut ui, &events);
        frame = hotfix_frame(&ui, &mut font, &frame, width / scale, height / scale);
        capture(&format!("zoom-{width}-{zoom}"), &frame, &mut font, scale);
        let reset = frame.find("scale-reset").unwrap();
        assert_eq!(
            reset.node.u,
            frame.hit(reset.rect.cx(), reset.rect.cy()),
            "{width}, {zoom}, {:?}",
            reset.rect
        );
        assert!(reset.visible);
    }
    visit(&ui, &frame, "#scale-reset");
    assert_eq!(ui.zoom.get(), 100);
    key(&ui, "-", "Minus", true);
    assert_eq!(ui.zoom.get(), 90);
    key(&ui, "0", "Digit0", true);
    assert_eq!(ui.zoom.get(), 100);
    ui.resize(1150., 740., 1., false);
    ui.eval::<()>("$('[data-panel=appearance]').click();$('[data-palette=iris]').click()");
    let frame = layout(&ui, &mut font, &frame);
    assert_eq!(chrome::surface_colour(&frame), 0x150b0e);
}

#[test]
fn native_controls_backdrop_cancels_only_the_top_dialog() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &Default::default());
    visit(&ui, &frame, "#discord-settings");
    settle(&mut ui, &events);
    frame = layout(&ui, &mut font, &frame);
    let settings = frame.modal;
    assert_ne!(settings, 0);
    ui.eval::<()>("$('#social-dialog').showModal();");
    frame = layout(&ui, &mut font, &frame);
    assert_ne!(frame.modal, settings);
    let area = frame.by_id(frame.modal).unwrap().rect;
    pointer(&ui, &frame, area.x + 14., area.y + 16., 0);
    pointer(&ui, &frame, 4., 30., 2);
    assert!(ui.eval::<bool>("$('#social-dialog').open"));
    ui.eval::<()>("$('#social-dialog').oncancel=e=>e.preventDefault()");
    pointer(&ui, &frame, 7., 30., 0);
    assert!(ui.eval::<bool>("$('#social-dialog').open"));
    ui.eval::<()>("$('#social-dialog').oncancel=null");
    pointer(&ui, &frame, 7., 30., 0);
    frame = layout(&ui, &mut font, &frame);
    assert_eq!(frame.modal, settings);
    pointer(&ui, &frame, 1148., 738., 0);
    assert!(ui.eval::<bool>("!$('#discord-dialog').open && !$('#social-dialog').open"));
}

#[test]
fn native_controls_navigation_ink_and_order() {
    use super::css::Get;
    let (ui, _) = populated();
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &Default::default());
    assert!(ui.eval::<bool>("$('#wave-open').nextElementSibling===$('#rooms-open') && $('#rooms-open').nextElementSibling.dataset.view==='collections'"));
    let normal = frame
        .find("home-brand")
        .unwrap()
        .node
        .s
        .prop("background")
        .to_owned();
    for id in ["home-brand", "wave-open", "rooms-open"] {
        let b = frame.find(id).unwrap().rect;
        let target = frame.hit(b.cx(), b.cy());
        ui.send(
            "input",
            (serde_json::json!({"kind":"move","id":target,"x":b.cx(),"y":b.cy()}).to_string(),),
        );
        frame = layout(&ui, &mut font, &frame);
        let bg = frame.find(id).unwrap().node.s.prop("background");
        if id == "home-brand" {
            assert_eq!(normal, bg);
        } else {
            assert!(bg.contains("gradient"), "{id}: {bg}");
        }
        capture(&format!("hover-{id}"), &frame, &mut font, 1.);
    }
}

#[test]
fn native_import_file_paste_choose_and_create_once() {
    let (mut ui, events) = populated();
    ui.eval::<()>(
        "waveScope='fixture';$('#discord-settings').click();$('[data-panel=import]').click()",
    );
    settle(&mut ui, &events);
    let mut font = text::Text::new().unwrap();
    let mut frame = layout(&ui, &mut font, &Default::default());
    capture("import-start", &frame, &mut font, 1.);
    visit(&ui, &frame, "#import-browse");
    let id = events
        .take()
        .into_iter()
        .find_map(|e| {
            if let Host::Choose(id, _) = e {
                Some(id)
            } else {
                None
            }
        })
        .unwrap();
    // The native picker moves focus away and triggers a full snapshot.
    ui.send("input", (r#"{"kind":"cancel"}"#,));
    frame = layout(&ui, &mut font, &frame);
    assert!(frame.by_id(id).is_none());
    ui.choice(
        id,
        shell::Choice::File(
            "Лето.txt".to_owned(),
            "Тёмный принц — Цветы".as_bytes().to_vec(),
        ),
    );
    assert_eq!(
        ui.eval::<String>("$('#import-file-info').textContent"),
        "Лето.txt"
    );
    ui.pump();
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#import-parse");
    settle(&mut ui, &events);
    assert!(
        ui.eval::<bool>("!$('#import-review').hidden && $('#import-list').children.length===1"),
        "{}",
        ui.eval::<String>("$('#import-alert').textContent")
    );
    ui.eval::<()>("$('#import-back').click();$('#import-text').focus()");
    type_text(&ui, "Маяк — Утро");
    assert!(ui.eval::<bool>(
        "!$('#import-file').files.length && $('#import-text').value.includes('Маяк')"
    ));
    ui.eval::<()>("$('#import-parse').click()");
    settle(&mut ui, &events);
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#import-find");
    ui.pump();
    let id = events
        .take()
        .into_iter()
        .find_map(|e| match e {
            Host::Request(id, p, m, _, _) if p.starts_with("/api/catalog?") => {
                assert_eq!(m, "GET");
                Some(id)
            }
            _ => None,
        })
        .unwrap_or_else(|| {
            panic!(
                "missing search: {}",
                ui.eval::<String>("$('#import-alert').textContent")
            )
        });
    let candidates:Vec<_>=(1..=4).map(|i|serde_json::json!({"artist":"Маяк","title":format!("Утро (версия {i})"), "access":"playable", "playable":true,"sharing":"public","url":format!("https://soundcloud.com/fixture/track-{i}"),"urn":format!("soundcloud:tracks:{i}")})).collect();
    ui.reply(
        id,
        200,
        serde_json::to_vec(&serde_json::json!({"tracks":candidates})).unwrap(),
    );
    settle(&mut ui, &events);
    frame = layout(&ui, &mut font, &frame);
    capture("import-review", &frame, &mut font, 1.);
    assert!(
        ui.eval::<bool>("$('#import-list select')?.options.length===5"),
        "{}",
        ui.eval::<String>("$('#import-alert').textContent")
    );
    for index in [1, 3, 0, 2] {
        visit(&ui, &frame, "#import-list select");
        frame = layout(&ui, &mut font, &frame);
        if index == 3 {
            capture("import-options", &frame, &mut font, 1.);
        }
        visit(&ui, &frame, &format!("#native-option-{index}"));
        frame = layout(&ui, &mut font, &frame);
        assert_eq!(
            ui.eval::<i32>("$('#import-list select').selectedIndex"),
            index
        );
        assert_eq!(ui.eval::<bool>("$('#import-save').disabled"), index == 0);
    }
    let selected = ui.eval::<String>("$('#import-list select').value");
    assert!(selected.starts_with("soundcloud:tracks:"));
    visit(&ui, &frame, "#import-save");
    ui.pump();
    let mut writes = 0;
    for event in events.take() {
        if let Host::Request(id, path, method, _, body) = event {
            if path == "/api/playlist-tracks" {
                assert_eq!(method, "POST");
                assert_eq!(
                    serde_json::from_str::<serde_json::Value>(&body).unwrap()["tracks"],
                    serde_json::json!([selected])
                );
                ui.reply(id, 200, br#"{"added":true}"#.to_vec());
                writes += 1;
            }
        }
    }
    assert_eq!(writes, 1);
    settle(&mut ui, &events);
    assert_eq!(
        ui.eval::<String>("$('#import-result').textContent"),
        "Плейлист создан"
    );
}

#[test]
fn native_playlist_delete_confirms_own_list_only_and_never_replays() {
    let (mut ui, events) = populated();
    let mut font = text::Text::new().unwrap();
    ui.eval::<()>("waveScope='a'.repeat(64); overview.playlists[1].section='liked-playlists'; renderPlaylistShelf();");
    let mut frame = layout(&ui, &mut font, &Default::default());
    let cards = frame
        .items
        .iter()
        .filter(|i| i.node.has("shelf-card") && i.visible)
        .map(|item| item.rect)
        .collect::<Vec<_>>();
    pointer(&ui, &frame, cards[1].cx(), cards[1].cy(), 2);
    assert!(!ui.eval::<bool>("$('#playlist-delete-dialog').open"));
    pointer(&ui, &frame, cards[0].cx(), cards[0].cy(), 2);
    frame = layout(&ui, &mut font, &frame);
    assert!(ui.eval::<bool>("$('#playlist-delete-dialog').open && $('#playlist-delete-name').textContent===overview.playlists[0].title"));
    capture("playlist-delete", &frame, &mut font, 1.);
    pointer(&ui, &frame, 6., 6., 0);
    assert!(!ui.eval::<bool>("$('#playlist-delete-dialog').open"));
    assert!(!events
        .borrow()
        .iter()
        .any(|e| matches!(e,Host::Request(_,p,_,_,_) if p=="/api/playlists/delete")));
    ui.eval::<()>("beginTask();view.name='account';account.section='liked-playlists';account.selected=overview.playlists[1];render()");
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("$('#playlist-delete').hidden"));
    ui.eval::<()>("account.section='playlists';account.selected=overview.playlists[0];render()");
    frame = layout(&ui, &mut font, &frame);
    capture("playlist-owned", &frame, &mut font, 1.);
    settle(&mut ui, &events);
    visit(&ui, &frame, "#playlist-delete");
    frame = layout(&ui, &mut font, &frame);
    visit(&ui, &frame, "#playlist-delete-confirm");
    ui.eval::<()>("$('#playlist-delete-confirm').click()");
    pointer(&ui, &frame, 6., 6., 0);
    ui.pump();
    assert!(ui.eval::<bool>(
        "$('#playlist-delete-dialog').open && $('#playlist-delete-confirm').disabled"
    ));
    let mut writes = 0;
    for event in events.take() {
        if let Host::Request(id, path, method, _, body) = event {
            if path == "/api/playlists/delete" {
                assert_eq!(method, "POST");
                let request: serde_json::Value = serde_json::from_str(&body).unwrap();
                assert_eq!(request["playlist"], "soundcloud:playlists:1");
                assert_eq!(request["scope"], "a".repeat(64));
                writes += 1;
                ui.reply(id, 200, br#"{"deleted":true}"#.to_vec());
            }
        }
    }
    assert_eq!(
        writes,
        1,
        "{}",
        ui.eval::<String>(
            "JSON.stringify([$('#playlist-delete-error').textContent,apiQueue.length,apiRunning])"
        )
    );
    settle(&mut ui, &events);
    assert!(ui.eval::<bool>("!$('#playlist-delete-dialog').open && !account.selected && !overview.playlists.some(i=>i.urn==='soundcloud:playlists:1') && playback.queue.length>0"));
}

#[test]
fn native_shelves_keep_titles_below_square_covers_in_all_views() {
    let (mut ui, events) = populated();
    ui.eval::<()>(r#"
    beginTask();
    for(const node of document.querySelectorAll('main > *'))node.hidden=true;
    document.body.dataset.palette='iris';
    const examples = Array.from({length:12},(_,i)=>({
        title:['Свет','Длинное название трека с участием группы','Новые дни','Пока весь город спит'][i%4],
        artwork:i%2===0?'https://i1.sndcdn.com/artworks-fixture-large.jpg':'',
        artist:'Тестовый исполнитель',count:114,date:'2026-10-25T00:00:00Z',
        urn:'soundcloud:playlists:'+(i+1)
    }));
    function showFixture(ids){
      $('#detail-page').hidden=!ids.includes('albums');
      $('#home-more').hidden=ids.includes('albums');
      for(const row of document.querySelectorAll('.music-section'))row.hidden=true;
      for(const id of ids){
        const root=$('#'+id);root.hidden=false;
        root.removeAttribute('aria-busy');
        root.querySelector('.music-status').textContent='';
        root.querySelector('.section-context').textContent=id==='recommendations'?'Маяк, Волна':id==='charts'?'SoundCloud · Все жанры':'';
        const label={albums:'album',releases:'release',recommendations:'recommendation','suggested-playlists':'playlist'}[id];
        const list=$('#'+id+'-list');
        list.replaceChildren(...(label?examples.map((item,i)=>{
          const artist=id==='recommendations'&&i%3===1;
          const song=!artist&&['release','recommendation'].includes(label);
          const data=artist?{urn:'soundcloud:users:'+i, name:'Новый артист',avatar:item.artwork,followers:1523}:
            song?{...overview.recent[i],...item,urn:overview.recent[i].urn}:item;
          return discovery.card(data,[],label);
        }):[]));
      }
    }
    void 0"#);
    let mut font = text::Text::new().unwrap();
    let mut frame = scene::Scene::default();
    for (name, ids) in [
        ("shelves", "['releases','recommendations','charts']"),
        ("suggested", "['suggested-playlists']"),
        ("albums", "['albums']"),
    ] {
        ui.eval::<()>(&format!("showFixture({ids});"));
        for (w, h, dpi) in [(780., 620., 1.25), (1280., 720., 1.), (1920., 1080., 1.)] {
            ui.resize(w, h, dpi, false);
            settle(&mut ui, &events);
            frame = hotfix_frame(&ui, &mut font, &frame, w, h);
            capture(&format!("{name}-{w}"), &frame, &mut font, dpi);
            let mut covered = 0;
            for card in frame
                .items
                .iter()
                .filter(|item| item.node.has("music-card"))
            {
                let link = &frame.items[card.children[0]];
                let photo = frame.items[link.children[0]].rect;
                let title = frame.items[link.children[1]].rect;
                assert!(
                    (photo.w - photo.h).abs() <= 1. && photo.w >= 120.,
                    "{name} {w} {photo:?}"
                );
                assert!(
                    title.y >= photo.bottom() && title.right() <= photo.right() + 1.,
                    "{name} {w} {title:?} {photo:?}"
                );
                if let Some(&next) = card.children.get(1) {
                    assert!(frame.items[next].rect.y + 1. >= title.bottom());
                }
                covered += 1;
            }
            assert!(covered >= 12, "{name} {w}: {covered}");
        }
    }
}

#[test]
fn native_playlist_title_keeps_author_inset_with_or_without_heart() {
    let (mut ui, events) = populated();
    ui.eval::<()>(r#"
    beginTask();
    view.name='account';account.section=playlistGridSection;
    account.selected=null;account.connected=true;account.busy=false;account.next=null;
    account.playlists=overview.playlists.map((p,i)=>({
       ...p, section:['playlists','liked-playlists','liked-system-playlists','liked-playlists'][i%4],
       title:['Мои треки','Сны','Большая подборка на вечер в дороге и путешествиях','Летняя волна'][i%4],
       artist:'Автор '+(i+1),artistInfo:i%4>=2?{urn:'soundcloud:users:123',name:'Автор'}:null
    }));
    render(true)"#);
    let mut font = text::Text::new().unwrap();
    let mut frame = scene::Scene::default();
    for (w, h, dpi) in [(1150., 740., 1.), (780., 570., 1.5), (1920., 1080., 1.)] {
        ui.resize(w, h, dpi, false);
        settle(&mut ui, &events);
        frame = hotfix_frame(&ui, &mut font, &frame, w, h);
        capture(&format!("playlist-inset-{w}"), &frame, &mut font, dpi);
        let grid = frame.find("account-playlists").unwrap();
        assert_eq!(grid.children.len(), 8);
        for (i, &id) in grid.children.iter().enumerate() {
            let row = &frame.items[id];
            let card = &frame.items[row.children[0]];
            let title_box = &frame.items[card.children[1]];
            let saved = i % 4 != 0;
            assert_eq!(title_box.node.has("shelf-saved-title"), saved);
            let title = if saved {
                &frame.items[title_box.children[0]]
            } else {
                title_box
            };
            let author = if i % 4 >= 2 {
                &frame.items[row.children[1]]
            } else {
                &frame.items[card.children[2]]
            };
            let x = card.rect.x + 11.;
            assert!(
                (title.content().x - x).abs() < 0.5 && (author.content().x - x).abs() < 0.5,
                "{w}/{i}: wanted {x}, title {:?}, author {:?}",
                title.content(),
                author.content()
            );
            assert!(title.rect.bottom() <= author.rect.y + 0.5);
            if saved {
                let heart = &frame.items[title_box.children[1]];
                assert!(
                    (heart.rect.right() - (card.rect.right() - 11.)).abs() < 0.5,
                    "{w}/{i}: {:?}",
                    heart.rect
                );
                assert!((heart.rect.cy() - title.rect.cy()).abs() < 0.5);
                assert!(title.content().right() + 5.5 <= heart.rect.x);
                assert!(heart.rect.w >= 12. && heart.rect.h >= 12.);
            }
        }
    }
}
