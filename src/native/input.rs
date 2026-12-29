use super::{paint::Painter, scene::Scene, text::Text, NativeUi};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tao::{
    dpi::PhysicalPosition,
    event::{ElementState, MouseButton, MouseScrollDelta, WindowEvent},
    keyboard::{Key, ModifiersState},
    window::{CursorIcon, Window},
};

// Interpolate detented wheel input only. Touchpads, drags and reduced-motion
// users receive their exact deltas. There is no idle timer.
#[derive(Clone, Copy)]
struct Wheel {
    owner: u32,
    horizontal: bool,
    modal: u32,
    start: Instant,
    due: Instant,
    from: f32,
    to: f32,
}
impl Wheel {
    fn offset(&self, now: Instant) -> (f32, bool) {
        let t = ((now.saturating_duration_since(self.start).as_secs_f32() + 0.006) / 0.116)
            .clamp(0., 1.);
        if t >= 1. {
            return (self.to, true);
        }
        (
            self.from + (self.to - self.from) * (1. - (1. - t).powi(3)),
            false,
        )
    }
}

#[derive(Default)]
pub struct Input {
    wheel: Option<Wheel>,
    x: f32,
    y: f32,
    mods: ModifiersState,
    last: Option<(u32, Instant, f32, f32)>,
    buttons: u8,
    hover: u32,
    drag: Option<f32>,
    pixel_scale: f32,
    last_event: Option<Instant>,
}
impl Input {
    pub fn set_scale(&mut self, scale: f32) {
        if self.pixel_scale == scale {
            return;
        }
        if self.pixel_scale > 0. {
            self.x *= self.pixel_scale / scale;
            self.y *= self.pixel_scale / scale;
        }
        self.pixel_scale = scale;
        self.last = None;
        self.drag = None;
        self.stop_scroll();
    }
    pub fn stop_scroll(&mut self) {
        self.wheel = None;
    }
    pub fn deadline(&self) -> Option<Instant> {
        self.wheel.map(|w| w.due)
    }
    fn animate(
        &mut self,
        owner: u32,
        horizontal: bool,
        modal: u32,
        from: f32,
        limit: f32,
        by: f32,
        now: Instant,
    ) {
        let prior = self.wheel.filter(|w| {
            w.owner == owner
                && w.horizontal == horizontal
                && w.modal == modal
                && (w.to - from) * by > 0.
        });
        let to = (prior.map_or(from, |w| w.to) + by).clamp(0., limit);
        self.wheel = Some(Wheel {
            owner,
            horizontal,
            modal,
            start: now,
            due: prior.map_or(now, |w| w.due),
            from,
            to,
        });
    }
    pub fn advance(
        &mut self,
        ui: &NativeUi,
        s: &mut Scene,
        t: &mut Text,
        window: &Window,
        p: &mut Painter,
    ) -> bool {
        let now = Instant::now();
        let Some(mut roll) = self.wheel else {
            return false;
        };
        if roll.due > now + Duration::from_millis(1) {
            return false;
        }
        self.wheel = None;
        let (offset, done) = roll.offset(now);
        if s.reduce || s.modal != roll.modal || !s.set_offset(roll.owner, roll.horizontal, offset) {
            return false;
        }
        if !done {
            roll.due = now + Duration::from_millis(16);
            self.wheel = Some(roll)
        }
        self.moved(roll.owner, ui, s, t, window, p);
        true
    }
    fn moved(
        &mut self,
        owner: u32,
        ui: &NativeUi,
        s: &mut Scene,
        t: &mut Text,
        window: &Window,
        p: &mut Painter,
    ) {
        s.position(t);
        if owner == 0 {
            ui.send("pageMoved", (s.page_y, s.page_positions()));
        } else {
            ui.send("geometryUpdate", (s.geometry(),));
        }
        p.scroll_time = Some(Instant::now());
        self.update_pointer(ui, s, window, p, false);
    }
    fn pointer(&self, ui: &NativeUi, scene: &Scene, mut message: Value) -> bool {
        let id = scene.hit(self.x, self.y);
        message["id"] = id.into();
        message["x"] = self.x.into();
        message["y"] = self.y.into();
        message["buttons"] = self.buttons.into();
        message["ctrl"] = self.mods.control_key().into();
        message["shift"] = self.mods.shift_key().into();
        message["alt"] = self.mods.alt_key().into();
        if let Some(it) = scene.by_id(id).filter(|i| i.node.editable()) {
            message["at"] = it.char_at(self.x, self.y).into();
        }
        ui.call::<_, Option<bool>>("input", (message.to_string(),))
            .ok()
            .flatten()
            .unwrap_or(false)
    }
    fn update_pointer(
        &mut self,
        ui: &NativeUi,
        s: &Scene,
        window: &Window,
        p: &mut Painter,
        force: bool,
    ) {
        let id = s.hit(self.x, self.y);
        if force || id != self.hover || self.buttons != 0 {
            self.hover = id;
            let item = s.by_id(id);
            let cursor = match item {
                Some(a) if a.node.editable() => CursorIcon::Text,
                Some(a) if a.pointer && !a.node.disabled => CursorIcon::Hand,
                _ => CursorIcon::Default,
            };
            window.set_cursor_icon(cursor);
            p.tip = None;
            if self.buttons == 0 {
                let mut current = item;
                while let Some(it) = current {
                    if !it.node.tip.is_empty() {
                        p.tip = Some((
                            it.node.tip.clone(),
                            self.x,
                            self.y,
                            Instant::now() + Duration::from_millis(720),
                        ));
                        break;
                    }
                    current = it.parent.map(|i| &s.items[i])
                }
            }
            self.pointer(ui, s, json!({"kind":"move"}));
        }
    }
    pub fn position_ime(&self, window: &Window, s: &Scene) {
        if let Some(item) = s
            .by_id(s.active)
            .filter(|it| it.node.editable() && it.visible)
        {
            let (x, y) = item
                .node
                .sel
                .and_then(|[_, at]| item.run.as_ref().map(|r| r.caret(at)))
                .unwrap_or_default();
            window.set_ime_position(PhysicalPosition::new(
                (item.origin.0 + x) * self.pixel_scale,
                (item.origin.1 + y + item.font.line_height()) * self.pixel_scale,
            ))
        }
    }
    pub fn event(
        &mut self,
        event: &WindowEvent,
        ui: &NativeUi,
        s: &mut Scene,
        t: &mut Text,
        window: &Window,
        p: &mut Painter,
    ) -> bool {
        let scale = self.pixel_scale;
        if matches!(
            event,
            WindowEvent::MouseInput { .. }
                | WindowEvent::KeyboardInput { .. }
                | WindowEvent::Focused(false)
                | WindowEvent::Resized(_)
                | WindowEvent::ScaleFactorChanged { .. }
        ) {
            self.stop_scroll();
        }
        match event {
            WindowEvent::ModifiersChanged(m) => self.mods = *m,
            WindowEvent::CursorMoved { position, .. } => {
                self.x = position.x as f32 / scale;
                self.y = position.y as f32 / scale;
                if let Some(delta) = self.drag {
                    let h = (s.screen.h - s.dock).max(1.);
                    let size = (h * s.screen.h / s.page_height.max(1.)).max(28.);
                    s.page_y = (self.y - delta) / (h - size).max(1.) * (s.page_height - s.screen.h);
                    p.scroll_time = Some(Instant::now());
                    s.position(t);
                    ui.send("pageMoved", (s.page_y, s.page_positions()));
                    return true;
                }
                if self.buttons != 0
                    && self
                        .last_event
                        .is_some_and(|when| when.elapsed() < Duration::from_millis(5))
                {
                    return false;
                }
                self.last_event = Some(Instant::now());
                self.update_pointer(ui, s, window, p, false)
            }
            WindowEvent::CursorLeft { .. } => {
                self.hover = 0;
                p.tip = None;
                self.pointer(ui, s, json!({"kind":"leave"}));
            }
            WindowEvent::Focused(false) => {
                self.mods = ModifiersState::empty();
                self.buttons = 0;
                self.drag = None;
                self.hover = 0;
                p.tip = None;
                self.pointer(ui, s, json!({"kind":"cancel"}));
            }
            WindowEvent::MouseWheel { delta, .. } => {
                p.tip = None;
                let (x, y) = match delta {
                    MouseScrollDelta::LineDelta(x, y) => (-x * 37., -y * 37.),
                    MouseScrollDelta::PixelDelta(pos) => {
                        (-pos.x as f32 / scale, -pos.y as f32 / scale)
                    }
                    _ => return false,
                };
                let horizontal = self.mods.shift_key() || x.abs() > y.abs();
                let delta = if x.abs() > y.abs() { x } else { y };
                let id = s.hit(self.x, self.y);
                let allowed = self.pointer(ui, s, json!({"kind":"wheel","delta":delta}));
                if !allowed {
                    self.stop_scroll();
                    return false;
                }
                if let Some((owner, current, limit)) = s.scroll_target(id, horizontal, delta) {
                    if !s.reduce
                        && self.buttons == 0
                        && matches!(
                            event,
                            WindowEvent::MouseWheel {
                                delta: MouseScrollDelta::LineDelta(..),
                                ..
                            }
                        )
                    {
                        self.animate(
                            owner,
                            horizontal,
                            s.modal,
                            current,
                            limit,
                            delta,
                            Instant::now(),
                        );
                    } else {
                        self.stop_scroll();
                        s.set_offset(owner, horizontal, current + delta);
                        self.moved(owner, ui, s, t, window, p);
                        return true;
                    }
                } else {
                    self.stop_scroll();
                }
            }
            WindowEvent::MouseInput { state, button, .. } => {
                let down = *state == ElementState::Pressed;
                let (b, mask) = match button {
                    MouseButton::Left => (0, 1),
                    MouseButton::Right => (2, 2),
                    _ => return false,
                };
                if down {
                    self.buttons |= mask
                } else {
                    self.buttons &= !mask
                }
                p.show_caret();
                p.tip = None;
                if b == 0 && self.drag.take().is_some() {
                    return false;
                }
                if b == 0
                    && down
                    && s.modal == 0
                    && self.x >= s.screen.w - 8.
                    && self.y < s.screen.h - s.dock
                    && s.page_height > s.screen.h + 1.
                {
                    let h = (s.screen.h - s.dock).max(1.);
                    let size = (h * s.screen.h / s.page_height).max(28.);
                    let top = (h - size) * s.page_y / (s.page_height - s.screen.h);
                    if self.y >= top && self.y < top + size {
                        self.drag = Some(self.y - top)
                    } else {
                        s.page_y += if self.y < top { -h * 0.83 } else { h * 0.83 };
                        s.position(t);
                        ui.send("geometryUpdate", (s.geometry(),))
                    }
                    p.scroll_time = Some(Instant::now());
                    return true;
                }
                let id = s.hit(self.x, self.y);
                let twice = down
                    && b == 0
                    && self.last.is_some_and(|(key, then, x, y)| {
                        id == key
                            && then.elapsed().as_millis() < 465
                            && (x - self.x).abs() < 5.
                            && (y - self.y).abs() < 5.
                    });
                if down && b == 0 {
                    self.last = Some((id, Instant::now(), self.x, self.y))
                }
                self.pointer(
                    ui,
                    s,
                    json!({"kind":if down{"down"}else{"up"},"button":b,"double":twice}),
                );
            }
            WindowEvent::ReceivedImeText(text) => {
                // Tao 0.38 reserves this event for IME composition commits.
                // Ordinary Windows key presses provide their own text below.
                if text.is_empty()
                    || text.chars().any(char::is_control)
                    || self.mods.super_key()
                    || self.mods.control_key() != self.mods.alt_key()
                {
                    return false;
                }
                p.show_caret();
                p.tip = None;
                ui.send("input", (json!({"kind":"text","text":text}).to_string(),))
            }
            WindowEvent::KeyboardInput {
                event,
                is_synthetic: false,
                ..
            } if event.state == ElementState::Pressed => {
                let ctrl = self.mods.control_key();
                let alt = self.mods.alt_key();
                if !ctrl && !alt && !self.mods.super_key() && !self.mods.shift_key() {
                    let toggle = matches!(event.logical_key, Key::F11);
                    let leave = matches!(event.logical_key, Key::Escape)
                        && s.modal == 0
                        && s.find("track-menu").is_none()
                        && s.find("native-listbox").is_none()
                        && window.fullscreen().is_some();
                    if toggle || leave {
                        if !event.repeat {
                            let enter = toggle && window.fullscreen().is_none();
                            window.set_fullscreen(enter.then(|| {
                                tao::window::Fullscreen::Borderless(window.current_monitor())
                            }));
                        }
                        return true;
                    }
                }
                // Let the live editor decide where to commit the character, even
                // when focus moved since the last painted frame. Never turn a
                // shortcut or a dead key into text. AltGr is reported as Ctrl+Alt.
                let text = event.text.filter(|value| {
                    !self.mods.super_key()
                        && ctrl == alt
                        && !value.is_empty()
                        && !value.chars().any(char::is_control)
                        && !matches!(event.logical_key, Key::Dead(_))
                });
                p.show_caret();
                p.tip = None;
                let code = format!("{:?}", event.physical_key);
                let key = if ctrl && code.starts_with("Key") {
                    code[3..].to_ascii_lowercase()
                } else {
                    match &event.logical_key {
                        Key::Character(key) => key.to_string(),
                        Key::Space => " ".into(),
                        Key::Dead(_) | Key::Unidentified(_) => String::new(),
                        other => format!("{other:?}"),
                    }
                };
                let data = json!({"kind":"key","key":key,"text":text,"code":code,"ctrl":ctrl,"shift":self.mods.shift_key(),"alt":alt,"repeat":event.repeat});
                ui.send("input", (data.to_string(),))
            }
            _ => (),
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wheel_bursts_conserve_distance_and_reverse_without_lag() {
        let now = Instant::now();
        let mut mouse = Input::default();
        assert_eq!(mouse.deadline(), None);
        mouse.animate(0, false, 0, 0., 500., 111., now);
        let first = mouse.wheel.unwrap();
        let mut pos = 0.;
        let mut samples = 0;
        for dt in (0..=128).step_by(16) {
            let (y, done) = first.offset(now + Duration::from_millis(dt));
            assert!(y >= pos && y <= 111.);
            if y > pos {
                samples += 1
            }
            pos = y;
            if done {
                break;
            }
        }
        assert!(samples >= 6);
        assert_eq!(pos, 111.);
        mouse.animate(0, false, 0, 30., 500., 111., now);
        assert_eq!(mouse.wheel.unwrap().to, 222.);
        mouse.animate(0, false, 0, 60., 500., -37., now);
        assert_eq!(mouse.wheel.unwrap().to, 23.);
        mouse.animate(0, false, 0, 53., 500., -37., now);
        assert_eq!(mouse.wheel.unwrap().to, 0.);
        mouse.animate(123, false, 1, 71., 600., -37., now);
        assert_eq!(mouse.wheel.unwrap().to, 34.);
        mouse.stop_scroll();
        assert_eq!(mouse.deadline(), None);
    }
}
