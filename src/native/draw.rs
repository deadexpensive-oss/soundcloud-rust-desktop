//! Direct2D device resources. The same painter is used by the window and
//! by the in-memory offscreen regression tests.
use super::{css::parts, scene::Box2, text::Run};
use windows::{
    core::{Interface, Result},
    Win32::{
        Foundation::HWND,
        Graphics::{
            Direct2D::{Common::*, *},
            Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
        },
    },
};
use windows_numerics::{Matrix3x2, Vector2};

pub type Ink = D2D1_COLOR_F;
pub fn point(x: f32, y: f32) -> Vector2 {
    Vector2 { X: x, Y: y }
}
pub fn rgb(c: u32) -> Ink {
    Ink {
        r: ((c >> 16) & 255) as f32 / 255.,
        g: ((c >> 8) & 255) as f32 / 255.,
        b: (c & 255) as f32 / 255.,
        a: 1.,
    }
}
pub fn fade(c: Ink, f: f32) -> Ink {
    Ink {
        a: c.a * f.clamp(0., 1.),
        ..c
    }
}
pub fn colour(s: &str) -> Ink {
    let s = s.trim();
    if let Some(hex) = s.strip_prefix('#') {
        let c = u32::from_str_radix(hex, 16).unwrap_or_default();
        return match hex.len() {
            3 | 4 => {
                let x = if hex.len() == 4 { c >> 4 } else { c };
                let b = rgb(((x & 0xf00) << 8 | (x & 0xf0) << 4 | x & 0xf) * 17);
                if hex.len() == 4 {
                    fade(b, (c & 15) as f32 / 15.)
                } else {
                    b
                }
            }
            8 => fade(rgb(c >> 8), (c & 255) as f32 / 255.),
            _ => rgb(c),
        };
    }
    if s.starts_with("rgb") {
        let mut p = s
            .split([' ', ',', '(', ')', '/'])
            .filter_map(|x| x.parse::<f32>().ok());
        return Ink {
            r: p.next().unwrap_or_default() / 255.,
            g: p.next().unwrap_or_default() / 255.,
            b: p.next().unwrap_or_default() / 255.,
            a: p.next().unwrap_or(1.),
        };
    }
    match s {
        "black" => rgb(0),
        "white" | "currentColor" => rgb(0xffffff),
        _ => Ink::default(),
    }
}
pub fn tint(s: &str, ink: Ink) -> Ink {
    if s == "currentColor" || s == "inherit" {
        ink
    } else {
        colour(s)
    }
}
pub fn area(r: Box2) -> D2D_RECT_F {
    D2D_RECT_F {
        left: r.x,
        top: r.y,
        right: r.right(),
        bottom: r.bottom(),
    }
}
fn round(r: Box2, radius: f32) -> D2D1_ROUNDED_RECT {
    let radius = radius.min(r.w * 0.5).min(r.h * 0.5).max(0.);
    D2D1_ROUNDED_RECT {
        rect: area(r),
        radiusX: radius,
        radiusY: radius,
    }
}
fn format(alpha: bool) -> D2D1_PIXEL_FORMAT {
    D2D1_PIXEL_FORMAT {
        format: DXGI_FORMAT_B8G8R8A8_UNORM,
        alphaMode: if alpha {
            D2D1_ALPHA_MODE_PREMULTIPLIED
        } else {
            D2D1_ALPHA_MODE_IGNORE
        },
    }
}
pub struct Canvas {
    pub target: ID2D1RenderTarget,
    brush: ID2D1SolidColorBrush,
    pub dpi: f32,
}
impl Canvas {
    pub fn window(hwnd: isize, w: u32, h: u32, scale: f32) -> Result<Self> {
        unsafe {
            let factory: ID2D1Factory = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)?;
            let prop = D2D1_RENDER_TARGET_PROPERTIES {
                pixelFormat: format(false),
                dpiX: 96. * scale,
                dpiY: 96. * scale,
                ..Default::default()
            };
            let window = D2D1_HWND_RENDER_TARGET_PROPERTIES {
                hwnd: HWND(hwnd as _),
                pixelSize: D2D_SIZE_U {
                    width: w.max(1),
                    height: h.max(1),
                },
                // The event loop already paces animations. Waiting for another
                // refresh in EndDraw blocks keyboard and mouse dispatch.
                presentOptions: D2D1_PRESENT_OPTIONS(
                    D2D1_PRESENT_OPTIONS_RETAIN_CONTENTS.0 | D2D1_PRESENT_OPTIONS_IMMEDIATELY.0,
                ),
            };
            let target = factory.CreateHwndRenderTarget(&prop, &window)?;
            Self::new(target.cast()?, scale)
        }
    }
    fn new(target: ID2D1RenderTarget, dpi: f32) -> Result<Self> {
        unsafe {
            target.SetDpi(96. * dpi, 96. * dpi);
            target.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
            let brush = target.CreateSolidColorBrush(&rgb(0), None)?;
            Ok(Self { target, brush, dpi })
        }
    }
    pub fn resize(&mut self, w: u32, h: u32, dpi: f32) -> Result<()> {
        unsafe {
            self.target
                .cast::<ID2D1HwndRenderTarget>()?
                .Resize(&D2D_SIZE_U {
                    width: w.max(1),
                    height: h.max(1),
                })?;
            self.dpi = dpi;
            self.target.SetDpi(96. * dpi, 96. * dpi);
            Ok(())
        }
    }
    #[cfg(test)]
    pub fn memory(
        w: u32,
        h: u32,
        dpi: f32,
    ) -> Result<(Self, windows::Win32::Graphics::Imaging::IWICBitmap)> {
        use windows::Win32::{Graphics::Imaging::*, System::Com::*};
        unsafe {
            let imaging: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
            let bitmap =
                imaging.CreateBitmap(w, h, &GUID_WICPixelFormat32bppPBGRA, WICBitmapCacheOnLoad)?;
            let factory: ID2D1Factory = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)?;
            let p = D2D1_RENDER_TARGET_PROPERTIES {
                r#type: D2D1_RENDER_TARGET_TYPE_SOFTWARE,
                pixelFormat: format(true),
                ..Default::default()
            };
            let target = factory.CreateWicBitmapRenderTarget(&bitmap, &p)?;
            Ok((Self::new(target, dpi)?, bitmap))
        }
    }
    pub fn begin(&self, clear: bool) {
        unsafe {
            self.target.BeginDraw();
            if clear {
                self.target.Clear(Some(&rgb(0x090909)))
            }
        }
    }
    pub fn end(&self) -> Result<()> {
        unsafe { self.target.EndDraw(None, None) }
    }
    pub fn clip(&self, r: Box2) {
        unsafe {
            self.target
                .PushAxisAlignedClip(&area(r), D2D1_ANTIALIAS_MODE_ALIASED)
        }
    }
    pub fn pop(&self) {
        unsafe { self.target.PopAxisAlignedClip() }
    }
    fn solid(&self, c: Ink) -> &ID2D1SolidColorBrush {
        unsafe { self.brush.SetColor(&c) }
        &self.brush
    }
    pub fn fill(&self, r: Box2, radius: f32, c: Ink) {
        if c.a < 0.001 || !r.visible() {
            return;
        }
        unsafe {
            if radius < 0.2 {
                self.target.FillRectangle(&area(r), self.solid(c))
            } else {
                self.target
                    .FillRoundedRectangle(&round(r, radius), self.solid(c))
            }
        }
    }
    pub fn stroke(&self, r: Box2, radius: f32, c: Ink, w: f32) {
        if w <= 0. || c.a < 0.001 || !r.visible() {
            return;
        }
        unsafe {
            self.target.DrawRoundedRectangle(
                &round(r.inset(w * 0.5), radius - w * 0.5),
                self.solid(c),
                w,
                None,
            )
        }
    }
    pub fn line(&self, a: (f32, f32), b: (f32, f32), c: Ink, w: f32) {
        unsafe {
            self.target
                .DrawLine(point(a.0, a.1), point(b.0, b.1), self.solid(c), w, None)
        }
    }
    pub fn dot(&self, x: f32, y: f32, radius: f32, c: Ink) {
        self.ellipse(x, y, radius, radius, c);
    }
    pub fn ellipse(&self, x: f32, y: f32, rx: f32, ry: f32, c: Ink) {
        if rx <= 0. || ry <= 0. || c.a <= 0. {
            return;
        }
        unsafe {
            self.target.FillEllipse(
                &D2D1_ELLIPSE {
                    point: point(x, y),
                    radiusX: rx,
                    radiusY: ry,
                },
                self.solid(c),
            )
        }
    }
    pub fn text(&self, run: &Run, x: f32, y: f32, c: Ink) {
        if c.a < 0.001 {
            return;
        }
        unsafe {
            self.target.DrawTextLayout(
                point(x, y),
                &run.layout,
                self.solid(c),
                D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
            )
        }
    }
    pub fn gradient_text(&self, run: &Run, x: f32, y: f32, colors: &[Ink], offset: f32) {
        let p = D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES {
            startPoint: point(x + offset, y),
            endPoint: point(x + offset + run.width.max(1.), y + 4.),
        };
        unsafe {
            if let Ok(b) = self
                .stops(colors)
                .and_then(|s| self.target.CreateLinearGradientBrush(&p, None, &s))
            {
                b.SetTransform(&Matrix3x2::identity());
                self.target.DrawTextLayout(
                    point(x, y),
                    &run.layout,
                    &b,
                    D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
                )
            }
        }
    }
    fn stops(&self, colors: &[Ink]) -> Result<ID2D1GradientStopCollection> {
        let stops: Vec<_> = colors
            .iter()
            .enumerate()
            .map(|(i, c)| D2D1_GRADIENT_STOP {
                position: i as f32 / (colors.len() - 1).max(1) as f32,
                color: *c,
            })
            .collect();
        unsafe {
            self.target
                .CreateGradientStopCollection(&stops, D2D1_GAMMA_2_2, D2D1_EXTEND_MODE_CLAMP)
        }
    }
    pub fn gradient(&self, r: Box2, radius: f32, colors: &[Ink], angle: f32) {
        if colors.len() < 2 || !r.visible() {
            return;
        }
        let (s, c) = angle.to_radians().sin_cos();
        let k = (s.abs() * r.w + c.abs() * r.h) * 0.5;
        let p = D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES {
            startPoint: point(r.cx() - s * k, r.cy() + c * k),
            endPoint: point(r.cx() + s * k, r.cy() - c * k),
        };
        unsafe {
            if let Ok(brush) = self
                .stops(colors)
                .and_then(|stops| self.target.CreateLinearGradientBrush(&p, None, &stops))
            {
                self.target.FillRoundedRectangle(&round(r, radius), &brush)
            }
        }
    }
    pub fn glow(&self, r: Box2, colors: &[Ink]) {
        if !r.visible() || colors.len() < 2 {
            return;
        }
        let p = D2D1_RADIAL_GRADIENT_BRUSH_PROPERTIES {
            center: point(r.cx(), r.cy()),
            gradientOriginOffset: point(0., 0.),
            radiusX: r.w * 0.5,
            radiusY: r.h * 0.5,
        };
        unsafe {
            if let Ok(brush) = self
                .stops(colors)
                .and_then(|stops| self.target.CreateRadialGradientBrush(&p, None, &stops))
            {
                self.target.FillRectangle(&area(r), &brush)
            }
        }
    }
    pub fn background(&self, r: Box2, radius: f32, s: &str, ink: Ink, opacity: f32) {
        if s.is_empty() || matches!(s, "none" | "transparent") {
            return;
        }
        if s.contains("gradient(") {
            for layer in parts(s, ',').iter().rev() {
                let Some((kind, options)) = layer.split_once('(') else {
                    self.fill(r, radius, fade(tint(layer, ink), opacity));
                    continue;
                };
                let mut angle = 180.;
                let mut colors = Vec::new();
                for stop in parts(options.trim_end_matches(')'), ',') {
                    if let Some(v) = stop.strip_suffix("deg") {
                        angle = v.parse().unwrap_or(90.);
                        continue;
                    }
                    if stop.starts_with("to ") {
                        angle = match stop {
                            "to right" => 90.,
                            "to left" => 270.,
                            "to top" => 0.,
                            _ => 180.,
                        };
                        continue;
                    }
                    if stop.starts_with("ellipse") || stop.starts_with("circle") {
                        continue;
                    }
                    let color = parts(stop, ' ').into_iter().next().unwrap_or_default();
                    colors.push(fade(tint(color, ink), opacity))
                }
                if kind.contains("radial") {
                    self.glow(r, &colors)
                } else {
                    self.gradient(r, radius, &colors, angle)
                }
            }
        } else {
            self.fill(r, radius, fade(tint(s, ink), opacity))
        }
    }
    pub fn bitmap(&self, width: u32, height: u32, bytes: &[u8]) -> Result<ID2D1Bitmap> {
        assert_eq!(width as usize * height as usize * 4, bytes.len());
        let properties = D2D1_BITMAP_PROPERTIES {
            pixelFormat: format(true),
            dpiX: 96.,
            dpiY: 96.,
        };
        unsafe {
            self.target.CreateBitmap(
                D2D_SIZE_U { width, height },
                Some(bytes.as_ptr().cast()),
                width * 4,
                &properties,
            )
        }
    }
    pub fn image(
        &self,
        bmp: &ID2D1Bitmap,
        target: Box2,
        radius: f32,
        alpha: f32,
        mode: &str,
        angle: f32,
    ) {
        if !target.visible() {
            return;
        }
        let src = unsafe { bmp.GetSize() };
        let mut r = target;
        let mut sw = src.width;
        let mut sh = src.height;
        if mode == "contain" {
            let scale = (r.w / sw).min(r.h / sh);
            r = Box2::new(
                r.cx() - sw * scale * 0.5,
                r.cy() - sh * scale * 0.5,
                sw * scale,
                sh * scale,
            )
        } else if mode == "cover" {
            let scale = (r.w / sw).max(r.h / sh);
            sw = r.w / scale;
            sh = r.h / scale;
        }
        let src = Box2::new((src.width - sw) * 0.5, (src.height - sh) * 0.5, sw, sh);
        unsafe {
            if angle != 0. {
                self.target
                    .SetTransform(&Matrix3x2::rotation_around(angle, point(r.cx(), r.cy())))
            }
            if radius > 0.1 {
                if let Ok(brush) = self.target.CreateBitmapBrush(bmp, None, None) {
                    let sx = r.w / sw;
                    let sy = r.h / sh;
                    brush.SetOpacity(alpha);
                    brush.SetTransform(&Matrix3x2 {
                        M11: sx,
                        M22: sy,
                        M31: r.x - src.x * sx,
                        M32: r.y - src.y * sy,
                        ..Matrix3x2::identity()
                    });
                    self.target.FillRoundedRectangle(&round(r, radius), &brush);
                }
            } else {
                self.target.DrawBitmap(
                    bmp,
                    Some(&area(r)),
                    alpha,
                    D2D1_BITMAP_INTERPOLATION_MODE_LINEAR,
                    Some(&area(src)),
                );
            }
            if angle != 0. {
                self.target.SetTransform(&Matrix3x2::identity())
            }
        }
    }
}
