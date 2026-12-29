use super::{
    draw::{Canvas, Ink},
    scene::Scene,
    NativeUi,
};
use crate::{
    catalog::Catalog,
    desktop::{AppEvent, RequestAsyncResponder},
};
use std::{
    collections::{HashMap, HashSet},
    io::Cursor,
    time::{Duration, Instant},
};
use tao::event_loop::EventLoopProxy;
use windows::Win32::Graphics::Direct2D::ID2D1Bitmap;

mod embedded {
    include!("generated/assets.rs");
}

pub struct Pixels {
    pub w: u32,
    pub h: u32,
    pub data: Vec<u8>,
}
impl Pixels {
    pub fn decode(bytes: &[u8], limit: u32) -> Option<Self> {
        if bytes.len() > 2 * 1024 * 1024 {
            return None;
        }
        let mut reader = image::ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .ok()?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(3072);
        limits.max_image_height = Some(3072);
        limits.max_alloc = Some(36 * 1024 * 1024);
        reader.limits(limits);
        let mut image = reader.decode().ok()?;
        if image.width().max(image.height()) > limit {
            image = image.thumbnail(limit, limit)
        }
        let w = image.width();
        let h = image.height();
        let mut data = image.into_rgba8().into_raw();
        for p in data.chunks_exact_mut(4) {
            p.swap(0, 2);
            if p[3] != 255 {
                for a in 0..3 {
                    p[a] = ((p[a] as u16 * p[3] as u16 + 127) / 255) as u8
                }
            }
        }
        Some(Self { w, h, data })
    }

    fn svg(source: &str, side: u32, tint: Option<Ink>) -> Option<Self> {
        use resvg::{tiny_skia, usvg};
        if source.len() > 1024 * 1024 {
            return None;
        }
        let c = tint.unwrap_or(super::draw::rgb(0xf2f2f2));
        let fg = format!(
            "#{:02x}{:02x}{:02x}",
            (c.r * 255.) as u8,
            (c.g * 255.) as u8,
            (c.b * 255.) as u8
        );
        let mut source = source.replace("currentColor", &fg);
        if !source.contains("xmlns=") {
            source = source.replacen("<svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"", 1)
        }
        // Only the stock vector files and inlined icons are passed here.
        // An SVG can never load an external file or a remote image.
        let mut options = usvg::Options::default();
        options.image_href_resolver.resolve_string = Box::new(|_, _| None);
        let tree = usvg::Tree::from_str(&source, &options).ok()?;
        let scale = side as f32 / tree.size().width().max(tree.size().height());
        let w = (tree.size().width() * scale).round().max(1.) as u32;
        let h = (tree.size().height() * scale).round().max(1.) as u32;
        let mut pix = tiny_skia::Pixmap::new(w, h)?;
        resvg::render(
            &tree,
            tiny_skia::Transform::from_scale(scale, scale),
            &mut pix.as_mut(),
        );
        let mut data = pix.take();
        for p in data.chunks_exact_mut(4) {
            if let Some(tint) = tint {
                p[0] = (p[3] as f32 * tint.b) as u8;
                p[1] = (p[3] as f32 * tint.g) as u8;
                p[2] = (p[3] as f32 * tint.r) as u8;
            } else {
                p.swap(0, 2)
            }
        }
        Some(Self { w, h, data })
    }
}
pub struct Loaded {
    pub source: String,
    pub pixels: Option<Pixels>,
}

struct Texture {
    bmp: ID2D1Bitmap,
    size: usize,
    seen: u64,
}
#[derive(Default)]
pub struct Images {
    map: HashMap<String, Texture>,
    waiting: HashSet<String>,
    negative: HashMap<String, Instant>,
    delivered: HashMap<u32, String>,
    stamp: u64,
    size: usize,
}

fn local(source: &str) -> bool {
    source.starts_with('/') && !source.starts_with("/artwork/")
}
fn preview_client(s: &str) -> Option<Pixels> {
    let u = crate::discord::custom_image_url(s)?;
    if !matches!(
        u.host_str()?,
        "i.imgur.com"
            | "i.postimg.cc"
            | "i.ibb.co"
            | "i.pinimg.com"
            | "cdn.discordapp.com"
            | "raw.githubusercontent.com"
    ) {
        return None;
    }
    let client = crate::catalog::agent_for(
        s,
        &hyper_util::client::proxy::matcher::Matcher::from_system(),
    );
    let mut res = client
        .get(s)
        .config()
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(7)))
        .build()
        .call()
        .ok()?;
    if res.status() != 200 {
        return None;
    }
    let data = res
        .body_mut()
        .with_config()
        .limit(2 * 1024 * 1024)
        .read_to_vec()
        .ok()?;
    Pixels::decode(&data, 220)
}

impl Images {
    pub fn tick(&mut self) {
        self.stamp = self.stamp.wrapping_add(1);
        if self.size > 10 * 1024 * 1024 || self.map.len() > 380 {
            let mut keys: Vec<_> = self.map.iter().map(|(s, x)| (x.seen, s.clone())).collect();
            keys.sort_unstable_by_key(|x| x.0);
            for (stamp, k) in keys {
                if self.size <= 7 * 1024 * 1024 && self.map.len() <= 280
                    || self.stamp.wrapping_sub(stamp) <= 1
                {
                    break;
                }
                if let Some(e) = self.map.remove(&k) {
                    self.size -= e.size;
                }
            }
        }
    }
    pub fn trim(&mut self) {
        let stamp = self.stamp;
        self.map
            .retain(|_, v| v.seen == stamp && v.size <= 256 * 1024);
        self.size = self.map.values().map(|e| e.size).sum();
    }
    pub fn reset(&mut self) {
        self.map.clear();
        self.size = 0
    }
    pub fn get(&mut self, key: &str) -> Option<ID2D1Bitmap> {
        let t = self.map.get_mut(key)?;
        t.seen = self.stamp;
        Some(t.bmp.clone())
    }
    fn put(&mut self, key: String, canvas: &Canvas, pixels: Pixels) -> Option<ID2D1Bitmap> {
        let bmp = canvas.bitmap(pixels.w, pixels.h, &pixels.data).ok()?;
        let size = pixels.data.len();
        if let Some(old) = self.map.insert(
            key,
            Texture {
                bmp: bmp.clone(),
                size,
                seen: self.stamp,
            },
        ) {
            self.size -= old.size
        }
        self.size += size;
        Some(bmp)
    }
    pub fn image(
        &mut self,
        canvas: &Canvas,
        source: &str,
        inline: &str,
        max: f32,
        tint: Option<Ink>,
    ) -> Option<ID2D1Bitmap> {
        if source.is_empty() && inline.is_empty() {
            return None;
        }
        if !source.is_empty() && !local(source) {
            return self.get(source);
        }
        let side = (max * canvas.dpi * 1.5).round().clamp(8., 640.) as u32;
        let rgb = tint.map(|c| [(c.r * 255.) as u8, (c.g * 255.) as u8, (c.b * 255.) as u8]);
        let key = format!("{source}{inline}@{side}{rgb:?}");
        if let Some(b) = self.get(&key) {
            return Some(b);
        }
        let pixels = if !inline.is_empty() {
            Pixels::svg(inline, side, tint)?
        } else {
            let bytes = embedded::asset(source).or_else(|| crate::app_icons::preview(source))?;
            if source.ends_with(".svg") {
                Pixels::svg(std::str::from_utf8(bytes).ok()?, side, tint)?
            } else {
                Pixels::decode(bytes, side)?
            }
        };
        self.put(key, canvas, pixels)
    }
    pub fn accept(&mut self, canvas: &Canvas, loaded: Loaded) {
        let key = loaded.source;
        if !self.waiting.remove(&key) {
            return;
        }
        if loaded
            .pixels
            .and_then(|p| self.put(key.clone(), canvas, p))
            .is_none()
        {
            if self.negative.len() > 256 {
                self.negative.clear()
            }
            self.negative
                .insert(key, Instant::now() + Duration::from_secs(30));
        }
    }
    // The existing two download workers run the decoder as well. Skip images
    // below the viewport; never queue more than eight at once.
    pub fn visible(
        &mut self,
        scene: &Scene,
        ui: &NativeUi,
        catalog: &Catalog,
        proxy: &EventLoopProxy<AppEvent>,
    ) {
        let now = Instant::now();
        self.negative.retain(|_, when| now < *when);
        self.delivered.retain(|id, _| {
            scene.ids.contains_key(id) || scene.preview.as_ref().is_some_and(|(p, _)| id == p)
        });
        let visible = scene.paint.iter().filter_map(|&i| {
            let item = &scene.items[i];
            if item.node.t != "img" || item.node.src.is_empty() || local(&item.node.src) {
                return None;
            }
            let side = (item.rect.w.max(item.rect.h) * 2.).clamp(128., 580.) as u32;
            Some((
                item.node.u,
                item.node.src.as_str(),
                side,
                item.node.id == "rpc-image",
            ))
        });
        let preview = scene
            .preview
            .iter()
            .map(|(id, s)| (*id, s.as_str(), 200, true));
        for (id, src, dim, rpc) in preview.chain(visible) {
            if self.waiting.contains(src) {
                continue;
            }
            let ok = self.map.contains_key(src);
            if ok || self.negative.contains_key(src) {
                if self.delivered.get(&id).is_none_or(|source| source != src) {
                    self.delivered.insert(id, src.to_owned());
                    ui.send("imageDone", (id, src, ok));
                }
                continue;
            }
            if self.waiting.len() >= 8 {
                continue;
            }
            let key = src.to_owned();
            self.waiting.insert(key.clone());
            let send = proxy.clone();
            let path = src
                .strip_prefix("/artwork/")
                .or_else(|| src.strip_prefix("https://"));
            if let Some(path) =
                path.filter(|p| p.starts_with("i1.sndcdn.com/") || p.starts_with("i2.sndcdn.com/"))
            {
                if let Ok(req) = http::Request::get(format!("/artwork/{path}")).body(Vec::new()) {
                    catalog.handle(
                        &req,
                        RequestAsyncResponder(Box::new(move |res| {
                            let pixels = if res.status().is_success() {
                                Pixels::decode(res.body(), dim)
                            } else {
                                None
                            };
                            let _ = send.send_event(AppEvent::Image(Loaded {
                                source: key,
                                pixels,
                            }));
                        })),
                    );
                    continue;
                }
            } else if rpc {
                let source = key.clone();
                if std::thread::Builder::new()
                    .name("image-preview".into())
                    .spawn(move || {
                        let pixels = preview_client(&source);
                        let _ = send.send_event(AppEvent::Image(Loaded { source, pixels }));
                    })
                    .is_ok()
                {
                    continue;
                }
            }
            let _ = proxy.send_event(AppEvent::Image(Loaded {
                source: key,
                pixels: None,
            }));
        }
    }
}
