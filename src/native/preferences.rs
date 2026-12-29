//! Native preferences. Only the application's presentation and playback
//! preferences can be imported. Account credentials stay in their Windows vault.
use crate::account::replace_file;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

type Settings = BTreeMap<String, String>;
const LIMIT: usize = 1024 * 1024;
const IMPORTED: &str = "soundwave.webview-import.v1";
const STORE: &str = "WebView2/EBWebView/Default/Local Storage/leveldb";
const ORIGIN: &[u8] = b"_http://player.localhost\0";

pub(super) struct Saved {
    pub data: String,
    pub dirty: bool,
    pub deferred: bool,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid local preferences")
}

fn read_file(path: &Path, max: usize) -> io::Result<Vec<u8>> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() || info.len() > max as u64 {
        return Err(invalid());
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    fs::File::open(path)?
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(invalid());
    }
    Ok(bytes)
}

fn read_map(path: &Path) -> io::Result<Settings> {
    serde_json::from_slice(&read_file(path, LIMIT)?).map_err(|_| invalid())
}

fn backup(path: &Path) -> PathBuf {
    path.with_extension("json.bak")
}

pub(super) fn open(path: &Path) -> Saved {
    if path.as_os_str().is_empty() {
        return Saved {
            data: "{}".into(),
            dirty: false,
            deferred: false,
        };
    }
    let mut dirty = false;
    let mut deferred = false;
    let mut prefs = match read_map(path) {
        Ok(data) => data,
        Err(e) => {
            deferred = !matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::InvalidData
            );
            match read_map(&backup(path)) {
                Ok(data) => {
                    dirty = true;
                    data
                }
                Err(e) => {
                    deferred |= !matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::InvalidData
                    );
                    Settings::new()
                }
            }
        }
    };
    if !prefs.contains_key(IMPORTED) && !deferred {
        if let Some(dir) = path.parent().map(|p| p.join(STORE)).filter(|p| p.is_dir()) {
            // A damaged or locked old profile must never prevent startup.
            if let Some(legacy) = std::panic::catch_unwind(|| legacy_settings(&dir))
                .ok()
                .flatten()
            {
                let mut candidate = prefs.clone();
                for (k, v) in legacy {
                    candidate.entry(k).or_insert(v);
                }
                candidate.insert(IMPORTED.into(), "1".into());
                if serde_json::to_vec(&candidate).is_ok_and(|s| s.len() <= LIMIT) {
                    prefs = candidate;
                    dirty = true;
                }
            }
        }
    }
    Saved {
        data: serde_json::to_string(&prefs).expect("string map"),
        dirty,
        deferred,
    }
}

// A lock or antivirus scan may make a file temporarily unreadable. Never
// replace the unseen settings with a fresh map of startup defaults.
pub(super) fn store(path: &Path, data: &str, deferred: bool) -> io::Result<()> {
    if data.len() > LIMIT {
        return Err(invalid());
    }
    let merged;
    let value = if deferred {
        let mut previous = match read_map(path) {
            Ok(m) => m,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::InvalidData
                ) =>
            {
                read_map(&backup(path))?
            }
            Err(e) => return Err(e),
        };
        let latest: Settings = serde_json::from_str(data).map_err(|_| invalid())?;
        for (k, v) in latest {
            previous.entry(k).or_insert(v);
        }
        merged = serde_json::to_string(&previous)?;
        if merged.len() > LIMIT {
            return Err(invalid());
        }
        merged.as_str()
    } else {
        data
    };
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    replace_file(path, value.as_bytes())?;
    // The backup is always a completed native snapshot, never the contents
    // of an unreadable primary file. No login or chat vault is copied.
    let _ = replace_file(&backup(path), value.as_bytes());
    Ok(())
}

fn chromium_text(bytes: &[u8]) -> Option<String> {
    match bytes.split_first()? {
        (1, tail) if tail.is_ascii() => String::from_utf8(tail.to_vec()).ok(),
        (0, tail) if tail.len() % 2 == 0 => String::from_utf16(
            &tail
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect::<Vec<_>>(),
        )
        .ok(),
        _ => None,
    }
}

fn transition(data: &Value) -> Option<Value> {
    let seconds = data["seconds"].as_f64()?;
    let curve = data["curve"].as_str()?;
    if (seconds == 0. || (0.5..=12.).contains(&seconds))
        && (seconds * 10.).fract() == 0.
        && matches!(curve, "linear" | "smooth" | "energy")
    {
        Some(json!({"seconds":seconds,"curve":curve}))
    } else {
        None
    }
}

fn clean(key: &str, value: &str) -> Option<String> {
    let scoped = |base: &str| {
        key.strip_prefix(base).is_some_and(|s| {
            (1..=80).contains(&s.len())
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        })
    };
    let ok = match key {
        "soundwave-holiday-theme" => matches!(value, "on" | "off"),
        "soundwave-returning-listener" => value == "1",
        "soundcloud-volume" | "soundwave-volume-before-mute" => {
            value.parse::<u8>().is_ok_and(|v| v <= 100)
        }
        "soundcloud-playback-modes" => {
            let m: Value = serde_json::from_str(value).ok()?;
            let repeat = m["repeat"].as_str()?;
            if !matches!(repeat, "off" | "all" | "one") {
                return None;
            }
            return Some(json!({"shuffle":m["shuffle"].as_bool()?,"repeat":repeat}).to_string());
        }
        "soundcloud-discord-settings" => {
            // The WebView edition had only these two fields. Never import
            // an image URL or arbitrary text from a browser storage file.
            let d: Value = serde_json::from_str(value).ok()?;
            let id = d["id"]
                .as_str()
                .filter(|s| {
                    (17..=20).contains(&s.len())
                        && !s.starts_with('0')
                        && s.bytes().all(|c| c.is_ascii_digit())
                })
                .unwrap_or("");
            return Some(json!({"enabled":d["enabled"].as_bool()?,"id":id}).to_string());
        }
        "soundwave-mix-v1" => {
            let m: Value = serde_json::from_str(value).ok()?;
            let defaults = transition(&m["defaults"])?;
            let seconds = defaults["seconds"].as_f64()?;
            if seconds == 0. || seconds.fract() != 0. {
                return None;
            }
            let mut pairs = BTreeMap::new();
            if let Some(map) = m["pairs"].as_object() {
                for (name, t) in map.iter().take(200) {
                    let track = |s: &str| {
                        (1..=20).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit())
                    };
                    if name
                        .split_once('>')
                        .is_some_and(|(a, b)| track(a) && track(b))
                    {
                        if let Some(item) = transition(t) {
                            pairs.insert(name, item);
                        }
                    }
                }
            }
            return Some(json!({"enabled":m["enabled"]==true,"preload":m["preload"]!=false,"defaults":defaults,"pairs":pairs}).to_string());
        }
        _ if scoped("soundwave.palette.v1.") => {
            matches!(value, "classic" | "iris" | "lagoon" | "sunset")
        }
        _ if scoped("soundwave.progress.v1.") => {
            matches!(value, "classic" | "edge" | "steps" | "panel")
        }
        _ if scoped("soundwave.icon.v1.") => {
            (1..=32).contains(&value.len())
                && value
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        }
        _ => false,
    };
    ok.then(|| value.to_owned())
}

// Open only a bounded in-memory copy of this player's WebView store. LevelDB
// may recover its log or rotate manifests while opening; none of those writes
// may reach the original directory. Use live entries, not byte scanning, so
// deleted or superseded preferences cannot be resurrected.
fn legacy_settings(dir: &Path) -> Option<Settings> {
    use rusty_leveldb::{in_memory, LdbIterator, DB};
    let mut opt = in_memory();
    opt.create_if_missing = false;
    opt.paranoid_checks = true;
    opt.block_cache_capacity_bytes = 256 * 1024;
    opt.max_open_files = 96;
    let root = Path::new("sw-local-storage-snapshot");
    let current = read_file(&dir.join("CURRENT"), 128).ok()?;
    let numbers = |s: &str| (1..=20).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit());
    let name = std::str::from_utf8(&current)
        .ok()?
        .trim_end_matches(['\n', '\r']);
    if !numbers(name.strip_prefix("MANIFEST-")?) {
        return None;
    }
    let mut available = 8 * LIMIT;
    let mut copy = |file: &str| -> Option<()> {
        let data = read_file(&dir.join(file), available).ok()?;
        available -= data.len();
        let mut dest = opt.env.open_writable_file(&root.join(file)).ok()?;
        dest.write_all(&data).ok()?;
        dest.flush().ok()
    };
    copy("CURRENT")?;
    copy(name)?;
    for (count, item) in fs::read_dir(dir).ok()?.enumerate() {
        if count >= 128 {
            return None;
        }
        let filename = item.ok()?.file_name();
        let Some(file) = filename.to_str() else {
            continue;
        };
        if file
            .rsplit_once('.')
            .is_some_and(|(n, ext)| numbers(n) && matches!(ext, "log" | "ldb" | "sst"))
        {
            copy(file)?;
        }
    }
    if read_file(&dir.join("CURRENT"), 128).ok()? != current {
        return None;
    }
    let mut db = DB::open(root, opt).ok()?;
    let mut iter = db.new_iter().ok()?;
    iter.seek(ORIGIN);
    let mut prefs = Settings::new();
    for _ in 0..1024 {
        let Some((key, value)) = iter.current() else {
            break;
        };
        let Some(raw) = key.strip_prefix(ORIGIN) else {
            break;
        };
        if raw.len() <= 256 && value.len() <= 64 * 1024 {
            if let (Some(k), Some(v)) = (chromium_text(raw), chromium_text(&value)) {
                if let Some(allowed) = clean(&k, &v) {
                    prefs.insert(k, allowed);
                }
            }
        }
        if !iter.advance() {
            break;
        }
    }
    Some(prefs)
}

#[cfg(test)]
mod upgrade {
    use super::*;
    use rusty_leveldb::{in_memory, DB};
    use std::os::windows::fs::OpenOptionsExt;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new(tag: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("sw-pref-test-{tag}-{}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            // Only files in the newly created fixture.
            let folder = self.0.join(STORE);
            for p in [&folder, &self.0] {
                if let Ok(files) = fs::read_dir(p) {
                    for entry in files.flatten() {
                        if entry.file_type().is_ok_and(|f| f.is_file()) {
                            let _ = fs::remove_file(entry.path());
                        }
                    }
                }
            }
            for p in folder.ancestors().take_while(|p| p.starts_with(&self.0)) {
                let _ = fs::remove_dir(p);
            }
        }
    }
    #[test]
    fn native_preferences_import_once_preserve_newer_choices_and_keep_legacy_intact() {
        let fixture = Fixture::new("migration");
        let store_dir = fixture.0.join(STORE);
        fs::create_dir_all(&store_dir).unwrap();
        let path = fixture.0.join("native-ui-v1.json");
        let env = in_memory();
        let local = Path::new("sample-localstorage");
        let mut db = DB::open(local, env.clone()).unwrap();
        let k = |key: &str| [ORIGIN, b"\x01", key.as_bytes()].concat();
        let wide = |s: &str| {
            std::iter::once(0u8)
                .chain(s.encode_utf16().flat_map(u16::to_le_bytes))
                .collect::<Vec<_>>()
        };
        let mut set = |key: &str, value: &str| {
            db.put(&k(key), &[b"\x01", value.as_bytes()].concat())
                .unwrap()
        };
        set("soundwave.palette.v1.jules", "iris");
        set("soundwave.palette.v1.jules", "lagoon");
        set("soundwave.palette.v1.mike", "sunset");
        set("soundwave.palette.v1.ignored", "iris");
        set("soundwave.palette.v1.extra", "not-a-palette");
        set("soundwave-holiday-theme", "on");
        set("soundcloud-volume", "87");
        set(
            "soundcloud-discord-settings",
            r#"{"id":"123456789012345678","enabled":false,"token":"discard"}"#,
        );
        set(
            "soundcloud-playback-modes",
            r#"{"shuffle":true,"repeat":"all","extra":123}"#,
        );
        set("token", "discard");
        set(
            "soundwave-mix-v1",
            r#"{"enabled":true,"defaults":{"seconds":3,"curve":"energy"},"pairs":{"3>5":{"seconds":0.5,"curve":"linear"},"bad":{"seconds":9,"curve":"linear"}}}"#,
        );
        db.delete(&k("soundwave.palette.v1.ignored")).unwrap();
        db.put(
            &[ORIGIN, &wide("soundwave.progress.v1.jules")].concat(),
            &wide("panel"),
        )
        .unwrap();
        db.put(
            b"_https://example.invalid\0\x01soundwave-holiday-theme",
            b"\x01off",
        )
        .unwrap();
        db.flush().unwrap();
        db.close().unwrap();
        drop(db);
        let mut orig = Vec::new();
        for child in env.env.children(local).unwrap() {
            let mut data = Vec::new();
            env.env
                .open_sequential_file(&local.join(&child))
                .unwrap()
                .read_to_end(&mut data)
                .unwrap();
            fs::write(store_dir.join(&child), &data).unwrap();
            orig.push((child, data));
        }
        fs::write(
            &path,
            br#"{"soundwave.palette.v1.mike":"classic","soundcloud-volume":"7"}"#,
        )
        .unwrap();
        let saved = open(&path);
        assert!(saved.dirty && !saved.deferred);
        assert!(!saved.data.contains("discard"));
        let prefs: Settings = serde_json::from_str(&saved.data).unwrap();
        assert_eq!(prefs["soundwave.palette.v1.jules"], "lagoon");
        assert_eq!(prefs["soundwave.palette.v1.mike"], "classic");
        assert_eq!(prefs["soundwave.progress.v1.jules"], "panel");
        assert_eq!(prefs["soundcloud-volume"], "7");
        assert_eq!(prefs["soundwave-holiday-theme"], "on");
        assert!(
            !prefs.contains_key("soundwave.palette.v1.ignored")
                && !prefs.contains_key("soundwave.palette.v1.extra")
        );
        assert!(!prefs["soundwave-mix-v1"].contains("bad"));
        assert!(!prefs["soundcloud-playback-modes"].contains("extra"));
        store(&path, &saved.data, false).unwrap();
        let mut changed = prefs.clone();
        changed.remove("soundwave-holiday-theme");
        store(&path, &serde_json::to_string(&changed).unwrap(), false).unwrap();
        let again = open(&path);
        assert!(!again.dirty && !again.data.contains("holiday"));
        assert_eq!(fs::read_dir(&store_dir).unwrap().count(), orig.len());
        for (name, bytes) in orig {
            assert_eq!(fs::read(store_dir.join(name)).unwrap(), bytes);
        }
    }
    #[test]
    fn native_preferences_recover_broken_main_and_avoid_locked_write() {
        let fixture = Fixture::new("backup");
        let path = fixture.0.join("native-ui-v1.json");
        let data = r#"{"soundcloud-volume":"31","soundwave.palette.v1.u":"sunset"}"#;
        store(&path, data, false).unwrap();
        let exclusive = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let during = open(&path);
        assert!(during.deferred);
        assert!(store(&path, "{}", true).is_err());
        drop(exclusive);
        assert_eq!(open(&path).data, data);
        fs::write(&path, b"{").unwrap();
        let restored = open(&path);
        assert!(restored.dirty && !restored.deferred);
        assert_eq!(restored.data, data);
        store(&path, &restored.data, false).unwrap();
        assert!(!open(&path).dirty);
    }
}
