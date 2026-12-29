//! Translate the application's compiled style sheet into layout primitives.
//! Inputs are bundled presentation rules. Remote metadata is text, never CSS.
use super::{
    scene::Node,
    text::{Align, Font},
};
use std::collections::HashMap;
use taffy::{prelude::*, style::Overflow};

pub type Props = HashMap<String, String>;
pub trait Get {
    fn prop(&self, key: &str) -> &str;
    fn num(&self, key: &str, fallback: f32) -> f32 {
        self.prop(key)
            .parse::<f32>()
            .ok()
            .filter(|n| n.is_finite())
            .unwrap_or(fallback)
    }
}
impl Get for Props {
    fn prop(&self, k: &str) -> &str {
        self.get(k).map(|s| s.as_str()).unwrap_or_default()
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Env {
    pub w: f32,
    pub h: f32,
    pub parent: f32,
    pub height: f32,
    pub em: f32,
}
impl Env {
    pub fn screen(w: f32, h: f32) -> Self {
        Self {
            w,
            h,
            parent: w,
            height: h,
            em: 14.,
        }
    }
    pub fn vert(mut self) -> Self {
        self.parent = self.height;
        self
    }
    pub fn px(self, s: &str) -> f32 {
        self.parse(s).unwrap_or(0.)
    }
    fn parse(self, s: &str) -> Option<f32> {
        let s = s.trim();
        if s.is_empty() {
            return None;
        }
        // Fast path for the fixed units used by almost every control.
        for (u, m) in [
            ("px", 1.),
            ("%", self.parent / 100.),
            ("dvh", self.h / 100.),
            ("vh", self.h / 100.),
            ("vw", self.w / 100.),
            ("rem", 14.),
            ("em", self.em),
            ("ch", self.em * 0.59),
        ] {
            if let Some(v) = s.strip_suffix(u) {
                if let Ok(v) = v.parse::<f32>() {
                    return Some(v * m);
                }
            }
        }
        if let Ok(v) = s.parse::<f32>() {
            return v.is_finite().then_some(v);
        }
        let inner = |prefix: &str| s.strip_prefix(prefix)?.strip_suffix(')');
        if let Some(x) = inner("min(") {
            return parts(x, ',')
                .into_iter()
                .filter_map(|v| self.parse(v))
                .reduce(f32::min);
        }
        if let Some(x) = inner("max(") {
            return parts(x, ',')
                .into_iter()
                .filter_map(|v| self.parse(v))
                .reduce(f32::max);
        }
        if let Some(x) = inner("clamp(") {
            let p = parts(x, ',');
            if p.len() == 3 {
                return Some(self.px(p[1]).min(self.px(p[2])).max(self.px(p[0])));
            }
        }
        for ops in ["+-", "*/"] {
            let mut depth = 0;
            for (i, c) in s.char_indices().rev() {
                if c == ')' {
                    depth += 1
                } else if c == '(' {
                    depth -= 1
                } else if depth == 0 && i > 0 && ops.contains(c) {
                    let a = self.parse(&s[..i])?;
                    let b = self.parse(&s[i + 1..])?;
                    return match c {
                        '+' => Some(a + b),
                        '-' => Some(a - b),
                        '*' => Some(a * b),
                        '/' if b != 0. => Some(a / b),
                        _ => None,
                    };
                }
            }
        }
        if let Some(x) = inner("calc(").or_else(|| inner("(")) {
            return self.parse(x);
        }
        None
    }
    fn dim(self, x: &str) -> Dimension {
        if let Some(p) = pct(x) {
            return percent(p);
        }
        self.parse(x)
            .map(|p| length(p.max(0.)))
            .unwrap_or_else(auto)
    }
    fn space(self, x: &str) -> LengthPercentage {
        if let Some(p) = pct(x) {
            return percent(p);
        }
        length(self.px(x).max(0.))
    }
    fn margin(self, x: &str) -> LengthPercentageAuto {
        if x == "auto" {
            return auto();
        }
        if let Some(p) = pct(x) {
            return percent(p);
        }
        length(self.px(x))
    }
    fn inset(self, x: &str) -> LengthPercentageAuto {
        if x.is_empty() {
            auto()
        } else {
            self.margin(x)
        }
    }
    fn track(self, x: &str) -> TrackSizingFunction {
        let x = x.trim();
        if x == "auto" {
            return auto();
        }
        if x == "max-content" {
            return max_content();
        }
        if x == "min-content" {
            return min_content();
        }
        if let Some(p) = x.strip_suffix("fr") {
            return flex(p.parse::<f32>().unwrap_or(1.));
        }
        if let Some(m) = x.strip_prefix("minmax(").and_then(|v| v.strip_suffix(')')) {
            let p = parts(m, ',');
            if p.len() == 2 {
                let min: MinTrackSizingFunction = match p[0] {
                    "auto" => auto(),
                    "min-content" => min_content(),
                    v => length(self.px(v)),
                };
                let max: MaxTrackSizingFunction = if let Some(v) = p[1].strip_suffix("fr") {
                    fr(v.parse::<f32>().unwrap_or(1.))
                } else {
                    match p[1] {
                        "auto" => auto(),
                        "max-content" => max_content(),
                        v => length(self.px(v)),
                    }
                };
                return minmax(min, max);
            }
        }
        if let Some(p) = pct(x) {
            return percent(p);
        }
        self.parse(x)
            .map(|v| length(v.max(0.)))
            .unwrap_or_else(auto)
    }
    fn tracks(self, x: &str) -> Vec<GridTemplateComponent<String>> {
        parts(x, ' ')
            .into_iter()
            .filter(|p| *p != "none")
            .map(|t| {
                if let Some(r) = t.strip_prefix("repeat(").and_then(|s| s.strip_suffix(')')) {
                    if let Some((count, tracks)) = r.split_once(',') {
                        let kind = match count.trim() {
                            "auto-fit" => RepetitionCount::AutoFit,
                            "auto-fill" => RepetitionCount::AutoFill,
                            v => {
                                RepetitionCount::Count(v.parse::<u16>().unwrap_or(1).clamp(1, 512))
                            }
                        };
                        return repeat(
                            kind,
                            parts(tracks, ' ')
                                .into_iter()
                                .map(|s| self.track(s))
                                .collect(),
                        );
                    }
                }
                GridTemplateComponent::Single(self.track(t))
            })
            .collect()
    }
}

pub fn parts(s: &str, separator: char) -> Vec<&str> {
    let mut v = Vec::new();
    let mut depth = 0;
    let mut start = 0;
    for (i, c) in s.char_indices() {
        if c == '(' {
            depth += 1
        } else if c == ')' {
            depth -= 1
        } else if depth == 0 && c == separator {
            let piece = s[start..i].trim();
            if !piece.is_empty() {
                v.push(piece)
            }
            start = i + 1;
        }
    }
    if let Some(last) = s.get(start..).map(str::trim).filter(|x| !x.is_empty()) {
        v.push(last)
    }
    v
}
fn pct(s: &str) -> Option<f32> {
    Some(s.strip_suffix('%')?.parse::<f32>().ok()? / 100.)
}

pub fn font(n: &Node, mut inherited: Font, mut env: Env) -> Font {
    let p = &n.s;
    env.em = inherited.size;
    let f = &mut inherited;
    if let Some(size) = env.parse(p.prop("font-size")) {
        f.size = size.clamp(1., 160.);
    }
    env.em = f.size;
    let weight = p.prop("font-weight");
    f.weight = match weight {
        "bold" => 700,
        "normal" => 400,
        v => v.parse().unwrap_or(f.weight),
    }
    .clamp(100, 900);
    if let Some(x) = env.parse(p.prop("letter-spacing")) {
        f.spacing = x
    }
    let line = p.prop("line-height");
    if let Ok(v) = line.parse::<f32>() {
        f.line = v
    } else if let Some(v) = env.parse(line) {
        f.line = -v;
    }
    match p.prop("white-space") {
        "nowrap" | "pre" => f.wrap = false,
        "normal" | "pre-wrap" | "pre-line" => f.wrap = true,
        _ => (),
    }
    f.trim = p.prop("text-overflow") == "ellipsis";
    match p.prop("text-align") {
        "center" => f.align = Align::Center,
        "left" | "start" => f.align = Align::Left,
        "right" | "end" => f.align = Align::Right,
        _ => (),
    }
    if matches!(n.t.as_str(), "input" | "select") {
        f.wrap = false;
        if n.t == "select" {
            f.trim = true
        }
    }
    if n.kids.is_empty() && p.prop("justify-items") == "center" {
        f.align = Align::Center
    }
    inherited
}

fn item(x: &str) -> Option<AlignItems> {
    Some(match x {
        "start" | "flex-start" | "left" => AlignItems::Start,
        "end" | "right" | "flex-end" => AlignItems::End,
        "center" => AlignItems::Center,
        "stretch" => AlignItems::Stretch,
        "baseline" => AlignItems::Baseline,
        _ => return None,
    })
}
fn align(x: &str) -> Option<AlignContent> {
    Some(match x {
        "start" | "flex-start" | "left" => AlignContent::Start,
        "end" | "right" | "flex-end" => AlignContent::End,
        "center" => AlignContent::Center,
        "stretch" => AlignContent::Stretch,
        "space-between" => AlignContent::SpaceBetween,
        "space-evenly" => AlignContent::SpaceEvenly,
        "space-around" => AlignContent::SpaceAround,
        _ => return None,
    })
}
fn overflow(x: &str) -> Overflow {
    match x {
        "hidden" => Overflow::Hidden,
        "clip" => Overflow::Clip,
        "auto" | "scroll" => Overflow::Scroll,
        _ => Overflow::Visible,
    }
}
fn grid_line(a: &str) -> GridPlacement<String> {
    let a = a.trim();
    if let Some(v) = a.strip_prefix("span ") {
        return span(v.parse::<u16>().unwrap_or(1).clamp(1, 512));
    }
    line(a.parse::<i16>().unwrap_or_default().clamp(-512, 512))
}
fn grid_axis(a: &str) -> Line<GridPlacement<String>> {
    let (start, end) = a.split_once('/').unwrap_or((a, "auto"));
    Line {
        start: grid_line(start),
        end: grid_line(end),
    }
}

pub fn border(p: &Props, env: Env, key: &str) -> f32 {
    let mut x = p.prop(key);
    if x.is_empty() {
        x = p.prop("border-width")
    }
    if x.is_empty() {
        x = p.prop("border")
    }
    env.px(x.split_whitespace().next().unwrap_or_default())
}

pub fn layout(n: &Node, env: Env, parent: &str) -> Style {
    let p = &n.s;
    let v = env.vert();
    let mut a = Style {
        display: match p.prop("display") {
            "grid" | "inline-grid" => Display::Grid,
            "flex" | "inline-flex" => Display::Flex,
            "none" => Display::None,
            _ => Display::Block,
        },
        box_sizing: BoxSizing::BorderBox,
        size: Size {
            width: env.dim(p.prop("width")),
            height: v.dim(p.prop("height")),
        },
        min_size: Size {
            width: env.dim(p.prop("min-width")),
            height: v.dim(p.prop("min-height")),
        },
        max_size: Size {
            width: env.dim(p.prop("max-width")),
            height: v.dim(p.prop("max-height")),
        },
        aspect_ratio: p
            .prop("aspect-ratio")
            .split_once('/')
            .map(|(x, y)| env.px(x) / env.px(y).max(0.001))
            .or_else(|| p.prop("aspect-ratio").parse().ok())
            .filter(|v| *v > 0.),
        margin: Rect {
            top: env.margin(p.prop("margin-top")),
            right: env.margin(p.prop("margin-right")),
            bottom: env.margin(p.prop("margin-bottom")),
            left: env.margin(p.prop("margin-left")),
        },
        padding: Rect {
            top: env.space(p.prop("padding-top")),
            right: env.space(p.prop("padding-right")),
            bottom: env.space(p.prop("padding-bottom")),
            left: env.space(p.prop("padding-left")),
        },
        border: Rect {
            top: length(border(p, env, "border-top")),
            right: length(border(p, env, "border-right")),
            bottom: length(border(p, env, "border-bottom")),
            left: length(border(p, env, "border-left")),
        },
        gap: Size {
            width: env.space(p.prop("column-gap")),
            height: v.space(p.prop("row-gap")),
        },
        align_items: item(p.prop("align-items")),
        align_self: item(p.prop("align-self")),
        justify_items: item(p.prop("justify-items")),
        justify_self: item(p.prop("justify-self")),
        align_content: align(p.prop("align-content")),
        justify_content: align(p.prop("justify-content")),
        flex_direction: match p.prop("flex-direction") {
            "column" => FlexDirection::Column,
            "column-reverse" => FlexDirection::ColumnReverse,
            "row-reverse" => FlexDirection::RowReverse,
            _ => FlexDirection::Row,
        },
        flex_wrap: match p.prop("flex-wrap") {
            "wrap" => FlexWrap::Wrap,
            "wrap-reverse" => FlexWrap::WrapReverse,
            _ => FlexWrap::NoWrap,
        },
        flex_basis: env.dim(p.prop("flex-basis")),
        flex_grow: p.num("flex-grow", 0.),
        flex_shrink: p.num("flex-shrink", 1.),
        ..Default::default()
    };
    a.overflow.x = overflow(p.prop("overflow-x"));
    a.overflow.y = overflow(p.prop("overflow-y"));
    if p.prop("position") == "absolute" {
        a.position = Position::Absolute;
        a.inset = Rect {
            top: v.inset(p.prop("top")),
            right: env.inset(p.prop("right")),
            bottom: v.inset(p.prop("bottom")),
            left: env.inset(p.prop("left")),
        };
    } else if p.prop("position") == "relative" {
        a.inset = Rect {
            top: v.inset(p.prop("top")),
            right: env.inset(p.prop("right")),
            bottom: v.inset(p.prop("bottom")),
            left: env.inset(p.prop("left")),
        };
    }
    if a.display == Display::Grid {
        a.grid_template_columns = env.tracks(p.prop("grid-template-columns"));
        a.grid_template_rows = v.tracks(p.prop("grid-template-rows"));
        if p.prop("grid-auto-flow").starts_with("column") {
            a.grid_auto_flow = GridAutoFlow::Column
        }
        if p.contains_key("grid-auto-columns") {
            a.grid_auto_columns = parts(p.prop("grid-auto-columns"), ' ')
                .iter()
                .map(|x| env.track(x))
                .collect()
        }
        if p.contains_key("grid-auto-rows") {
            a.grid_auto_rows = parts(p.prop("grid-auto-rows"), ' ')
                .iter()
                .map(|x| v.track(x))
                .collect()
        }
    }
    if p.contains_key("grid-area") {
        let area: Vec<_> = p.prop("grid-area").split('/').map(grid_line).collect();
        if area.len() >= 2 {
            a.grid_row.start = area[0].clone();
            a.grid_column.start = area[1].clone();
            if area.len() >= 4 {
                a.grid_row.end = area[2].clone();
                a.grid_column.end = area[3].clone()
            }
        }
    }
    if p.contains_key("grid-column") {
        a.grid_column = grid_axis(p.prop("grid-column"))
    }
    if p.contains_key("grid-row") {
        a.grid_row = grid_axis(p.prop("grid-row"))
    }

    match n.t.as_str() {
        "img" | "svg" | "canvas" => {
            a.item_is_replaced = true;
            if n.src == "/soundwave-logo.svg" {
                a.aspect_ratio = Some(172. / 37.)
            } else if n.t == "img" && a.aspect_ratio.is_none() && p.prop("height").is_empty() {
                a.aspect_ratio = Some(1.)
            }
        }
        "button" | "select" | "input" | "textarea" => {
            if n.t == "button" {
                if a.align_items.is_none() {
                    a.align_items = Some(AlignItems::Center)
                }
                if a.justify_content.is_none()
                    && p.prop("text-align") != "left"
                    && p.prop("display") != "flex"
                {
                    a.justify_content = Some(JustifyContent::Center)
                }
            }
            if p.prop("width").is_empty()
                && !matches!(parent, "grid" | "inline-grid" | "flex" | "inline-flex")
                && a.position != Position::Absolute
            {
                a.item_is_replaced = true;
                a.max_size.width = percent(1_f32);
            }
            if n.t == "input" && matches!(n.kind.as_str(), "checkbox" | "radio") {
                if p.prop("width").is_empty() {
                    a.size.width = length(34_f32)
                }
                if p.prop("height").is_empty() {
                    a.size.height = length(20_f32)
                }
            }
        }
        _ => (),
    }
    if n.id == "query" {
        a.min_size.width = length(0_f32)
    }
    // Reserve space for the two access tabs inside nested auto-sized grids.
    if n.has("room-tabs") {
        a.size.height = length(44_f32)
    }
    if n.has("room-tab") {
        a.size.height = length(36_f32)
    }
    // In the search grid the negative side margins already extend a
    // stretched card over its parent's padding. Resolving calc(100% + 18px)
    // against the viewport would make every cover the width of the grid.
    if n.has("track-main") && a.display == Display::Grid {
        a.size.width = auto();
        a.min_size.width = length(0_f32);
        a.justify_self = Some(AlignItems::Stretch);
        a.grid_template_columns = env.tracks("minmax(0, 1fr)");
    }
    if n.has("shelf-card") {
        a.display = Display::Flex;
        a.flex_direction = FlexDirection::Column;
        a.align_items = Some(AlignItems::Stretch);
        a.justify_content = Some(JustifyContent::Start);
    }
    if n.t == "dialog" {
        a.position = Position::Relative;
        a.inset = Rect::auto();
        a.margin = Rect::zero();
        if p.prop("width").is_empty() {
            a.size.width = length(430f32.min(env.w - 20.))
        }
        if p.prop("overflow-y").is_empty() {
            a.overflow.y = Overflow::Scroll
        }
    }
    // With a single auto row taffy distributes a minimum height before
    // adding the grid padding. CSS border-box includes it in the minimum.
    if a.display == Display::Grid
        && p.prop("height").is_empty()
        && p.contains_key("min-height")
        && p.prop("grid-template-rows").is_empty()
    {
        if let Some(min) = v.parse(p.prop("min-height")) {
            a.min_size.height = length(
                (min - env.px(p.prop("padding-top")) - env.px(p.prop("padding-bottom"))).max(0.),
            );
        }
    }
    if n.has("feature-copy") {
        a.display = Display::Flex;
        a.flex_direction = FlexDirection::Column;
        a.align_items = Some(AlignItems::Start);
    }
    if n.id == "welcome" {
        a.grid_template_rows = vec![auto()];
    }
    if n.has("welcome-switch") {
        a.justify_content = Some(AlignContent::Center)
    }
    if p.prop("display") == "inline-flex"
        && parent == "grid"
        && p.prop("width").is_empty()
        && a.justify_self.is_none()
    {
        a.justify_self = Some(AlignItems::Start)
    }
    if n.t == "button" && a.display == Display::Block && !n.kids.is_empty() {
        a.display = Display::Flex;
    }
    a
}

pub fn child_env(env: Env, n: &Node, index: usize) -> Env {
    let p = &n.s;
    let mut width = env.parse(p.prop("width")).unwrap_or(env.parent);
    let mut height = env.vert().parse(p.prop("height")).unwrap_or(env.height);
    width -= env.px(p.prop("padding-left")) + env.px(p.prop("padding-right"));
    height -= env.px(p.prop("padding-top")) + env.px(p.prop("padding-bottom"));
    if p.contains_key("grid-template-columns") {
        let cols = parts(p.prop("grid-template-columns"), ' ');
        if cols.len() == 2 && cols[0].ends_with("px") {
            let left = env.px(cols[0]);
            width = if index % 2 == 0 {
                left
            } else {
                width - left - env.px(p.prop("column-gap"))
            };
        }
    }
    Env {
        parent: width.max(1.),
        height: height.max(1.),
        ..env
    }
}
