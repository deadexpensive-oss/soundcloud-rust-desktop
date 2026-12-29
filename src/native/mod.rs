//! Windows renderer for the standalone native edition.
mod chrome;
mod preferences;
mod runtime;
mod shell;
pub(crate) use runtime::{Host, NativeUi};
pub(crate) use shell::choose;

#[cfg(test)]
mod tests;

mod css;
mod draw;
mod images;
mod scene;
mod text;
mod wave;
pub(crate) use images::Loaded;
mod pacing;
mod paint;
pub(crate) use pacing::FrameClock;

mod input;
use crate::{catalog::Catalog, desktop::AppEvent};
use std::{
    io,
    time::{Duration, Instant},
};
use tao::{
    event::WindowEvent, event_loop::EventLoopProxy, platform::windows::WindowExtWindows,
    window::Window,
};

pub struct Surface {
    scene: scene::Scene,
    cache: text::Text,
    canvas: Option<draw::Canvas>,
    painter: paint::Painter,
    input: input::Input,
    size: (u32, u32, f32),
    zoom: u16,
    caption: chrome::Caption,
    size_pending: bool,
    full_layout: bool,
    dirty: bool,
    motion_only: bool,
    active: bool,
    hidden: bool,
    rescan: bool,
    next: Option<Instant>,
}

fn motion_reduced() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION,
    };
    let mut enabled = 1_i32;
    unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            (&mut enabled as *mut i32).cast(),
            0,
        );
    }
    enabled == 0
}

impl Surface {
    pub fn new(window: &Window, ui: &NativeUi) -> io::Result<Self> {
        let mut this = Self {
            scene: Default::default(),
            cache: text::Text::new().map_err(io::Error::other)?,
            canvas: None,
            painter: Default::default(),
            input: Default::default(),
            size: (0, 0, 1.),
            zoom: 100,
            caption: Default::default(),
            size_pending: false,
            full_layout: true,
            dirty: true,
            motion_only: false,
            active: true,
            hidden: false,
            rescan: false,
            next: None,
        };
        this.size_changed(window, ui)?;
        this.rebuild(ui, window)?;
        Ok(this)
    }
    fn size_changed(&mut self, window: &Window, ui: &NativeUi) -> io::Result<()> {
        let size = window.inner_size();
        let dpi = window.scale_factor() as f32;
        let (w, h) = (size.width, size.height);
        if w == 0 || h == 0 {
            return Ok(());
        }
        self.zoom = ui.zoom.get();
        let scale = chrome::scale(w, h, dpi, self.zoom);
        ui.send("zoomApplied", ((scale / dpi * 100.).round() as u16,));
        if self.canvas.is_some() && self.size == (w, h, scale) {
            return Ok(());
        }
        self.full_layout = true;
        self.motion_only = false;
        self.painter.tip = None;
        if let Some(d) = &mut self.canvas {
            if d.resize(w, h, scale).is_err() {
                self.canvas = None;
                self.painter.reset()
            }
        }
        if self.canvas.is_none() {
            self.canvas =
                Some(draw::Canvas::window(window.hwnd(), w, h, scale).map_err(io::Error::other)?);
        }
        self.size = (w, h, scale);
        self.input.set_scale(scale);
        ui.resize(w as f32 / scale, h as f32 / scale, scale, motion_reduced());
        self.dirty = true;
        self.rescan = true;
        Ok(())
    }
    pub fn visibility(&mut self, ui: &NativeUi, background: bool, focused: bool) {
        let active = focused && !background;
        if self.hidden != background || self.active != active {
            if !background {
                self.size_pending = true;
                self.full_layout |= self.hidden;
            }
            self.hidden = background;
            self.active = active;
            if background {
                self.input.stop_scroll();
                self.cache.trim();
                self.painter.trim();
                self.next = None;
            } else {
                self.rescan = true
            }
            ui.visibility(!background, active);
            self.dirty = true;
        }
    }
    pub fn image(&mut self, image: Loaded) {
        if let Some(canvas) = &self.canvas {
            self.painter.images.accept(canvas, image);
            self.dirty = true;
            self.rescan = true;
        }
    }
    pub fn event(&mut self, event: &WindowEvent, window: &Window, ui: &NativeUi) {
        if matches!(
            event,
            WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }
        ) {
            // WM_SIZE and WM_DPICHANGED may arrive in a burst or before the
            // final client rectangle is applied. Read it once at composition.
            self.size_pending = true;
        }
        if self.input.event(
            event,
            ui,
            &mut self.scene,
            &mut self.cache,
            window,
            &mut self.painter,
        ) {
            self.dirty = true;
            self.rescan = true;
            self.painter.sync(&self.scene);
        }
    }
    fn rebuild(&mut self, ui: &NativeUi, window: &Window) -> io::Result<()> {
        let force = self.full_layout || self.scene.items.is_empty();
        self.apply_snapshot(ui, window, force).or_else(|_| {
            // A failed snapshot may already have consumed dirty flags and
            // replaced the UI hit map. Recover once, without a polling loop.
            self.apply_snapshot(ui, window, true)
        })
    }
    fn apply_snapshot(&mut self, ui: &NativeUi, window: &Window, force: bool) -> io::Result<()> {
        let raw = ui.snapshot(force)?;
        if raw.is_empty() {
            return Ok(());
        }
        if let Some(delta) = raw.strip_prefix('@') {
            match self.scene.apply_paint(delta, &mut self.cache)? {
                scene::Impact::Paint => {}
                scene::Impact::Geometry => {
                    ui.send("geometryUpdate", (self.scene.added_geometry(), true));
                    self.rescan = true;
                }
                scene::Impact::Reflow if !force => return self.apply_snapshot(ui, window, true),
                scene::Impact::Reflow => return Err(io::Error::other("Expected complete scene")),
            }
            self.caption.sync(window, &self.scene);
            self.input.position_ime(window, &self.scene);
            self.painter.sync(&self.scene);
            self.dirty = true;
            return Ok(());
        }
        let model = scene::View::decode(&raw)?;
        let (w, h, scale) = self.size;
        self.scene = scene::Scene::create(
            model,
            w as f32 / scale,
            h as f32 / scale,
            &mut self.cache,
            &self.scene,
        )?;
        self.full_layout = false;
        ui.send("geometryUpdate", (self.scene.geometry(),));
        self.caption.sync(window, &self.scene);
        self.input.position_ime(window, &self.scene);
        self.painter.sync(&self.scene);
        self.dirty = true;
        self.rescan = true;
        Ok(())
    }
    fn compose(&mut self, ui: &NativeUi, window: &Window) -> io::Result<()> {
        // Consume the resize wake-up before trying to recreate Direct2D.
        // A temporarily unavailable device must respect the retry deadline.
        if std::mem::take(&mut self.size_pending)
            || self.canvas.is_none()
            || self.zoom != ui.zoom.get()
        {
            self.size_changed(window, ui)?;
        }
        self.rebuild(ui, window)
    }
    pub fn update(
        &mut self,
        ui: &NativeUi,
        window: &Window,
        catalog: &Catalog,
        proxy: &EventLoopProxy<AppEvent>,
    ) {
        if self.hidden {
            return;
        }
        if self.input.advance(
            ui,
            &mut self.scene,
            &mut self.cache,
            window,
            &mut self.painter,
        ) {
            self.dirty = true;
            self.rescan = true;
            self.painter.sync(&self.scene);
        }
        if self.compose(ui, window).is_err() && self.canvas.is_none() {
            self.next = Some(Instant::now() + Duration::from_secs(1));
            return;
        }
        if self.rescan {
            self.rescan = false;
            self.painter.images.visible(&self.scene, ui, catalog, proxy);
        }
        if self.dirty || self.next.is_some_and(|when| when <= Instant::now()) {
            self.motion_only = !self.dirty;
            self.dirty = false;
            self.next = None;
            window.request_redraw();
        }
    }
    pub fn redraw(&mut self) {
        if self.hidden {
            return;
        }
        if let Some(d) = &self.canvas {
            let motion_only = std::mem::take(&mut self.motion_only);
            if self
                .painter
                .render(d, &self.scene, &mut self.cache, self.active, motion_only)
                .is_err()
            {
                self.painter.reset();
                self.canvas = None;
                self.dirty = true;
                self.next = Some(Instant::now() + Duration::from_millis(80));
            } else {
                self.next = self.painter.deadline(&self.scene, self.active);
            }
        }
    }
    pub fn deadline(&self) -> Option<Instant> {
        // A restored window can receive its final WM_SIZE after composition
        // with no further mouse, timer or playback events to wake the loop.
        if self.hidden {
            return None;
        }
        if self.size_pending {
            return Some(Instant::now());
        }
        self.next.into_iter().chain(self.input.deadline()).min()
    }
}
