use super::{
    css::Get,
    draw::*,
    images::Images,
    scene::{Box2, Item, Scene},
    text::{Font, Text},
    wave::Wave,
};
use std::time::{Duration, Instant};
use windows::core::Result;

fn symbol(s: &str) -> Option<&str> {
    s.split_once("url(")?
        .1
        .split_once(')')?
        .0
        .trim()
        .trim_matches(['\'', '"'])
        .into()
}
fn border_colour(item: &Item) -> Ink {
    let p = &item.node.s;
    let c = if !p.prop("border-color").is_empty() {
        p.prop("border-color")
    } else {
        p.prop("border")
            .split_whitespace()
            .last()
            .unwrap_or_default()
    };
    tint(c, colour(&item.color))
}
fn blend(a: Ink, b: Ink, t: f32) -> Ink {
    Ink {
        r: a.r + (b.r - a.r) * t,
        g: a.g + (b.g - a.g) * t,
        b: a.b + (b.b - a.b) * t,
        a: a.a + (b.a - a.a) * t,
    }
}
fn rail_level(scene: &Scene, id: &str) -> f32 {
    scene
        .find(id)
        .map(|i| i.node.level.clamp(0., 1.))
        .unwrap_or_default()
}
fn animated_ink(it: &Item) -> bool {
    matches!(it.node.ink.as_str(), "wave" | "shine" | "pulse")
}

#[derive(Default)]
struct Motion {
    last_reveal: f64,
    reveal: f32,
    time: f32,
    last: Option<Instant>,
    seek: f32,
    duration: f32,
    sample: f32,
    vinyl: f32,
    bar: f32,
    tracking: bool,
    level: f32,
    volume: f32,
    volume_goal: f32,
    drags: [f32; 2],
    goal: [f32; 2],
    mode: String,
    accent: Ink,
    has_wave: bool,
    has_snow: bool,
    has_ink: bool,
    preview_mode: String,
    preview_time: f32,
}
impl Motion {
    fn sync(&mut self, scene: &Scene) {
        let change = scene.find("playing-record").map_or(0., |it| it.node.reveal);
        if self.last_reveal != change {
            self.last_reveal = change;
            self.reveal = if change > 0. && !scene.reduce { 1. } else { 0. };
            self.last = Some(Instant::now());
        }
        self.has_wave = ["wave-halftone", "studio-halftone"]
            .iter()
            .any(|id| scene.find(id).is_some_and(|it| it.visible));
        self.has_snow = scene.find("holiday-snow").is_some_and(|it| it.visible);
        // Settings pause background motion. Only animate an exposed preview
        // inside the topmost dialog, on the existing frame clock.
        let preview = scene
            .by_id(scene.modal)
            .filter(|it| it.node.id == "discord-dialog")
            .and_then(|_| scene.find("nick-preview"))
            .filter(|it| it.visible && it.opacity > 0. && animated_ink(it))
            .map_or("", |it| it.node.ink.as_str());
        if self.preview_mode != preview {
            self.preview_mode.clear();
            self.preview_mode.push_str(preview);
            self.preview_time = 0.;
        }
        self.has_ink =
            scene.modal == 0 && scene.paint.iter().any(|&i| animated_ink(&scene.items[i]));
        if let Some(body) = scene.items.get(1) {
            self.tracking = body.node.has("meters-active");
            self.mode = body.node.progress.clone();
        }
        self.accent = scene
            .find("now-playing")
            .map(|i| colour(&i.node.accent))
            .filter(|i| i.a > 0.1)
            .unwrap_or_else(|| rgb(0xfafafa));
        if let Some(seek) = scene.find("seek") {
            let pos = seek.node.value.parse::<f32>().unwrap_or_default();
            if pos != self.seek || self.duration != seek.node.max || !self.tracking {
                self.seek = pos;
                self.duration = seek.node.max;
                self.sample = self.time
            }
        } else {
            self.duration = 0.;
            self.seek = 0.;
            self.tracking = false
        }
        self.volume_goal = rail_level(scene, "volume");
        for (k, name) in ["seek", "volume"].iter().enumerate() {
            if let Some(it) = scene.find(name) {
                self.goal[k] = if it.node.hover || it.node.down || it.node.keyboard {
                    1.
                } else {
                    0.
                };
                if name == &"volume" && (it.node.down || self.last.is_none()) {
                    self.volume = self.volume_goal
                }
            }
        }
    }
    fn step(&mut self, scene: &Scene, focused: bool) {
        let now = Instant::now();
        let dt = self
            .last
            .map(|t| now.duration_since(t).as_secs_f32())
            .unwrap_or_default()
            .min(0.1);
        self.last = Some(now);
        if !self.preview_mode.is_empty() && focused && !scene.reduce {
            self.preview_time += dt;
        }
        let animate = !scene.reduce && focused && scene.modal == 0;
        self.reveal = if animate {
            (self.reveal - dt / 0.390).max(0.)
        } else {
            0.
        };
        if animate {
            self.time += dt;
            if self.tracking {
                self.vinyl = (self.vinyl + dt * 40.) % 360.
            }
        }
        self.bar = if self.tracking && animate {
            (self.time - self.sample).clamp(0., 0.25)
        } else {
            0.
        };
        self.level = if self.duration > 0. {
            ((self.seek + self.bar) / self.duration).clamp(0., 1.)
        } else {
            0.
        };
        let k = if animate {
            (dt * 14.).clamp(0., 1.)
        } else {
            1.
        };
        self.volume += (self.volume_goal - self.volume) * k;
        if (self.volume_goal - self.volume).abs() < 0.004 {
            self.volume = self.volume_goal
        }
        for i in 0..2 {
            self.drags[i] += (self.goal[i] - self.drags[i]) * k;
            if (self.drags[i] - self.goal[i]).abs() < 0.02 {
                self.drags[i] = self.goal[i]
            }
        }
    }
}

pub struct Painter {
    pub images: Images,
    wave: Wave,
    motion: Motion,
    moving: Vec<Box2>,
    pub scroll_time: Option<Instant>,
    pub caret_time: Instant,
    pub tip: Option<(String, f32, f32, Instant)>,
}
impl Default for Painter {
    fn default() -> Self {
        Self {
            images: Images::default(),
            wave: Wave::default(),
            motion: Motion::default(),
            moving: Vec::new(),
            scroll_time: None,
            caret_time: Instant::now(),
            tip: None,
        }
    }
}

impl Painter {
    pub fn sync(&mut self, scene: &Scene) {
        self.motion.sync(scene);
        self.moving.clear();
        if !scene.reduce && !self.motion.preview_mode.is_empty() {
            if let Some(it) = scene.find("nick-preview") {
                self.moving
                    .push(it.visible_part().inset(-2.).intersect(scene.screen));
            }
            return;
        }
        if self.motion.has_snow || scene.modal != 0 || scene.reduce {
            return;
        }
        for &idx in &scene.paint {
            let item = &scene.items[idx];
            let n = &item.node;
            if matches!(n.id.as_str(), "wave-halftone" | "studio-halftone")
                || n.id == "now-playing"
                || self.motion.tracking && n.has("playback-meter")
                || animated_ink(item)
            {
                self.moving
                    .push(item.visible_part().inset(-2.).intersect(scene.screen));
            }
        }
    }
    pub fn trim(&mut self) {
        self.images.trim();
        self.wave.reset();
        self.motion.last = None
    }
    pub fn reset(&mut self) {
        self.images.reset();
        self.wave.reset()
    }
    pub fn show_caret(&mut self) {
        self.caret_time = Instant::now()
    }
    pub fn deadline(&self, scene: &Scene, focused: bool) -> Option<Instant> {
        let m = &self.motion;
        let mut next = None;
        if !focused {
            return None;
        }
        let now = Instant::now();
        if !scene.reduce && !m.preview_mode.is_empty() {
            next = Some(m.last.unwrap_or(now) + Duration::from_millis(16));
        } else if scene.modal == 0 && !scene.reduce {
            let ms = if m.has_wave
                || m.tracking
                || m.reveal > 0.
                || m.drags != m.goal
                || m.volume != m.volume_goal
            {
                16
            } else if m.has_snow || m.has_ink {
                42
            } else {
                0
            };
            if ms > 0 {
                next = Some(m.last.unwrap_or(now) + Duration::from_millis(ms))
            }
        }
        if let Some(it) = scene
            .by_id(scene.active)
            .filter(|i| i.visible && i.node.editable())
        {
            if it.node.sel.is_some_and(|[a, b]| a == b) && self.caret_time.elapsed().as_secs() < 30
            {
                let ms = 530 - (now.duration_since(self.caret_time).as_millis() % 530) as u64;
                next = next
                    .into_iter()
                    .chain([now + Duration::from_millis(ms)])
                    .min()
            }
        }
        if let Some(t) = self.scroll_time {
            if now < t + Duration::from_millis(970) {
                next = next
                    .into_iter()
                    .chain([t + Duration::from_millis(1000)])
                    .min()
            }
        }
        if let Some((_, _, _, t)) = &self.tip {
            if *t > now {
                next = next.into_iter().chain([*t]).min()
            }
        }
        next
    }
    #[cfg(test)]
    pub fn paint(&mut self, d: &Canvas, s: &Scene, cache: &mut Text, focused: bool) -> Result<()> {
        self.render(d, s, cache, focused, false)
    }
    pub fn render(
        &mut self,
        d: &Canvas,
        s: &Scene,
        cache: &mut Text,
        focused: bool,
        motion_only: bool,
    ) -> Result<()> {
        self.motion.step(s, focused);
        // D2D retains the last complete frame. Between changes, repaint only
        // the exposed animated regions, including any overlapping foreground.
        // Do not age out static covers on every tick of an animation.
        if motion_only
            && focused
            && !self.moving.is_empty()
            && self.moving.len() <= 10
            && self.tip.is_none()
            && self.scroll_time.is_none()
            && s.by_id(s.active)
                .is_none_or(|it| !it.node.editable() && it.node.issue.is_empty())
        {
            d.begin(false);
            for k in 0..self.moving.len() {
                let area = self.moving[k];
                d.clip(area);
                d.fill(area, 0., rgb(0x090909));
                for &i in &s.paint {
                    let item = &s.items[i];
                    if item.opacity < 0.001 || !item.rect.intersect(area).visible() {
                        continue;
                    }
                    d.clip(item.clip);
                    self.control(d, s, item, focused);
                    d.pop();
                }
                d.pop();
            }
            return d.end();
        }
        self.images.tick();
        d.begin(true);
        for &i in &s.paint {
            let item = &s.items[i];
            let n = &item.node;
            if item.opacity < 0.001 {
                continue;
            }
            if n.dialog() {
                d.fill(s.screen, 0., fade(rgb(0), 0.74));
                for r in (2..19).rev().step_by(3) {
                    d.fill(
                        item.rect.inset(-(r as f32)),
                        item.radius + r as f32,
                        fade(rgb(0), 0.064),
                    )
                }
            }
            d.clip(item.clip);
            self.control(d, s, item, focused);
            d.pop();
        }
        if self
            .scroll_time
            .is_some_and(|time| time.elapsed().as_millis() >= 970)
        {
            self.scroll_time = None
        }
        if self.scroll_time.is_some() && s.modal == 0 && s.page_height > s.screen.h + 1. {
            let top = s.page_y / (s.page_height - s.screen.h);
            let h = s.screen.h - s.dock;
            let size = (h * s.screen.h / s.page_height).max(28.);
            d.fill(
                Box2::new(s.screen.w - 6., (h - size) * top, 4., size),
                3.,
                fade(rgb(0x77777b), 0.8),
            )
        }
        if let Some(it) = s.by_id(s.active).filter(|i| !i.node.issue.is_empty()) {
            self.bubble(
                d,
                s,
                cache,
                &it.node.issue,
                it.rect.x,
                it.rect.bottom() + 5.,
            );
        } else if let Some((msg, x, y, t)) = &self.tip {
            if Instant::now() >= *t && focused {
                self.bubble(d, s, cache, msg, *x, *y + 16.)
            }
        }
        d.end()
    }
    fn bubble(&self, d: &Canvas, s: &Scene, cache: &mut Text, label: &str, x: f32, y: f32) {
        let font = Font {
            size: 12.,
            weight: 560,
            wrap: false,
            trim: true,
            ..Default::default()
        };
        if let Some(run) = cache.get(label, font, s.screen.w.min(430.) - 26., true) {
            let w = run.width + 22.;
            let h = run.height + 12.;
            let x = x.min(s.screen.w - w - 5.).max(5.);
            let y = if y + h > s.screen.h - 5. {
                y - h - 32.
            } else {
                y
            };
            let b = Box2::new(x, y, w, h);
            d.fill(b, 8., rgb(0x222225));
            d.stroke(b, 8., rgb(0x39393c), 1.);
            d.text(&run, x + 11., y + 6., rgb(0xeeeeef))
        }
    }
    fn control(&mut self, d: &Canvas, s: &Scene, it: &Item, focused: bool) {
        let n = &it.node;
        let p = &n.s;
        let mut b = it.rect;
        let op = it.opacity;
        let rad = it.radius;
        let parent = it.parent.map(|i| &s.items[i]);
        let ink = colour(&it.color);
        let fg = fade(ink, op);
        let m = &self.motion;
        if m.reveal > 0. {
            let f = m.reveal * m.reveal;
            if n.src == "/player-vinyl.png" {
                b.x -= b.w * 0.49 * f
            }
            if n.id == "playing-cover"
                || parent.is_some_and(|p| p.node.id == "playing-cover")
                || parent
                    .and_then(|p| p.parent)
                    .is_some_and(|i| s.items[i].node.id == "playing-cover")
            {
                b.x += 4. * f;
            }
        }
        if matches!(p.prop("transform"), "rotate(45deg)" | "rotate(-45deg)") && b.h <= 3. {
            let half = b.w * 0.3535534;
            let slope = if p.prop("transform").contains('-') {
                -half
            } else {
                half
            };
            d.line(
                (b.cx() - half, b.cy() - slope),
                (b.cx() + half, b.cy() + slope),
                fg,
                b.h,
            );
            return;
        }
        if n.id == "holiday-snow" {
            self.snow(d, s);
            return;
        }
        if n.has("slider-rail")
            || n.has("slider-fill")
            || parent.is_some_and(|i| i.node.has("slider-rail"))
        {
            return;
        }
        if n.has("playback-meter") {
            self.meter(d, s, it);
            return;
        }
        if parent.is_some_and(|i| i.node.has("playback-meter")) {
            return;
        }
        if n.id == "dock-fill" {
            let box_ = Box2 {
                w: b.w * m.level,
                ..b
            };
            d.clip(box_);
            if m.mode == "edge" {
                d.fill(Box2::new(b.x, b.bottom() - 3., b.w, 3.), 0., m.accent)
            } else {
                d.gradient(b, 18., &[fade(m.accent, 0.07), fade(m.accent, 0.23)], 96.)
            }
            d.pop();
            return;
        }
        if n.id == "nick-plane" {
            let unit = |key: &str| p.prop(key).parse::<f32>().unwrap_or(0.).clamp(0., 1.);
            let hue = colour(p.prop("tone"));
            // White to the pure hue, then transparent to black. Both passes
            // are native gradients, including at non-integral display scales.
            d.gradient(b, rad, &[rgb(0xffffff), hue], 90.);
            d.gradient(b, rad, &[fade(rgb(0), 0.), rgb(0)], 180.);
            let x = b.x + unit("saturation") * b.w;
            let y = b.y + (1. - unit("brightness")) * b.h;
            Self::tone_cursor(d, x, y, n.keyboard);
            return;
        }
        if n.id == "nick-hue" {
            let colors = [
                rgb(0xff0000),
                rgb(0xffff00),
                rgb(0x00ff00),
                rgb(0x00ffff),
                rgb(0x0000ff),
                rgb(0xff00ff),
                rgb(0xff0000),
            ];
            let rail = Box2::new(b.x, b.cy() - 6., b.w, 12.);
            d.gradient(rail, 6., &colors, 90.);
            Self::tone_cursor(d, b.x + n.level * b.w, b.cy(), n.keyboard);
            return;
        }
        if n.kind == "range" {
            self.slider(d, it);
            return;
        }
        if n.kind == "checkbox" || n.kind == "radio" {
            let fill = if n.on {
                let c = colour(p.prop("background"));
                if c.a > 0.1 {
                    c
                } else {
                    m.accent
                }
            } else {
                rgb(0x444448)
            };
            d.fill(b, b.h * 0.5, fade(fill, op));
            let r = (b.h * 0.5 - 3.).max(3.);
            let x = if n.on {
                b.right() - b.h * 0.5
            } else {
                b.x + b.h * 0.5
            };
            d.dot(
                x,
                b.cy(),
                r,
                fade(if n.on { rgb(0x121214) } else { rgb(0xe2e2e5) }, op),
            );
            if n.keyboard {
                d.stroke(b.inset(-2.), 12., m.accent, 1.)
            }
            return;
        }
        let sym = symbol(p.prop("symbol"))
            .or_else(|| symbol(p.prop("mask-image")))
            .or_else(|| symbol(p.prop("mask")));
        if let Some(sym) = sym {
            let color = tint(p.prop("background"), ink);
            let color = if color.a == 0. { ink } else { color };
            if let Some(image) = self.images.image(d, sym, "", b.w.max(b.h), Some(color)) {
                d.image(
                    &image,
                    b,
                    0.,
                    op,
                    "contain",
                    if p.prop("transform").contains("180deg") {
                        180.
                    } else {
                        0.
                    },
                );
            }
            return;
        }
        if n.t == "i" && p.contains_key("sample") {
            Self::style_sample(d, it);
            return;
        }
        if n.ink.is_empty() || n.ink == "solid" {
            d.background(b, rad, p.prop("background"), ink, op);
            if !p.prop("background-image").is_empty()
                && !p.prop("background-image").contains("url(")
            {
                d.background(b, rad, p.prop("background-image"), ink, op)
            }
        }
        if b.w > 140. && p.prop("background").contains("gradient(") {
            if n.id == "wave-open" {
                // Sparse halftone ribbon. Static even while music is playing.
                for column in 0..19 {
                    let t = column as f32 / 18.;
                    let y = b.cy() + (t * 6.8 - 1.6).sin() * 5.;
                    for row in -3i32..=3 {
                        let k = 1. - row.abs() as f32 * 0.22;
                        d.dot(
                            b.right() - 82. + column as f32 * 4.,
                            y + row as f32 * 3.75,
                            (0.6 + t * 1.02) * k,
                            fade(rgb(0xe4c3ff), (0.2 + t * 0.68) * k * op),
                        );
                    }
                }
            } else if n.id == "rooms-open" {
                let tracks = [4., 8., 14., 9., 5., 17., 26., 18., 10., 15., 6.];
                for (index, height) in tracks.into_iter().enumerate() {
                    let step = ((b.w - 171.) / 10.).clamp(2.5, 3.7);
                    let x = b.right() - 23. - (10 - index) as f32 * step;
                    d.fill(
                        Box2::new(x, b.cy() - height * 0.5, 2., height),
                        1.,
                        fade(rgb(0x77f4bd), (0.16 + index as f32 * 0.045) * op),
                    );
                }
            }
        }
        if n.t == "progress" {
            d.fill(b, 5., rgb(0x292929));
            d.fill(
                Box2 {
                    w: b.w * n.level,
                    ..b
                },
                5.,
                m.accent,
            )
        }
        let border = it.layout.border;
        if border.left > 0. && border.right == border.left && border.top == border.bottom {
            d.stroke(b, rad, fade(border_colour(it), op), border.left);
        } else {
            for (k, r) in [
                ("border-top", Box2::new(b.x, b.y, b.w, border.top)),
                (
                    "border-bottom",
                    Box2::new(b.x, b.bottom() - border.bottom, b.w, border.bottom),
                ),
                ("border-left", Box2::new(b.x, b.y, border.left, b.h)),
                (
                    "border-right",
                    Box2::new(b.right() - border.right, b.y, border.right, b.h),
                ),
            ] {
                if r.visible() {
                    d.fill(
                        r,
                        0.,
                        fade(
                            colour(p.prop(k).split_whitespace().last().unwrap_or_default()),
                            op,
                        ),
                    )
                }
            }
        }
        if n.keyboard && !n.disabled && !n.editable() {
            d.stroke(b.inset(1.), rad, fade(m.accent, 0.65), 1.)
        }
        // Composite fields have a single focus ring on the rounded wrapper.
        if n.focus
            && n.editable()
            && n.id != "query"
            && !parent.is_some_and(|p| {
                p.node.has("dm-find") || p.node.has("dm-form") || p.node.id == "network-address"
            })
        {
            d.stroke(b, rad, fade(m.accent, 0.65), 1.)
        }
        if n.has("search-field") && s.by_id(s.active).is_some_and(|it| it.node.id == "query") {
            d.stroke(b, rad, rgb(0x46464b), 1.)
        }
        if matches!(n.id.as_str(), "wave-halftone" | "studio-halftone") {
            let tone = (n.id == "studio-halftone").then_some(ink);
            self.wave.paint(d, b, m.time, op, tone);
            return;
        }
        if n.t == "img" || n.t == "svg" {
            let tint = if n.t == "svg" && n.svg.contains("currentColor")
                || n.src.starts_with("/settings/")
                    && parent.is_some_and(|it| it.node.has("connection-node"))
                || p.prop("filter").contains("invert(1)")
            {
                Some(ink)
            } else {
                None
            };
            if let Some(image) = self.images.image(d, &n.src, &n.svg, b.w.max(b.h), tint) {
                let mut radius = rad;
                if let Some(prev) = parent {
                    if prev.radius > 0. && b.w > prev.rect.w - 6. && b.h > prev.rect.h - 6. {
                        radius = prev.radius
                    }
                }
                let disc = n.src == "/player-vinyl.png";
                let mode = match p.prop("object-fit") {
                    "contain" => "contain",
                    "cover" => "cover",
                    _ if n.t == "img" && !n.src.starts_with("/settings/") => "cover",
                    _ => "contain",
                };
                d.image(
                    &image,
                    b,
                    radius,
                    op,
                    mode,
                    if disc {
                        m.vinyl
                    } else if p.prop("transform").contains("180deg") {
                        180.
                    } else {
                        0.
                    },
                );
            }
            return;
        }
        if n.t == "select" {
            let x = b.right() - 15.;
            let y = b.cy();
            d.line((x - 4., y - 2.), (x, y + 2.), fg, 1.45);
            d.line((x, y + 2.), (x + 4., y - 2.), fg, 1.45);
        }
        if n.t == "summary" {
            let (x, y) = (b.right() - 17., b.cy());
            let a = if n.open { -1. } else { 1. };
            d.line((x - 4., y - a * 2.), (x, y + a * 2.), fg, 1.2);
            d.line((x, y + a * 2.), (x + 4., y - a * 2.), fg, 1.2);
        }
        if !n.text.is_empty() || n.editable() {
            self.label(d, it, focused)
        }
    }

    fn label(&self, d: &Canvas, it: &Item, focused: bool) {
        let Some(run) = it.run.as_ref() else { return };
        let n = &it.node;
        let p = &n.s;
        let (x, y) = it.origin;
        let b = it.content();
        if !b.visible() {
            return;
        }
        let mut fg = if n.hint {
            rgb(0x959599)
        } else {
            colour(&it.color)
        };
        if n.disabled && it.opacity > 0.8 {
            fg = fade(fg, 0.6)
        }
        fg = fade(fg, it.opacity);
        let clip = n.is_textbox()
            || it.font.trim
            || p.prop("overflow-x") == "hidden"
            || run.width > b.w + 2.;
        if clip {
            d.clip(b.inset(-1.2))
        }
        if let Some([a, z]) = n.sel.filter(|_| focused) {
            let h = it.font.line_height().min(it.rect.h);
            if a == z {
                if self.caret_time.elapsed().as_millis() / 530 % 2 == 0
                    || self.caret_time.elapsed().as_secs() >= 30
                {
                    let (px, py) = if n.hint { (0., 0.) } else { run.caret(a) };
                    d.fill(Box2::new(x + px, y + py, 1.2, h), 0., rgb(0xf5f5f5));
                }
            } else {
                for r in run.selection(a, z) {
                    d.fill(
                        Box2::new(x + r.left, y + r.top, r.width, r.height),
                        1.,
                        fade(rgb(0x8869ff), 0.55),
                    );
                }
            }
        }
        if n.ink.is_empty() || n.ink == "solid" {
            d.text(run, x, y, fg)
        } else {
            let a = fade(colour(p.prop("--nick-a")), it.opacity);
            let b = fade(colour(p.prop("--nick-b")), it.opacity);
            let time = if n.id == "nick-preview" {
                self.motion.preview_time
            } else {
                self.motion.time
            };
            match n.ink.as_str() {
                "wave" => {
                    let phase = (time * 1.7).sin() * 0.5 + 0.5;
                    d.gradient_text(
                        run,
                        x,
                        y,
                        &[blend(a, b, phase), blend(b, a, phase), blend(a, b, phase)],
                        0.,
                    )
                }
                "shine" => {
                    let phase = (time * 0.36).fract();
                    let mut cols = [a; 11];
                    for (i, c) in cols.iter_mut().enumerate() {
                        let t = i as f32 * 0.1;
                        *c = blend(
                            blend(a, b, t),
                            rgb(0xffffff),
                            (1. - (t - phase * 1.8 + 0.15).abs() * 4.5).max(0.),
                        )
                    }
                    d.gradient_text(run, x, y, &cols, 0.)
                }
                "pulse" => d.text(run, x, y, blend(a, b, (time * 2.2).sin() * 0.5 + 0.5)),
                _ => d.gradient_text(run, x, y, &[a, b], 0.),
            }
        }
        if clip {
            d.pop()
        }
    }

    fn style_sample(d: &Canvas, it: &Item) {
        let p = &it.node.s;
        let b = it.rect;
        let mode = p.prop("sample");
        let color = |name| fade(colour(p.prop(name)), it.opacity);
        let accent = color("sample-ink");
        let muted = fade(rgb(0xffffff), 0.23 * it.opacity);
        d.fill(b, it.radius, color("sample-base"));
        if mode == "palette" {
            let bar = color("sample-bar");
            let chip = color("sample-chip");
            let rect = |x: f32, y: f32, w: f32, h: f32| {
                Box2::new(b.x + x * b.w, b.y + y * b.h, w * b.w, h * b.h)
            };
            d.fill(rect(0.03, 0.08, 0.21, 0.58), 4., bar);
            d.fill(rect(0.05, 0.26, 0.17, 0.09), 2., chip);
            d.fill(rect(0.27, 0.08, 0.70, 0.58), 5., bar);
            d.fill(rect(0.31, 0.27, 0.20, 0.066), 2., accent);
            d.fill(rect(0.31, 0.41, 0.14, 0.033), 1., muted);
            for i in 0..15 {
                let x = i as f32;
                let h = (x * 0.76).sin().abs() * 0.29 + 0.06;
                d.fill(rect(0.62 + x * 0.021, 0.37 - h * 0.5, 0.011, h), 1., accent);
            }
            d.fill(rect(0.03, 0.72, 0.94, 0.21), 4., bar);
            d.dot(b.cx(), b.y + b.h * 0.825, 3.5, accent);
            return;
        }
        if mode == "panel" {
            d.clip(Box2 { w: b.w * 0.60, ..b });
            d.fill(b, it.radius, fade(accent, 0.30));
            d.pop();
        } else if mode == "edge" {
            d.fill(
                Box2::new(b.x + 4., b.bottom() - 3., b.w * 0.60 - 4., 3.),
                1.5,
                accent,
            );
        }
        d.fill(Box2::new(b.x + 9., b.cy() - 8., 16., 16.), 3., muted);
        d.fill(
            Box2::new(b.x + b.w * 0.79, b.cy() - 1., b.w * 0.15, 2.),
            1.,
            muted,
        );
        d.dot(b.cx(), b.y + b.h * 0.36, 5., rgb(0xffffff));
        let x = b.x + b.w * 0.31;
        let y = b.y + b.h * 0.73;
        let w = b.w * 0.38;
        if mode == "steps" {
            for i in 0..20 {
                let c = if i < 12 { accent } else { muted };
                d.fill(
                    Box2::new(x + w * i as f32 / 20., y - 4., w / 36., 8.),
                    1.,
                    c,
                );
            }
        } else {
            d.fill(Box2::new(x, y - 1., w, 2.), 1., muted);
            d.fill(Box2::new(x, y - 1., w * 0.6, 2.), 1., accent);
        }
    }
    fn tone_cursor(d: &Canvas, x: f32, y: f32, keyboard: bool) {
        let r = if keyboard { 8. } else { 6.5 };
        let ring = Box2::new(x - r, y - r, r * 2., r * 2.);
        d.stroke(ring, r, fade(rgb(0), 0.5), 4.);
        d.stroke(ring, r, rgb(0xffffff), 2.);
    }

    fn slider(&self, d: &Canvas, it: &Item) {
        let n = &it.node;
        let m = &self.motion;
        let b = it.rect;
        let w = (b.w - 12.).max(2.);
        let (fraction, thumb) = match n.id.as_str() {
            "seek" => (m.level, m.drags[0]),
            "volume" => (m.volume, m.drags[1]),
            _ => (n.level, 1.),
        };
        let x = b.x + 6.;
        let y = b.cy();
        let t = fraction.clamp(0., 1.) * w;
        let c = fade(m.accent, if n.disabled { 0.4 } else { it.opacity });
        if n.id == "seek" && m.mode == "steps" {
            let num = (w / 6.).round().max(1.) as usize;
            let step = w / num as f32;
            for j in 0..num {
                let left = j as f32 * step;
                let width = (step - 2.).max(1.);
                let b = Box2::new(x + left, y - 2., width, 4.);
                d.fill(b, 1.2, rgb(0x4b4b50));
                if t > left {
                    d.fill(
                        Box2 {
                            w: (t - left).min(width),
                            ..b
                        },
                        1.2,
                        c,
                    )
                }
            }
        } else {
            d.fill(Box2::new(x, y - 1.5, w, 3.), 1.5, rgb(0x505050));
            d.fill(Box2::new(x, y - 1.5, t, 3.), 1.5, c)
        }
        if thumb > 0.01 {
            d.dot(x + t, y, 5.5 * thumb, fade(c, thumb))
        }
    }
    fn meter(&self, d: &Canvas, s: &Scene, it: &Item) {
        let b = it.rect;
        let mut k = it.parent;
        let mut paused = false;
        while let Some(i) = k {
            let a = &s.items[i];
            if !a.node.playback.is_empty() {
                paused = a.node.playback == "paused";
                break;
            }
            k = a.parent
        }
        let count = if paused { 2 } else { 4 };
        let step = b.w / if paused { 3. } else { 4. };
        let w = step * 0.56;
        for i in 0..count {
            let phase = self.motion.time * [7.8, 9.5, 8.6, 10.3][i] + [0.1, 1.7, 3.5, 0.5][i];
            let h = b.h
                * if paused {
                    0.76
                } else {
                    0.62 + 0.22 * phase.sin() + 0.15 * (phase * 1.6).cos()
                };
            let x = b.cx() + (i as f32 - (count - 1) as f32 * 0.5) * step;
            d.fill(
                Box2::new(x - w * 0.5, b.cy() - h * 0.5, w, h),
                w * 0.5,
                fade(rgb(0xffffff), it.opacity),
            )
        }
    }
    fn snow(&self, d: &Canvas, s: &Scene) {
        let progress = self.motion.time;
        for i in 0..12 {
            let k = i as f32;
            let x = ((k + 0.5) / 12.) * s.screen.w + (progress * 0.85 + k).sin() * 9.;
            let y = ((progress / (11. + k * 0.66) + 0.38 * k).fract()) * (s.screen.h + 24.) - 12.;
            let c = fade(rgb(0xe1ecff), 0.38 + (k * 5.).sin() * 0.12);
            let size = 2.5 + (k * 8.5).cos();
            for j in 0..3 {
                let (sn, cs) = (j as f32 * std::f32::consts::FRAC_PI_3 + 0.5).sin_cos();
                d.line(
                    (x - cs * size, y - sn * size),
                    (x + cs * size, y + sn * size),
                    c,
                    0.85,
                );
            }
        }
        // Clip a few overlapping snow caps to the actual edge of the bar.
        // The compact layout and playback status change its offsets.
        if let Some(bar) = s.find("now-playing").and_then(|dock| {
            dock.children
                .iter()
                .map(|&i| &s.items[i])
                .find(|it| it.node.has("player-bar") && it.visible)
        }) {
            let r = bar.rect;
            let unit = (r.w / 1150.).clamp(0.45, 1.2);
            d.clip(Box2::new(r.x, r.y - 10., r.w, 10.));
            for (frac, dx, width, height, color) in [
                (0.10, 23., 37., 4.7, 0xdbeaf7),
                (0.10, -16., 42., 7.6, 0xf3f9ff),
                (0.39, 0., 26., 4.1, 0xe7f4fe),
                (0.90, -23., 36., 5.2, 0xdceaf5),
                (0.90, 20., 40., 7., 0xf3f9ff),
            ] {
                d.ellipse(
                    r.x + r.w * frac + dx * unit,
                    r.y + 0.5,
                    width * unit,
                    height,
                    rgb(color),
                );
            }
            d.pop();
        }
    }
}
