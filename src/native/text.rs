//! Text measurement and drawing share the same DirectWrite layout, including
//! variable Manrope weights, kerning, Cyrillic, caret offsets and fallback.
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use windows::{
    core::{w, Interface, Result},
    Win32::Graphics::DirectWrite::*,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Align {
    #[default]
    Left,
    Center,
    Right,
}

#[derive(Clone, Copy, Debug)]
pub struct Font {
    pub size: f32,
    pub weight: i32,
    pub spacing: f32,
    pub line: f32,
    pub wrap: bool,
    pub trim: bool,
    pub align: Align,
}
impl Default for Font {
    fn default() -> Self {
        Self {
            size: 14.,
            weight: 400,
            spacing: 0.,
            line: 1.45,
            wrap: true,
            trim: false,
            align: Align::Left,
        }
    }
}
impl Font {
    pub fn line_height(self) -> f32 {
        if self.line < 0. {
            -self.line
        } else {
            self.size * self.line
        }
    }
    fn id(self) -> (u32, i32, u32, u32, bool, bool, Align) {
        (
            self.size.to_bits(),
            self.weight,
            self.spacing.to_bits(),
            self.line.to_bits(),
            self.wrap,
            self.trim,
            self.align,
        )
    }
}

#[derive(Clone)]
pub struct Run {
    pub layout: IDWriteTextLayout,
    pub width: f32,
    pub height: f32,
    pub length: u32,
}

impl Run {
    pub fn char_at(&self, x: f32, y: f32) -> u32 {
        let mut m = DWRITE_HIT_TEST_METRICS::default();
        let mut trailing = Default::default();
        let mut inside = Default::default();
        let _ = unsafe {
            self.layout
                .HitTestPoint(x, y, &mut trailing, &mut inside, &mut m)
        };
        (m.textPosition + if trailing.as_bool() { m.length } else { 0 }).min(self.length)
    }
    pub fn caret(&self, pos: u32) -> (f32, f32) {
        let (mut x, mut y) = (0., 0.);
        let mut m = DWRITE_HIT_TEST_METRICS::default();
        let _ = unsafe {
            self.layout
                .HitTestTextPosition(pos.min(self.length), false, &mut x, &mut y, &mut m)
        };
        (x, y)
    }
    pub fn selection(&self, a: u32, b: u32) -> Vec<DWRITE_HIT_TEST_METRICS> {
        if a >= b {
            return Vec::new();
        }
        let mut total = 0;
        unsafe {
            let _ = self
                .layout
                .HitTestTextRange(a, b - a, 0., 0., None, &mut total);
            let mut out = vec![DWRITE_HIT_TEST_METRICS::default(); total.min(2048) as usize];
            let _ = self
                .layout
                .HitTestTextRange(a, b - a, 0., 0., Some(&mut out), &mut total);
            out
        }
    }
}

struct Face {
    loader: IDWriteInMemoryFontFileLoader,
    fonts: IDWriteFontCollection,
}
impl Face {
    fn load(f: &IDWriteFactory) -> Result<Self> {
        const FONT: &[u8] = include_bytes!("../assets/Manrope.ttf");
        unsafe {
            let newer = f.cast::<IDWriteFactory5>()?;
            let loader = newer.CreateInMemoryFontFileLoader()?;
            f.RegisterFontFileLoader(&loader)?;
            let build = (|| {
                let file = loader.CreateInMemoryFontFileReference(
                    f,
                    FONT.as_ptr().cast(),
                    FONT.len() as u32,
                    None,
                )?;
                let set = newer.CreateFontSetBuilder()?;
                set.AddFontFile(&file)?;
                let data = set.CreateFontSet()?;
                let fonts = newer
                    .CreateFontCollectionFromFontSet(&data)?
                    .cast::<IDWriteFontCollection>()?;
                Ok(Self {
                    loader: loader.clone(),
                    fonts,
                })
            })();
            if build.is_err() {
                let _ = f.UnregisterFontFileLoader(&loader);
            }
            build
        }
    }
}

pub struct Text {
    factory: IDWriteFactory,
    face: Option<Face>,
    cache: HashMap<u64, (u32, Run)>,
    formats: HashMap<(u32, i32), IDWriteTextFormat>,
    epoch: u32,
}

impl Drop for Text {
    fn drop(&mut self) {
        self.cache.clear();
        self.formats.clear();
        if let Some(face) = self.face.take() {
            drop(face.fonts);
            let _ = unsafe { self.factory.UnregisterFontFileLoader(&face.loader) };
        }
    }
}

impl Text {
    pub fn new() -> Result<Self> {
        let factory: IDWriteFactory = unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)? };
        let face = Face::load(&factory).ok();
        Ok(Self {
            factory,
            face,
            formats: HashMap::new(),
            cache: HashMap::new(),
            epoch: 0,
        })
    }
    pub fn begin(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        if self.cache.len() > 1050 {
            self.cache
                .retain(|_, (stamp, _)| self.epoch.wrapping_sub(*stamp) <= 1)
        }
        if self.cache.len() > 1950 {
            self.cache.clear()
        }
        if self.formats.len() > 128 {
            self.formats.clear()
        }
    }
    pub fn trim(&mut self) {
        self.cache.clear();
        self.formats.clear();
        self.cache.shrink_to_fit()
    }
    fn format(&mut self, f: Font) -> Result<IDWriteTextFormat> {
        let key = (f.size.to_bits(), f.weight);
        if let Some(hit) = self.formats.get(&key) {
            return Ok(hit.clone());
        }
        let (family, collection) = if let Some(custom) = self.face.as_ref() {
            (w!("Manrope"), Some(&custom.fonts))
        } else {
            (w!("Segoe UI"), None)
        };
        let base = unsafe {
            self.factory.CreateTextFormat(
                family,
                collection,
                DWRITE_FONT_WEIGHT(f.weight),
                DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                f.size.max(1.),
                w!("ru-ru"),
            )?
        };
        self.formats.insert(key, base.clone());
        Ok(base)
    }
    pub fn get(&mut self, source: &str, f: Font, width: f32, cacheable: bool) -> Option<Run> {
        let width = (width.clamp(1., 500000.) * 4.).round() / 4.;
        let mut h = DefaultHasher::new();
        source.hash(&mut h);
        f.id().hash(&mut h);
        width.to_bits().hash(&mut h);
        let key = h.finish();
        let store = cacheable && source.len() <= 1024;
        if store {
            if let Some(entry) = self.cache.get_mut(&key) {
                entry.0 = self.epoch;
                return Some(entry.1.clone());
            }
        }
        let run = self.layout(source, f, width).ok()?;
        if store && self.cache.len() < 2600 {
            self.cache.insert(key, (self.epoch, run.clone()));
        }
        Some(run)
    }
    fn layout(&mut self, s: &str, f: Font, width: f32) -> Result<Run> {
        let chars: Vec<_> = s.encode_utf16().collect();
        let count = chars.len() as u32;
        let format = self.format(f)?;
        let line = f.line_height().max(1.);
        let mut m = DWRITE_TEXT_METRICS::default();
        unsafe {
            let layout = self.factory.CreateTextLayout(
                &chars,
                &format,
                width,
                if f.wrap { 1_000_000. } else { line + 0.5 },
            )?;
            layout.SetWordWrapping(if f.wrap {
                DWRITE_WORD_WRAPPING_WRAP
            } else {
                DWRITE_WORD_WRAPPING_NO_WRAP
            })?;
            layout.SetLineSpacing(
                DWRITE_LINE_SPACING_METHOD_UNIFORM,
                line,
                (line + f.size * 0.71) * 0.5,
            )?;
            let range = DWRITE_TEXT_RANGE {
                startPosition: 0,
                length: count,
            };
            if let Ok(var) = layout.cast::<IDWriteTextLayout4>() {
                let axis = DWRITE_FONT_AXIS_VALUE {
                    axisTag: DWRITE_FONT_AXIS_TAG_WEIGHT,
                    value: f.weight as f32,
                };
                let _ = var.SetFontAxisValues(&[axis], range);
            }
            if f.spacing.abs() > 0.01 {
                if let Ok(styled) = layout.cast::<IDWriteTextLayout1>() {
                    let _ = styled.SetCharacterSpacing(0., f.spacing, 0., range);
                }
            }
            if f.trim && !f.wrap && width < 30000. {
                let trim = DWRITE_TRIMMING {
                    granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER,
                    ..Default::default()
                };
                if let Ok(sign) = self.factory.CreateEllipsisTrimmingSign(&format) {
                    let _ = layout.SetTrimming(&trim, &sign);
                }
            }
            let _ = layout.SetTextAlignment(match f.align {
                Align::Center => DWRITE_TEXT_ALIGNMENT_CENTER,
                Align::Right => DWRITE_TEXT_ALIGNMENT_TRAILING,
                _ => DWRITE_TEXT_ALIGNMENT_LEADING,
            });
            layout.GetMetrics(&mut m)?;
            Ok(Run {
                layout,
                width: m.widthIncludingTrailingWhitespace,
                height: m.height.max(line),
                length: count,
            })
        }
    }
    #[cfg(test)]
    pub fn check_font(&self) -> bool {
        self.face
            .as_ref()
            .is_some_and(|face| unsafe { face.fonts.GetFontFamilyCount() > 0 })
    }
}
