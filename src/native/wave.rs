//! Halftone field. Precompute 129 tiny premultiplied dot masks per DPI,
//! re-use one backing bitmap and only write cells which changed.
use super::{draw::Canvas, scene::Box2};
use windows::Win32::Graphics::Direct2D::ID2D1Bitmap;
#[derive(Default)]
pub struct Wave {
    w: usize,
    h: usize,
    step: usize,
    tone: Option<[u32; 3]>,
    pixels: Vec<u32>,
    prev: Vec<u8>,
    masks: Vec<u32>,
    bitmap: Option<ID2D1Bitmap>,
    phase: Option<f32>,
}
impl Wave {
    pub fn reset(&mut self) {
        *self = Self::default()
    }
    pub fn paint(
        &mut self,
        canvas: &Canvas,
        box_: Box2,
        seconds: f32,
        opacity: f32,
        ink: Option<super::draw::Ink>,
    ) {
        // The home banner and the station are mutually exclusive. Use one
        // field and one clock. Bound both axes together so dots stay round.
        let tone = ink.map(|c| [c.r, c.g, c.b].map(|v| (v.clamp(0., 1.) * 255.).round() as u32));
        let dpi = canvas
            .dpi
            .min(1.5)
            .min(1400. / box_.w.max(1.))
            .min(600. / box_.h.max(1.));
        // Use the same crest, spacing and motion as the overview card.
        let pitch = (box_.w / 78.).clamp(3., 5.);
        let step = (pitch * dpi).round().max(2.) as usize;
        let w = (box_.w * dpi) as usize / step * step;
        let h = (box_.h * dpi) as usize / step * step;
        if w < step || h < step {
            return;
        }
        let resize = self.w != w || self.h != h;
        if resize || self.step != step || self.tone != tone {
            self.w = w;
            self.h = h;
            self.step = step;
            self.tone = tone;
            self.pixels.resize(w * h, 0);
            self.prev.clear();
            self.prev.resize(w / step * (h / step), 255);
            self.masks.clear();
            if resize {
                self.bitmap = None;
            }
            self.phase = None;
            let center = (step as f32 - 1.) * 0.5;
            for n in 0..=128 {
                let t = n as f32 / 128.;
                let radius = step as f32 * 0.44 * t;
                // Fade towards white only at the brightest crests, keeping
                // the selected mood in the smaller dots along the edge.
                let [r, g, b] = tone
                    .unwrap_or([250; 3])
                    .map(|c| c + ((255 - c) as f32 * 0.88 * t.powi(5)) as u32);
                for y in 0..step {
                    for x in 0..step {
                        let coverage = radius + 0.5 - (x as f32 - center).hypot(y as f32 - center);
                        let a =
                            (255. * (radius * 2.).min(1.) * coverage.clamp(0., 1.)).round() as u32;
                        self.masks.push(
                            (a << 24) | (a * r / 255 << 16) | (a * g / 255 << 8) | (a * b / 255),
                        );
                    }
                }
            }
        }
        let phase = seconds * 0.78;
        if self.phase != Some(phase) {
            let mut cell = 0;
            let mut dirty = false;
            for left in (0..w).step_by(step) {
                let u = (left as f32 + step as f32 * 0.5) / w as f32;
                let angle = 7.6 * u - phase;
                let envelope = (std::f32::consts::PI * u).sin();
                let drift = 0.035 * (phase * 0.77 + u * 4.5).sin();
                let y0 = (0.5 + drift + (0.12 + 0.075 * envelope) * angle.sin()) * h as f32;
                let edge = (envelope * 2.45).min(1.);
                let half = h as f32
                    * (0.205 + 0.085 * envelope)
                    * (edge * (2. - edge)).sqrt()
                    * (1. + 0.18 * (angle * 2. + phase * 0.43).cos());
                let highlight = 0.29 * (1.48 * angle + phase * 0.93).sin();
                let strength = (0.35 + 0.81 * edge) * (0.87 + 0.13 * (angle * 1.7).cos());
                for top in (0..h).step_by(step) {
                    let center = top as f32 + step as f32 * 0.5;
                    let d = (center - y0) / half;
                    let level = if d.abs() >= 1. {
                        0
                    } else {
                        let light = 1. - (d - highlight) * (d - highlight) * 0.86;
                        (128. * (strength * (1. - d * d) * (0.63 + 0.37 * light)).min(1.)).round()
                            as u8
                    };
                    if self.prev[cell] != level {
                        self.prev[cell] = level;
                        dirty = true;
                        for row in 0..step {
                            let from = (level as usize * step + row) * step;
                            let offset = (top + row) * w + left;
                            self.pixels[offset..offset + step]
                                .copy_from_slice(&self.masks[from..from + step]);
                        }
                    }
                    cell += 1;
                }
            }
            if dirty || self.bitmap.is_none() {
                // Windows is little endian. A[31:24] + R G B is BGRA in memory.
                let bytes = unsafe {
                    std::slice::from_raw_parts(self.pixels.as_ptr().cast::<u8>(), w * h * 4)
                };
                if let Some(bmp) = self.bitmap.as_ref() {
                    if unsafe { bmp.CopyFromMemory(None, bytes.as_ptr().cast(), (w * 4) as u32) }
                        .is_err()
                    {
                        self.bitmap = None
                    }
                }
                if self.bitmap.is_none() {
                    self.bitmap = canvas.bitmap(w as u32, h as u32, bytes).ok()
                }
            }
            self.phase = Some(phase)
        }
        if let Some(bmp) = &self.bitmap {
            canvas.image(bmp, box_, 0., opacity, "fill", 0.)
        }
    }
}
