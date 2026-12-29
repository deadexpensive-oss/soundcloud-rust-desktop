//! Clipboard, colour chooser and file picker. Scripts cannot
//! provide file paths. The OS picker and a 5 MiB read limit bound imports.
use serde_json::Value;
use std::{ffi::OsString, io::Read, os::windows::ffi::OsStringExt, path::PathBuf, ptr};
use windows_sys::Win32::{
    Foundation::{GlobalFree, HWND},
    System::{DataExchange::*, Memory::*},
    UI::Controls::Dialogs::*,
};
const LIMIT: usize = 5 * 1024 * 1024;
const UNICODE: u32 = 13;

struct Open;
impl Drop for Open {
    fn drop(&mut self) {
        unsafe {
            CloseClipboard();
        }
    }
}

pub fn copy(owner: isize, s: &str) -> bool {
    if s.len() > LIMIT {
        return false;
    }
    let text: Vec<_> = s.encode_utf16().chain([0]).collect();
    // Moveable buffer changes ownership only on successful SetClipboardData.
    unsafe {
        if OpenClipboard(owner as HWND) == 0 {
            return false;
        }
        let _open = Open;
        let memory = GlobalAlloc(GMEM_MOVEABLE, text.len() * 2);
        if memory.is_null() {
            return false;
        }
        let dest = GlobalLock(memory).cast::<u16>();
        if !dest.is_null() {
            ptr::copy_nonoverlapping(text.as_ptr(), dest, text.len());
            GlobalUnlock(memory);
            if EmptyClipboard() != 0 && !SetClipboardData(UNICODE, memory).is_null() {
                return true;
            }
        }
        GlobalFree(memory);
        false
    }
}

pub fn paste(owner: isize) -> String {
    unsafe {
        if OpenClipboard(owner as HWND) == 0 {
            return String::new();
        }
        let _open = Open;
        let h = GetClipboardData(UNICODE);
        if h.is_null() {
            return String::new();
        }
        let n = GlobalSize(h) / 2;
        if n == 0 || n > LIMIT + 16 {
            return String::new();
        }
        let p = GlobalLock(h).cast::<u16>();
        if p.is_null() {
            return String::new();
        }
        let v = std::slice::from_raw_parts(p, n);
        let s = String::from_utf16_lossy(&v[..v.iter().position(|&u| u == 0).unwrap_or(n)]);
        GlobalUnlock(h);
        s
    }
}

pub fn cyrillic(b: &[u8]) -> Option<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn MultiByteToWideChar(
            code: u32,
            flags: u32,
            p: *const u8,
            n: i32,
            d: *mut u16,
            size: i32,
        ) -> i32;
    }
    if b.is_empty() {
        return Some(String::new());
    }
    let mut out = vec![0u16; b.len()];
    let n = unsafe {
        MultiByteToWideChar(
            1251,
            0,
            b.as_ptr(),
            b.len() as i32,
            out.as_mut_ptr(),
            out.len() as i32,
        )
    };
    (n > 0).then(|| String::from_utf16_lossy(&out[..n as usize]))
}

pub enum Choice {
    Cancel,
    File(String, Vec<u8>),
    Unreadable,
}

pub fn choose(owner: isize, desc: String) -> Choice {
    let Ok(v) = serde_json::from_str::<Value>(&desc) else {
        return Choice::Cancel;
    };
    let owner = owner as HWND;
    match v["type"].as_str().unwrap_or_default() {
        "file" => pick(owner).unwrap_or(Choice::Unreadable),
        _ => Choice::Cancel,
    }
}

fn pick(owner: HWND) -> Option<Choice> {
    let filter: Vec<_> =
        "Плейлисты и списки треков\0*.txt;*.csv;*.m3u;*.m3u8;*.json;*.tsv\0Все файлы\0*.*\0\0"
            .encode_utf16()
            .collect();
    let mut path = vec![0u16; 32768];
    unsafe {
        let mut open = std::mem::zeroed::<OPENFILENAMEW>();
        open.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as _;
        open.hwndOwner = owner;
        open.lpstrFilter = filter.as_ptr();
        open.lpstrFile = path.as_mut_ptr();
        open.nMaxFile = path.len() as u32;
        open.Flags = OFN_FILEMUSTEXIST
            | OFN_PATHMUSTEXIST
            | OFN_NOCHANGEDIR
            | OFN_EXPLORER
            | OFN_DONTADDTORECENT;
        if GetOpenFileNameW(&mut open) == 0 {
            return (CommDlgExtendedError() == 0).then_some(Choice::Cancel);
        }
    }
    let p = PathBuf::from(OsString::from_wide(
        &path[..path.iter().position(|&u| u == 0)?],
    ));
    let mut b = Vec::new();
    let file = std::fs::File::open(&p).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    file.take(LIMIT as u64 + 1).read_to_end(&mut b).ok()?;
    Some(Choice::File(
        p.file_name()?.to_string_lossy().into_owned(),
        b,
    ))
}
