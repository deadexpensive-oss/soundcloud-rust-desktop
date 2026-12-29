//! Persistent layout of native controls. A scroll moves the existing layout,
//! without recomputing text metrics, styles or rebuilding the controls.
use super::{
    css::{self, Env, Get, Props},
    text::{Align, Font, Run, Text},
};
use serde::Deserialize;
use std::{collections::HashMap, io};
use taffy::prelude::*;

#[derive(Default, Debug, Deserialize)]
#[serde(default)]
pub struct Node {
    pub reveal: f64,
    pub max: f32,
    pub ink: String,
    pub playback: String,
    pub progress: String,
    pub accent: String,
    pub t: String,
    pub u: u32,
    pub s: Props,
    pub id: String,
    pub c: String,
    pub text: String,
    pub kind: String,
    pub src: String,
    pub svg: String,
    pub tip: String,
    pub label: String,
    pub issue: String,
    pub value: String,
    pub level: f32,
    pub layer: i32,
    pub on: bool,
    pub click: bool,
    pub focus: bool,
    pub keyboard: bool,
    pub hover: bool,
    pub down: bool,
    pub disabled: bool,
    pub open: bool,
    pub hint: bool,
    pub sel: Option<[u32; 2]>,
    pub kids: Vec<Node>,
}

impl Node {
    pub fn has(&self, k: &str) -> bool {
        self.c.split_whitespace().any(|a| a == k)
    }
    pub fn editable(&self) -> bool {
        self.t == "textarea"
            || self.t == "input"
                && !matches!(self.kind.as_str(), "range" | "radio" | "checkbox" | "file")
    }
    pub fn dialog(&self) -> bool {
        self.t == "dialog"
    }
    fn fixed(&self) -> bool {
        self.s.prop("position") == "fixed" || self.dialog()
    }
    pub fn scrollable(&self, horizontal: bool) -> bool {
        let overflow = self.s.prop(if horizontal {
            "overflow-x"
        } else {
            "overflow-y"
        });
        matches!(overflow, "auto" | "scroll") || !horizontal && self.dialog() && overflow.is_empty()
    }
    fn clip(&self, horizontal: bool) -> bool {
        self.dialog()
            || matches!(
                self.s.prop(if horizontal {
                    "overflow-x"
                } else {
                    "overflow-y"
                }),
                "auto" | "scroll" | "clip" | "hidden"
            )
    }
    pub fn z(&self) -> i32 {
        if self.dialog() {
            return 100000 + self.layer * 1000;
        }
        self.s
            .prop("z-index")
            .parse()
            .unwrap_or(if self.s.prop("position") == "sticky" {
                1
            } else {
                0
            })
    }
    pub fn is_textbox(&self) -> bool {
        self.editable() || self.t == "select"
    }
    pub fn input_line(&self) -> bool {
        self.editable() && self.t != "textarea"
    }
}

#[derive(Default, Debug, Deserialize)]
#[serde(default)]
pub struct View {
    pub preview: Option<(u32, String)>,
    pub root: Node,
    pub scroll: Vec<(u32, u8, f32)>,
    pub modal: u32,
    pub active: u32,
    pub reduce: bool,
}
impl View {
    pub fn decode(raw: &str) -> io::Result<Self> {
        serde_json::from_str::<Self>(raw)
            .map_err(|e| io::Error::other(format!("layout {}:{}", e.line(), e.column())))
    }
}

#[derive(Default, Clone, Copy, Debug, PartialEq)]
pub struct Box2 {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}
impl Box2 {
    pub fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self {
            x,
            y,
            w: w.max(0.),
            h: h.max(0.),
        }
    }
    pub fn right(self) -> f32 {
        self.x + self.w
    }
    pub fn bottom(self) -> f32 {
        self.y + self.h
    }
    pub fn cx(self) -> f32 {
        self.x + self.w * 0.5
    }
    pub fn cy(self) -> f32 {
        self.y + self.h * 0.5
    }
    pub fn inside(self, x: f32, y: f32) -> bool {
        x >= self.x && y >= self.y && x < self.right() && y < self.bottom()
    }
    pub fn visible(self) -> bool {
        self.w > 0. && self.h > 0.
    }
    pub fn inset(self, amount: f32) -> Self {
        Self::new(
            self.x + amount,
            self.y + amount,
            self.w - amount * 2.,
            self.h - amount * 2.,
        )
    }
    pub fn intersect(self, b: Self) -> Self {
        let (x, y) = (self.x.max(b.x), self.y.max(b.y));
        Self::new(
            x,
            y,
            self.right().min(b.right()) - x,
            self.bottom().min(b.bottom()) - y,
        )
    }
}

pub struct Item {
    pub node: Node,
    pub parent: Option<usize>,
    pub children: Vec<usize>,
    pub font: Font,
    pub color: String,
    pub opacity: f32,
    pub env: Env,
    pub rect: Box2,
    pub clip: Box2,
    pub visible: bool,
    pub hit: bool,
    pub pointer: bool,
    pub layout: Layout,
    pub run: Option<Run>,
    pub origin: (f32, f32),
    pub scroll: [f32; 2],
    pub extent: [f32; 2],
    pub radius: f32,
}
impl Item {
    pub fn content(&self) -> Box2 {
        let p = &self.layout.padding;
        let b = &self.layout.border;
        let x = p.left + b.left;
        let y = p.top + b.top;
        Box2::new(
            self.rect.x + x,
            self.rect.y + y,
            self.rect.w - x - p.right - b.right,
            self.rect.h - y - p.bottom - b.bottom,
        )
    }
    pub fn char_at(&self, x: f32, y: f32) -> Option<u32> {
        if self.node.hint {
            return Some(0);
        }
        self.run
            .as_ref()
            .map(|r| r.char_at(x - self.origin.0, y - self.origin.1))
    }
    pub fn limit(&self, horizontal: bool) -> f32 {
        (if horizontal {
            self.extent[0] - self.rect.w
        } else {
            self.extent[1] - self.rect.h
        })
        .max(0.)
    }
    pub fn visible_part(&self) -> Box2 {
        self.rect.intersect(self.clip)
    }
    fn update_text(&mut self, cache: &mut Text) {
        let n = &self.node;
        if n.text.is_empty() && !n.editable() {
            return;
        }
        let mut b = self.content();
        if n.t == "select" {
            b.w = (b.w - 21.).max(1.)
        }
        let width = if n.input_line() { 500000. } else { b.w };
        let run = if let Some(r) = &self.run {
            r
        } else if let Some(run) = cache.get(&n.text, self.font, width, !n.editable()) {
            self.run.insert(run)
        } else {
            return;
        };
        let mut x = b.x;
        let mut y = b.y;
        if n.t != "textarea" {
            y += (b.h - run.height).max(0.) * 0.5
        }
        if n.input_line() {
            if self.font.align == Align::Center {
                x -= (width - b.w) * 0.5
            } else if self.font.align == Align::Right {
                x -= width - b.w
            }
        }
        let mut cutoff = [0., 0.];
        if let Some([_, at]) = n.sel {
            let (cx, cy) = run.caret(at);
            cutoff[0] = (x + cx - b.right() + 3.).max(0.);
            cutoff[1] = (y + cy + self.font.line_height() - b.bottom()).max(0.);
        }
        self.origin = (x - cutoff[0], y - cutoff[1]);
    }
}

#[derive(Default)]
pub struct Scene {
    pub preview: Option<(u32, String)>,
    pub items: Vec<Item>,
    pub ids: HashMap<u32, usize>,
    pub paint: Vec<usize>,
    pub roots: Vec<usize>,
    pub modal: u32,
    pub active: u32,
    pub reduce: bool,
    pub screen: Box2,
    appended: usize,
    pub page_y: f32,
    pub page_height: f32,
    pub dock: f32,
}

fn height_of(n: &Node, font: Font) -> f32 {
    if n.t == "textarea" {
        font.line_height() * 3.
    } else if n.t == "br" || n.is_textbox() || !n.text.is_empty() {
        font.line_height()
    } else {
        0.
    }
}

fn measure(
    t: &mut Text,
    items: &[Item],
    index: usize,
    known: Size<Option<f32>>,
    space: Size<AvailableSpace>,
) -> Size<f32> {
    if let (Some(width), Some(height)) = (known.width, known.height) {
        return Size { width, height };
    }
    let it = &items[index];
    let n = &it.node;
    let mut font = it.font;
    if n.has("dm-editor") {
        let width = known.width.unwrap_or(150.);
        let line = font.line_height();
        let height = if n.hint || known.width.is_none() {
            line
        } else {
            font.wrap = true;
            t.get(&n.text, font, width.max(1.), false)
                .map_or(line, |run| run.height.max(line))
        };
        return Size {
            width,
            height: known.height.unwrap_or(height),
        };
    }
    if n.editable() {
        return Size {
            width: known
                .width
                .unwrap_or(if n.id == "query" { 100. } else { 150. }),
            height: known.height.unwrap_or_else(|| height_of(n, font)),
        };
    }
    if n.text.is_empty() {
        return Size {
            width: known.width.unwrap_or_default(),
            height: known.height.unwrap_or_else(|| height_of(n, font)),
        };
    }
    let max = match space.width {
        AvailableSpace::Definite(k) => k.max(1.),
        AvailableSpace::MinContent if font.wrap => 1.,
        _ => 500000.,
    };
    let width = if font.wrap {
        known.width.unwrap_or(max)
    } else {
        500000.
    };
    font.align = Align::Left;
    font.trim = false;
    let mut w = 0.;
    let mut h = height_of(n, font);
    if max == 1. && font.wrap && known.width.is_none() {
        let longest = n
            .text
            .split_whitespace()
            .max_by_key(|s| s.len())
            .unwrap_or_default();
        if let Some(run) = t.get(longest, font, 500000., true) {
            w = run.width
        }
    } else if let Some(run) = t.get(&n.text, font, width, true) {
        w = run.width;
        h = run.height;
    }
    if n.t == "select" {
        w += 21.
    }
    Size {
        width: known.width.unwrap_or((w + 0.25).ceil()),
        height: known.height.unwrap_or(h),
    }
}

mod rows;
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Impact {
    Paint,
    Geometry,
    Reflow,
}

#[derive(Deserialize)]
struct PaintDelta {
    rows: Option<rows::Window>,
    time: Option<(f32, f32, String, String)>,
    volume: Option<u8>,
    updates: Vec<(u32, bool, String, String, String, String, String)>,
    fields: Vec<(u32, String, bool, Option<[u32; 2]>)>,
}

impl Scene {
    fn inherit_paint(&mut self, index: usize) {
        let parent = self.items[index].parent.map(|i| &self.items[i]);
        let style = &self.items[index].node.s;
        let color = match style.prop("color") {
            "" | "inherit" | "currentColor" => parent
                .map(|it| it.color.clone())
                .unwrap_or_else(|| "#fafafa".into()),
            color => color.to_owned(),
        };
        let opacity =
            parent.map_or(1.0, |it| it.opacity) * style.num("opacity", 1.0).clamp(0.0, 1.0);
        let hit = style.prop("pointer-events") != "none"
            && (style.prop("pointer-events") == "auto" || parent.is_none_or(|it| it.hit));
        let it = &mut self.items[index];
        if it.opacity == opacity && it.color == color && it.hit == hit {
            return;
        }
        it.color = color;
        it.opacity = opacity;
        it.hit = hit;
        for k in 0..it.children.len() {
            self.inherit_paint(self.items[index].children[k]);
        }
    }
    pub fn apply_paint(&mut self, data: &str, cache: &mut Text) -> io::Result<Impact> {
        let delta: PaintDelta = serde_json::from_str(data).map_err(io::Error::other)?;
        let mut impact = Impact::Paint;
        if let Some(rows) = delta.rows {
            self.shift_rows(rows, cache)?;
            impact = Impact::Geometry;
        }
        for (uid, text, hint, selection) in delta.fields {
            let Some(&i) = self.ids.get(&uid) else {
                continue;
            };
            let it = &mut self.items[i];
            if !it.node.editable() {
                continue;
            }
            let draft = it.node.has("dm-editor");
            let lines = |it: &Item| {
                it.run.as_ref().map_or(it.font.line_height(), |run| {
                    run.height.max(it.font.line_height())
                })
            };
            let height = lines(it);
            it.node.text = text;
            it.node.hint = hint;
            it.node.sel = selection;
            it.node.issue.clear();
            it.run = None;
            if it.visible {
                it.update_text(cache);
                if draft && (height - lines(it)).abs() > 0.5 {
                    impact = Impact::Reflow;
                }
            }
        }
        for (uid, hover, bg, fg, opacity, border, pointer) in delta.updates {
            let Some(&i) = self.ids.get(&uid) else {
                continue;
            };
            let it = &mut self.items[i];
            it.node.hover = hover;
            for (key, value) in [
                ("background", bg),
                ("color", fg),
                ("opacity", opacity),
                ("border-color", border),
                ("pointer-events", pointer),
            ] {
                if value.is_empty() {
                    it.node.s.remove(key);
                } else {
                    it.node.s.insert(key.to_owned(), value);
                }
            }
            self.inherit_paint(i);
        }
        let Some((position, max, elapsed, total)) = delta.time else {
            return Ok(impact);
        };
        let volume = delta.volume.map(|value| value.min(100));
        let percent = volume.map(|v| format!("{v}%"));
        for it in self.items.iter_mut().rev() {
            let text = match it.node.id.as_str() {
                "now-playing" => break,
                "volume" => {
                    if let Some(value) = volume {
                        it.node.value = value.to_string();
                        it.node.level = f32::from(value) / 100.;
                    }
                    continue;
                }
                "volume-value" => {
                    if let Some(text) = &percent {
                        text
                    } else {
                        continue;
                    }
                }
                "seek" => {
                    it.node.value = position.to_string();
                    it.node.max = max;
                    it.node.level = if max > 0.0 {
                        (position / max).clamp(0.0, 1.0)
                    } else {
                        0.0
                    };
                    continue;
                }
                "elapsed" => &elapsed,
                "total-time" => &total,
                _ => continue,
            };
            if it.node.text != *text {
                it.node.text.clone_from(text);
                it.run = None;
                if it.visible {
                    it.update_text(cache)
                }
            }
        }
        Ok(impact)
    }
    pub fn create(view: View, w: f32, h: f32, t: &mut Text, old: &Scene) -> io::Result<Self> {
        let mut s = Scene {
            screen: Box2::new(0., 0., w, h),
            modal: view.modal,
            active: view.active,
            reduce: view.reduce,
            page_y: old.page_y,
            ..Self::default()
        };
        s.preview = view.preview;
        t.begin();
        let mut tree = TaffyTree::<usize>::new();
        tree.disable_rounding();
        let mut nodes = Vec::<NodeId>::new();
        s.add(
            &mut tree,
            &mut nodes,
            view.root,
            Env::screen(w, h),
            None,
            old,
        )?;
        let items = &s.items;
        for &root in &s.roots {
            let space = Size {
                width: AvailableSpace::Definite(w),
                height: AvailableSpace::Definite(h),
            };
            tree.compute_layout_with_measure(
                nodes[root],
                space,
                |known, available, _, index, _| {
                    let Some(i) = index else { return Size::ZERO };
                    measure(t, items, *i, known, available)
                },
            )
            .map_err(io::Error::other)?;
        }
        s.roots.sort_by_key(|&i| items[i].node.z());
        for (i, key) in nodes.into_iter().enumerate() {
            let it = &mut s.items[i];
            it.layout = *tree.layout(key).map_err(io::Error::other)?;
            let l = it.layout;
            it.extent = [
                (l.content_size.width + l.border.right + l.padding.right).max(l.size.width),
                (l.content_size.height + l.border.bottom + l.padding.bottom).max(l.size.height),
            ];
            if i == 0 {
                s.page_height = l.size.height.max(l.content_size.height).max(h)
            }
            if it.node.id == "now-playing" {
                s.dock = l.size.height
            }
        }
        drop(tree);
        s.position(t);
        if !view.scroll.is_empty() {
            for (id, kind, value) in view.scroll {
                match kind {
                    0 | 1 if id == 0 => s.page_y = value,
                    0 | 1 => {
                        if let Some(&i) = s.ids.get(&id) {
                            s.items[i].scroll[kind as usize] = value
                        }
                    }
                    2 => s.reveal(id),
                    3 => {
                        s.scroll(id, false, value);
                    }
                    _ => (),
                }
            }
            s.position(t);
        }
        Ok(s)
    }

    fn add(
        &mut self,
        tree: &mut TaffyTree<usize>,
        nodes: &mut Vec<NodeId>,
        mut n: Node,
        mut env: Env,
        parent: Option<usize>,
        old: &Scene,
    ) -> io::Result<usize> {
        let i = self.items.len();
        let root = i == 0 || n.fixed();
        if root {
            self.roots.push(i);
            env = Env::screen(self.screen.w, self.screen.h)
        }
        let inherit = parent.map(|i| &self.items[i]);
        let font = css::font(&n, inherit.map(|i| i.font).unwrap_or_default(), env);
        env.em = font.size;
        let mut style = css::layout(
            &n,
            env,
            inherit
                .map(|i| i.node.s.prop("display"))
                .unwrap_or_default(),
        );
        // Taffy permits clipped grid items to collapse to zero. Leave the
        // line box intact for ellipsized track titles and author labels.
        if !n.text.is_empty()
            && !font.wrap
            && font.trim
            && !n.editable()
            && style.size.height.is_auto()
            && style.min_size.height.is_auto()
        {
            style.min_size.height = length(font.line_height());
        }
        if root && !n.dialog() {
            let p = &n.s;
            if i != 0 && style.size.width.is_auto() {
                style.size.width =
                    length((env.w - env.px(p.prop("left")) - env.px(p.prop("right"))).max(1.));
            }
            let anchored = |key| !matches!(p.prop(key), "" | "auto");
            if i != 0 && anchored("top") && anchored("bottom") && style.size.height.is_auto() {
                style.size.height = length(
                    (env.h - env.vert().px(p.prop("top")) - env.vert().px(p.prop("bottom")))
                        .max(1.),
                )
            }
        }
        let color = match n.s.prop("color") {
            "" | "inherit" | "currentColor" => inherit
                .map(|i| i.color.clone())
                .unwrap_or_else(|| "#fafafa".into()),
            x => x.to_owned(),
        };
        let opacity =
            inherit.map(|i| i.opacity).unwrap_or(1.) * n.s.num("opacity", 1.).clamp(0., 1.);
        let hit = n.s.prop("pointer-events") != "none"
            && (n.s.prop("pointer-events") == "auto" || root || inherit.is_none_or(|p| p.hit));
        let pointer =
            n.s.prop("cursor") == "pointer" || n.click || inherit.is_some_and(|p| p.pointer);
        let id = tree
            .new_leaf_with_context(style, i)
            .map_err(io::Error::other)?;
        // A subtree update starts a fresh layout tree inside the scene.
        let base = i - nodes.len();
        nodes.push(id);
        if n.u != 0 {
            self.ids.insert(n.u, i);
        }
        let scroll = old
            .ids
            .get(&n.u)
            .map(|p| old.items[*p].scroll)
            .unwrap_or_default();
        let kids = std::mem::take(&mut n.kids);
        self.items.push(Item {
            node: n,
            parent: if root { None } else { parent },
            children: Vec::new(),
            font,
            color,
            opacity,
            env,
            hit,
            pointer,
            scroll,
            layout: Layout::new(),
            visible: false,
            rect: Box2::default(),
            clip: Box2::default(),
            origin: (0., 0.),
            run: None,
            extent: [0., 0.],
            radius: 0.,
        });
        let mut children = Vec::with_capacity(kids.len());
        let mut keys = Vec::with_capacity(kids.len());
        for (j, child) in kids.into_iter().enumerate() {
            let child_env = css::child_env(env, &self.items[i].node, j);
            let sub = self.add(tree, nodes, child, child_env, Some(i), old)?;
            if self.items[sub].parent.is_some() {
                children.push(sub);
                keys.push(nodes[sub - base]);
            }
        }
        if !keys.is_empty() {
            tree.set_children(id, &keys).map_err(io::Error::other)?;
            children.sort_by_key(|&k| self.items[k].node.z());
            self.items[i].children = children;
        }
        Ok(i)
    }

    fn page_limit(&self) -> f32 {
        (self.page_height - self.screen.h).max(0.)
    }
    pub fn position(&mut self, cache: &mut Text) {
        self.paint.clear();
        self.page_y = self.page_y.clamp(0., self.page_limit());
        for i in 0..self.roots.len() {
            let index = self.roots[i];
            let item = &self.items[index];
            let n = &item.node;
            let (w, h) = (item.layout.size.width, item.layout.size.height);
            let e = item.env;
            let (x, y) = if index == 0 {
                (0., -self.page_y)
            } else if n.dialog() {
                ((e.w - w) * 0.5, ((e.h - h) * 0.5).max(0.))
            } else {
                let p = &n.s;
                let x = if p.contains_key("right") && matches!(p.prop("left"), "" | "auto") {
                    e.w - e.px(p.prop("right")) - w
                } else {
                    e.px(p.prop("left"))
                };
                let y = if p.contains_key("bottom") && matches!(p.prop("top"), "" | "auto") {
                    e.h - e.vert().px(p.prop("bottom")) - h
                } else {
                    e.vert().px(p.prop("top"))
                };
                if n.has("track-menu") {
                    (
                        x.clamp(8., (e.w - w - 8.).max(8.)),
                        y.clamp(8., (e.h - h - 8.).max(8.)),
                    )
                } else {
                    (x, y)
                }
            };
            self.place(index, x, y, self.screen, cache);
        }
    }

    fn place(&mut self, i: usize, x: f32, y: f32, clip: Box2, cache: &mut Text) {
        let parent = self.items[i].parent.map(|p| self.items[p].rect);
        let it = &mut self.items[i];
        let n = &it.node;
        let l = it.layout;
        let p = &n.s;
        let mut r = Box2::new(
            x + l.location.x,
            y + l.location.y,
            l.size.width,
            l.size.height,
        );
        if n.has("playback-meter") {
            let cover = parent.unwrap_or(clip);
            r.x = cover.cx() - r.w * 0.5;
            r.y = cover.cy() - r.h * 0.5;
        }
        if p.prop("position") == "sticky" {
            if p.contains_key("top") {
                r.y = r.y.max(clip.y + it.env.vert().px(p.prop("top")))
            }
            if p.contains_key("bottom") {
                r.y =
                    r.y.min(clip.bottom() - r.h - it.env.vert().px(p.prop("bottom")))
            }
        }
        let transform = p.prop("transform");
        if transform.contains("translateY(-50%)") {
            r.y -= r.h * 0.5
        }
        if transform.contains("translateX(-50%)") {
            r.x -= r.w * 0.5
        }
        if transform.contains("translate(-50%") {
            r.x -= r.w * 0.5;
            r.y -= r.h * 0.5
        }
        let radial = p
            .prop("border-radius")
            .split_whitespace()
            .next()
            .unwrap_or_default();
        let short = r.w.min(r.h);
        it.radius = Env {
            parent: short,
            ..it.env
        }
        .px(radial)
        .clamp(0., short * 0.5);
        it.rect = r;
        it.clip = clip;
        it.visible = r.intersect(clip).visible() && p.prop("visibility") != "hidden";
        if it.visible {
            self.paint.push(i)
        }
        let mut inner = clip;
        if n.clip(true) {
            inner = inner.intersect(Box2::new(r.x, clip.y, r.w, clip.h))
        }
        if n.clip(false) {
            inner = inner.intersect(Box2::new(clip.x, r.y, clip.w, r.h))
        }
        it.scroll[0] = it.scroll[0].clamp(0., it.limit(true));
        it.scroll[1] = it.scroll[1].clamp(0., it.limit(false));
        let dx = r.x - it.scroll[0];
        let dy = r.y - it.scroll[1];
        if it.visible {
            it.update_text(cache)
        }
        let count = it.children.len();
        for j in 0..count {
            let child = self.items[i].children[j];
            self.place(child, dx, dy, inner, cache);
        }
    }
    pub fn find(&self, key: &str) -> Option<&Item> {
        self.items.iter().find(|it| it.node.id == key)
    }
    pub fn by_id(&self, id: u32) -> Option<&Item> {
        self.ids.get(&id).map(|i| &self.items[*i])
    }
    pub fn hit(&self, x: f32, y: f32) -> u32 {
        for &i in self.paint.iter().rev() {
            let it = &self.items[i];
            if it.hit && it.visible_part().inside(x, y) {
                let mut k = Some(i);
                while let Some(index) = k {
                    let it = &self.items[index];
                    if it.node.u != 0 {
                        return it.node.u;
                    }
                    k = it.parent;
                }
            }
            if it.node.u == self.modal && self.modal != 0 {
                return self.modal;
            }
        }
        self.modal
    }
    pub fn reveal(&mut self, id: u32) {
        let Some(&i) = self.ids.get(&id) else { return };
        let r = self.items[i].rect;
        let mut p = self.items[i].parent;
        let mut bounds = self.screen;
        bounds.h = (bounds.h - self.dock).max(0.);
        let mut scroll_owner = None;
        while let Some(k) = p {
            let it = &self.items[k];
            if it.node.scrollable(false) && it.limit(false) > 0.5 {
                bounds = it.visible_part();
                scroll_owner = Some(k);
                break;
            }
            if it.node.dialog() || it.node.fixed() {
                return;
            }
            p = it.parent;
        }
        if scroll_owner.is_none() && self.find("search").is_some() {
            bounds.y += 62.;
            bounds.h -= 62.
        }
        let offset = if r.bottom() > bounds.bottom() {
            r.bottom() - bounds.bottom() + 6.
        } else if r.y < bounds.y {
            r.y - bounds.y - 5.
        } else {
            0.
        };
        if let Some(k) = scroll_owner {
            self.items[k].scroll[1] += offset
        } else {
            self.page_y += offset
        }
    }
    // Return the actual scroll owner. Keep its identity while easing, even
    // when the cursor moves across other controls or an overscan row retires.
    pub fn scroll_target(&self, id: u32, horizontal: bool, value: f32) -> Option<(u32, f32, f32)> {
        if !value.is_finite() || value == 0. {
            return None;
        }
        let mut p = self.ids.get(&id).copied();
        while let Some(k) = p {
            let it = &self.items[k];
            let limit = it.limit(horizontal);
            if limit > 0.25 && it.node.scrollable(horizontal) && it.node.u != 0 {
                let current = it.scroll[usize::from(!horizontal)];
                if current != (current + value).clamp(0., limit) {
                    return Some((it.node.u, current, limit));
                }
            }
            if it.node.dialog()
                || it.node.fixed()
                || it.node.s.prop("overscroll-behavior") == "contain"
            {
                return None;
            }
            p = it.parent;
        }
        let limit = self.page_limit();
        (!horizontal && self.modal == 0 && self.page_y != (self.page_y + value).clamp(0., limit))
            .then_some((0, self.page_y, limit))
    }

    pub fn set_offset(&mut self, owner: u32, horizontal: bool, offset: f32) -> bool {
        if owner == 0 {
            self.page_y = offset.clamp(0., self.page_limit());
        } else if let Some(&k) = self.ids.get(&owner) {
            let it = &mut self.items[k];
            it.scroll[usize::from(!horizontal)] = offset.clamp(0., it.limit(horizontal));
        } else {
            return false;
        }
        true
    }

    pub fn scroll(&mut self, id: u32, horizontal: bool, value: f32) -> bool {
        self.scroll_target(id, horizontal, value)
            .is_some_and(|(owner, current, _)| self.set_offset(owner, horizontal, current + value))
    }
    pub fn page_positions(&self) -> String {
        let mut rows = Vec::with_capacity(self.ids.len());
        for it in &self.items {
            if it.node.u != 0 {
                rows.push((it.node.u, it.rect.y, it.visible));
            }
        }
        serde_json::to_string(&rows).unwrap_or_else(|_| "[]".into())
    }
    pub fn geometry(&self) -> String {
        self.rectangles(false)
    }
    pub fn added_geometry(&self) -> String {
        self.rectangles(true)
    }
    fn rectangles(&self, added: bool) -> String {
        let start = if added {
            self.items.len() - self.appended
        } else {
            0
        };
        let mut rows = Vec::with_capacity(self.items.len() - start + 1);
        if !added {
            rows.push((
                0,
                0.,
                0.,
                self.screen.w,
                self.screen.h,
                self.screen.w,
                self.page_height,
                0.,
                self.page_y,
                true,
            ));
        }
        for it in &self.items[start..] {
            if it.node.u == 0 {
                continue;
            }
            let r = it.rect;
            rows.push((
                it.node.u,
                r.x,
                r.y,
                r.w,
                r.h,
                it.extent[0],
                it.extent[1],
                it.scroll[0],
                it.scroll[1],
                it.visible,
            ));
        }
        serde_json::to_string(&rows).unwrap_or_else(|_| "[]".into())
    }
}
