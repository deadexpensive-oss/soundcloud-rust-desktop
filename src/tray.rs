//! Windows notification area. The window stays alive, including its MediaPlayer.
//! No second event loop or polling. A missing shell must never strand a window.
use crate::desktop::AppEvent;
use std::cell::OnceCell;
use tao::{event_loop::EventLoopProxy, platform::windows::WindowExtWindows, window::Window};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    UI::{Shell::*, WindowsAndMessaging::*},
};

const CALLBACK: u32 = WM_APP + 0x531;
const ICON_ID: u32 = 1;
const KEY_SELECT: u32 = NIN_SELECT + 1;
const OPEN: usize = 1;
const QUIT: usize = 2;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Open,
    Menu(i32, i32),
    Recreate,
    Quit,
    Enabled(bool),
}

// The subclass runs on the one Tao window thread. Keep Rust pointers out of
// messages and the window's user data (already used by Tao).
thread_local! {
    static PROXY: OnceCell<EventLoopProxy<AppEvent>> = const { OnceCell::new() };
}

fn icon_action(w: WPARAM, l: LPARAM) -> Option<Action> {
    if (l as u32 >> 16) != ICON_ID {
        return None;
    }
    match l as u32 & 0xffff {
        NIN_SELECT | KEY_SELECT | WM_LBUTTONUP | WM_LBUTTONDBLCLK => Some(Action::Open),
        WM_CONTEXTMENU => Some(Action::Menu(w as i16 as i32, (w >> 16) as i16 as i32)),
        _ => None,
    }
}

unsafe extern "system" fn callback(
    hwnd: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    subclass: usize,
    restart: usize,
) -> LRESULT {
    let action = if msg == CALLBACK {
        let Some(action) = icon_action(w, l) else {
            return 0;
        };
        action
    } else if msg == restart as u32 {
        Action::Recreate
    } else {
        // SAFETY: this is the original HWND and the exact callback registered below.
        unsafe {
            if msg == WM_NCDESTROY {
                RemoveWindowSubclass(hwnd, Some(callback), subclass);
            }
            return DefSubclassProc(hwnd, msg, w, l);
        }
    };
    let _ = PROXY.try_with(|cell| {
        if let Some(proxy) = cell.get() {
            let _ = proxy.send_event(AppEvent::Tray(action));
        }
    });
    0
}

pub(crate) struct Tray {
    available: bool,
    enabled: bool,
    hidden: bool,
    resource: u16,
}

impl Tray {
    pub fn new(window: &Window, proxy: EventLoopProxy<AppEvent>) -> Self {
        // SAFETY: installed only on our top-level window on its owning thread.
        let available = unsafe {
            let restart = RegisterWindowMessageW(windows_sys::w!("TaskbarCreated"));
            restart != 0
                && PROXY.with(|slot| slot.set(proxy).is_ok())
                && SetWindowSubclass(
                    window.hwnd() as HWND,
                    Some(callback),
                    CALLBACK as usize,
                    restart as usize,
                ) != 0
        };
        Self {
            available,
            enabled: true,
            hidden: false,
            resource: 1,
        }
    }

    pub fn hidden(&self) -> bool {
        self.hidden
    }

    pub fn set_icon(&mut self, window: &Window, resource: u16) {
        self.resource = resource;
        if self.hidden && !self.notify(window, NIM_MODIFY) {
            self.restore(window);
        }
    }

    fn notify(&self, window: &Window, operation: u32) -> bool {
        let hwnd = window.hwnd() as HWND;
        let mut data = NOTIFYICONDATAW {
            cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: hwnd,
            uID: ICON_ID,
            ..Default::default()
        };
        // SAFETY: the icon comes from a bundled integer resource, not a path.
        // WM_GETICON returns a borrowed handle owned by the window.
        unsafe {
            if operation == NIM_DELETE {
                return Shell_NotifyIconW(NIM_DELETE, &data) != 0;
            }
            data.uCallbackMessage = CALLBACK;
            data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
            data.hIcon = LoadImageW(
                GetWindowLongPtrW(hwnd, GWLP_HINSTANCE) as _,
                self.resource as usize as _,
                IMAGE_ICON,
                GetSystemMetrics(SM_CXSMICON),
                GetSystemMetrics(SM_CYSMICON),
                LR_SHARED,
            ) as _;
            if data.hIcon.is_null() {
                data.hIcon = SendMessageW(hwnd, WM_GETICON, ICON_SMALL as _, 0) as _;
            }
            for (dest, c) in data.szTip.iter_mut().zip("soundwave".encode_utf16()) {
                *dest = c;
            }
            if data.hIcon.is_null() || Shell_NotifyIconW(operation, &data) == 0 {
                return false;
            }
            if operation == NIM_ADD {
                data.Anonymous.uVersion = NOTIFYICON_VERSION_4;
                if Shell_NotifyIconW(NIM_SETVERSION, &data) == 0 {
                    Shell_NotifyIconW(NIM_DELETE, &data);
                    return false;
                }
            }
        }
        true
    }

    pub fn remove(&mut self, window: &Window) {
        if self.hidden {
            self.hidden = false;
            self.notify(window, NIM_DELETE);
        }
    }

    pub fn restore(&mut self, window: &Window) {
        self.remove(window);
        window.set_visible(true);
        if window.is_minimized() {
            window.set_minimized(false);
        }
        window.set_focus();
    }

    /// Return true only if the close request was handled by the tray.
    pub fn hide(&mut self, window: &Window) -> bool {
        if self.hidden {
            return true;
        }
        if !self.enabled || !self.available || !self.notify(window, NIM_ADD) {
            return false;
        }
        self.hidden = true;
        window.set_visible(false);
        true
    }

    pub fn handle(&mut self, action: Action, window: &Window) -> bool {
        match action {
            Action::Enabled(value) => self.enabled = value,
            _ if !self.hidden => {}
            Action::Recreate => {
                if !self.notify(window, NIM_ADD) {
                    self.restore(window);
                }
            }
            Action::Menu(x, y) => match menu(window, x, y) {
                Some(action) => return self.handle(action, window),
                None => {}
            },
            Action::Open => self.restore(window),
            Action::Quit => return true,
        }
        false
    }
}

struct Popup(HMENU);

impl Drop for Popup {
    fn drop(&mut self) {
        // SAFETY: this menu is never attached to a window or shared.
        unsafe {
            DestroyMenu(self.0);
        }
    }
}

impl Popup {
    fn new() -> Option<Self> {
        // SAFETY: valid UTF-16 literals, private menu created on this thread.
        unsafe {
            let handle = CreatePopupMenu();
            if handle.is_null() {
                return None;
            }
            let popup = Self(handle);
            if AppendMenuW(
                handle,
                MF_STRING,
                OPEN,
                windows_sys::w!("Открыть soundwave"),
            ) == 0
                || AppendMenuW(handle, MF_SEPARATOR, 0, std::ptr::null()) == 0
                || AppendMenuW(handle, MF_STRING, QUIT, windows_sys::w!("Выйти")) == 0
            {
                return None;
            }
            SetMenuDefaultItem(handle, OPEN as u32, 0);
            Some(popup)
        }
    }

    fn selected(id: usize) -> Option<Action> {
        match id {
            OPEN => Some(Action::Open),
            QUIT => Some(Action::Quit),
            _ => None,
        }
    }
}

fn menu(window: &Window, x: i32, y: i32) -> Option<Action> {
    let hwnd = window.hwnd() as HWND;
    let Some(popup) = Popup::new() else {
        return Some(Action::Open);
    };
    // SAFETY: owned popup on the UI thread, synchronous selection and destruction.
    // Use return values, never accept arbitrary WM_COMMAND as an exit request.
    unsafe {
        let mut pos = POINT { x, y };
        if x == -1 && y == -1 {
            GetCursorPos(&mut pos);
        }
        SetForegroundWindow(hwnd);
        let selection = TrackPopupMenu(
            popup.0,
            TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
            pos.x,
            pos.y,
            0,
            hwnd,
            std::ptr::null(),
        );
        PostMessageW(hwnd, WM_NULL, 0, 0);
        Popup::selected(selection as usize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_mouse_keyboard_and_negative_monitor_coordinates() {
        let notify = |code| ((ICON_ID << 16) | code) as LPARAM;
        for id in [NIN_SELECT, KEY_SELECT, WM_LBUTTONUP, WM_LBUTTONDBLCLK] {
            assert_eq!(icon_action(0, notify(id)), Some(Action::Open));
        }
        let pos = ((-87i16 as u16 as usize) << 16) | (-123i16 as u16 as usize);
        assert_eq!(
            icon_action(pos, notify(WM_CONTEXTMENU)),
            Some(Action::Menu(-123, -87))
        );
        assert_eq!(icon_action(0, notify(WM_MOUSEMOVE)), None);
        assert_eq!(icon_action(0, NIN_SELECT as LPARAM), None);
    }

    #[test]
    fn native_menu_has_working_open_and_exit_ids_and_no_implicit_exit() {
        let popup = Popup::new().unwrap();
        // SAFETY: read back our own menu, without opening it on the desktop.
        unsafe {
            assert_eq!(GetMenuItemCount(popup.0), 3);
            for (position, title, action) in [
                (0, "Открыть soundwave", Action::Open),
                (2, "Выйти", Action::Quit),
            ] {
                let mut text = [0u16; 64];
                let count = GetMenuStringW(
                    popup.0,
                    position,
                    text.as_mut_ptr(),
                    text.len() as i32,
                    MF_BYPOSITION,
                );
                assert_eq!(String::from_utf16_lossy(&text[..count as usize]), title);
                let id = GetMenuItemID(popup.0, position as i32);
                assert_eq!(Popup::selected(id as usize), Some(action));
            }
        }
        assert_eq!(Popup::selected(0), None);
        assert_eq!(Popup::selected(usize::MAX), None);
    }

    #[test]
    #[ignore = "requires an interactive Windows shell"]
    fn native_tray_roundtrip() {
        use tao::{
            event_loop::EventLoopBuilder,
            platform::windows::EventLoopBuilderExtWindows,
            window::{Icon, WindowBuilder},
        };
        let event_loop = EventLoopBuilder::<AppEvent>::with_user_event()
            .with_any_thread(true)
            .build();
        let window = WindowBuilder::new()
            .with_visible(false)
            .with_window_icon(Icon::from_rgba(vec![255; 16 * 16 * 4], 16, 16).ok())
            .build(&event_loop)
            .unwrap();
        let mut tray = Tray::new(&window, event_loop.create_proxy());
        assert!(!tray.handle(Action::Quit, &window));
        assert!(tray.hide(&window));
        assert!(tray.hidden());
        assert!(tray.hide(&window));
        let icon = NOTIFYICONIDENTIFIER {
            cbSize: std::mem::size_of::<NOTIFYICONIDENTIFIER>() as u32,
            hWnd: window.hwnd() as HWND,
            uID: ICON_ID,
            ..Default::default()
        };
        let registered = || {
            let mut rect = windows_sys::Win32::Foundation::RECT::default();
            // SAFETY: the identifier refers to the test's own icon.
            unsafe { Shell_NotifyIconGetRect(&icon, &mut rect) >= 0 }
        };
        assert!(registered());
        assert!(tray.handle(Popup::selected(QUIT).unwrap(), &window));
        tray.remove(&window);
        assert!(!tray.hidden());
        assert!(!registered());
        assert!(!tray.handle(Action::Enabled(false), &window));
        assert!(!tray.hide(&window));
    }
}
