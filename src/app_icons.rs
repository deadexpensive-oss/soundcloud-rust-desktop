//! Packaged Windows icons. Each future variant needs a numbered ICON in
//! windows.rc and one entry here with that resource ID and the same .ico bytes.
//! Never load a file, URL or native identifier chosen by the NativeUi.
use serde::Deserialize;
use tao::{
    dpi::PhysicalSize,
    platform::windows::{IconExtWindows, WindowExtWindows},
    window::{Icon, Window},
};

struct Choice {
    name: &'static str,
    label: &'static str,
    resource: u16,
    preview: Option<&'static [u8]>,
}

const CHOICES: &[Choice] = &[Choice {
    name: "classic",
    label: "Классика",
    resource: 1,
    preview: None,
}];

pub fn count() -> usize {
    CHOICES.len()
}

pub fn list() -> Vec<u8> {
    let names: Vec<_> = CHOICES.iter().map(|item| (item.name, item.label)).collect();
    serde_json::to_vec(&names).expect("static icon list")
}

pub fn preview(path: &str) -> Option<&'static [u8]> {
    let id = path.strip_prefix("/app-icons/")?.strip_suffix(".ico")?;
    CHOICES.iter().find(|item| item.name == id)?.preview
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command<'a> {
    icon: &'a str,
    token: &'a str,
}

pub fn parse(body: &str, window_token: &str, entitled: impl Fn() -> bool) -> Option<u16> {
    if body.len() > 200 {
        return None;
    }
    let command = serde_json::from_str::<Command<'_>>(body).ok()?;
    if command.token != window_token {
        return None;
    }
    let choice = CHOICES.iter().find(|item| item.name == command.icon)?;
    (choice.resource == 1 || entitled()).then_some(choice.resource)
}

pub fn set(window: &Window, resource: u16) {
    let size = |n| Icon::from_resource(resource, Some(PhysicalSize::new(n, n)));
    if let (Ok(small), Ok(large)) = (size(32), size(64)) {
        window.set_window_icon(Some(small));
        window.set_taskbar_icon(Some(large));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_listed_icons_can_be_selected() {
        let message =
            |name: &str| serde_json::json!({"icon":name,"token":"this-window"}).to_string();
        assert_eq!(parse(&message("classic"), "this-window", || false), Some(1));
        assert!(parse(&message("classic"), "other", || true).is_none());
        for value in ["../file.ico", "https://example.test/a.ico", "1", ""] {
            assert!(parse(&message(value), "this-window", || true).is_none());
        }
        let mut keys = std::collections::BTreeSet::new();
        let mut ids = std::collections::BTreeSet::new();
        for choice in CHOICES {
            assert!(keys.insert(choice.name) && ids.insert(choice.resource));
            if choice.resource != 1 {
                assert!(parse(&message(choice.name), "this-window", || false).is_none());
                assert_eq!(
                    parse(&message(choice.name), "this-window", || true),
                    Some(choice.resource)
                );
                assert!(choice.preview.is_some());
            }
        }
        assert!(preview("/app-icons/../../key.ico").is_none());
    }
}
