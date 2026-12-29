//! Keep the native title bar, resize handles, system menu and Windows Snap.
//! DWM only needs updating when the surface colour changes.
use super::{css::Get, draw::colour, scene::Scene};
use tao::{platform::windows::WindowExtWindows, window::Window};
use windows_sys::Win32::Graphics::Dwm::*;

pub(super) fn scale(width: u32, height: u32, dpi: f32, percent: u16) -> f32 {
    // Always leave room to reach the preferences and reduce the zoom again.
    let fit = (width as f32 / 400.).min(height as f32 / 310.);
    (dpi * (percent as f32 / 100.)).min(fit.max(dpi))
}

#[derive(Default)]
pub(super) struct Caption(Option<u32>);

pub(super) fn surface_colour(scene: &Scene) -> u32 {
    let ink = scene
        .items
        .get(1)
        .filter(|item| item.node.t == "body")
        .map(|item| colour(item.node.s.prop("background")))
        .filter(|ink| ink.a > 0.9)
        .unwrap_or_else(|| super::draw::rgb(0x090909));
    let channel = |n: f32| (n * 255.).round() as u32;
    channel(ink.r) | (channel(ink.g) << 8) | (channel(ink.b) << 16)
}

impl Caption {
    pub(super) fn sync(&mut self, window: &Window, scene: &Scene) {
        let colour = surface_colour(scene);
        if self.0 == Some(colour) {
            return;
        }
        let apply = |attr: i32, value: u32| {
            // Older Windows versions may support dark controls only.
            unsafe {
                DwmSetWindowAttribute(
                    window.hwnd() as _,
                    attr as _,
                    (&value as *const u32).cast(),
                    std::mem::size_of::<u32>() as _,
                );
            }
        };
        if self.0.is_none() {
            apply(DWMWA_USE_IMMERSIVE_DARK_MODE, 1);
            apply(DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE);
            apply(DWMWA_TEXT_COLOR, 0x00dedede);
        }
        apply(DWMWA_CAPTION_COLOR, colour);
        self.0 = Some(colour);
    }
}

#[test]
fn zoom_combines_screen_dpi_and_preference_once() {
    assert_eq!(scale(1920, 1080, 1.25, 120), 1.5);
    assert_eq!(scale(1920, 1080, 1.25, 80), 1.);
    assert_eq!(scale(2560, 1440, 1.5, 150), 2.25);
    for dpi in [1., 1.25, 1.5, 2.] {
        let scale = scale((480. * dpi) as u32, (360. * dpi) as u32, dpi, 150);
        assert!(480. * dpi / scale >= 400. && 360. * dpi / scale >= 309.9);
    }
}
