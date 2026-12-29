//! Public release metadata only. Never share the catalog's agent or its credentials.
use crate::catalog::agent_for;
use hyper_util::client::proxy::matcher::Matcher;
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use url::Url;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

const LATEST: &str =
    "https://api.github.com/repos/deadexpensive-oss/soundcloud-rust-desktop/releases/latest";
const DOWNLOADS: &str =
    "https://github.com/deadexpensive-oss/soundcloud-rust-desktop/releases/download";
const MAX_FILE: u64 = 64 * 1024 * 1024;
const USER_AGENT: &str = concat!("soundwave/", env!("CARGO_PKG_VERSION"));

#[derive(Deserialize)]
struct Metadata {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
    digest: Option<String>,
    browser_download_url: String,
}

#[derive(Debug, Clone)]
struct Download {
    name: String,
    url: String,
    size: u64,
    sha256: [u8; 32],
}

#[derive(Debug, Clone)]
pub(crate) struct Release {
    pub version: String,
    setup: Download,
    zip: Download,
}

impl Metadata {
    fn offer(self, current: &str) -> Option<Release> {
        let version = Version::parse(self.tag_name.strip_prefix('v')?).ok()?;
        if self.draft
            || self.prerelease
            || !version.pre.is_empty()
            || !version.build.is_empty()
            || version <= Version::parse(current).ok()?
        {
            return None;
        }
        let asset = |suffix: &str| {
            let name = format!("soundwave-{version}-{suffix}");
            let url = format!("{DOWNLOADS}/{}/{name}", self.tag_name);
            let mut matching = self.assets.iter().filter(|a| a.name == name);
            let a = matching.next()?;
            if matching.next().is_some()
                || a.state != "uploaded"
                || a.browser_download_url != url
                || !(1..=MAX_FILE).contains(&a.size)
            {
                return None;
            }
            let hash = a.digest.as_deref()?.strip_prefix("sha256:")?;
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            let mut sha256 = [0; 32];
            for (i, byte) in sha256.iter_mut().enumerate() {
                *byte = u8::from_str_radix(&hash[i * 2..i * 2 + 2], 16).ok()?;
            }
            Some(Download {
                name,
                url,
                size: a.size,
                sha256,
            })
        };
        Some(Release {
            version: version.to_string(),
            setup: asset("Setup-x64.exe")?,
            zip: asset("Windows-x64.zip")?,
        })
    }
}

fn latest() -> Option<Metadata> {
    let mut response = agent_for(LATEST, &Matcher::from_system())
        .get(LATEST)
        .header("User-Agent", USER_AGENT)
        .header("Accept", "application/vnd.github+json")
        .config()
        .timeout_global(Some(Duration::from_secs(8)))
        .build()
        .call()
        .ok()?;
    if response.status() != 200 {
        return None;
    }
    response
        .body_mut()
        .with_config()
        .limit(512 * 1024)
        .read_json()
        .ok()
}

pub(super) fn check() -> Option<Release> {
    latest()?.offer(env!("CARGO_PKG_VERSION"))
}

fn asset_redirect(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none()
        && matches!(
            url.host_str(),
            Some(
                "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
                    | "github-releases.githubusercontent.com"
            )
        ))
    .then_some(url)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Failure {
    Network,
    Integrity,
    Disk,
    Launch,
    Cancelled,
}

impl Download {
    fn fetch(
        &self,
        dir: &Path,
        mut sent: impl FnMut(u64) -> Result<(), Failure>,
    ) -> Result<File, Failure> {
        sent(0)?;
        let proxy = Matcher::from_system();
        let get = |url: &str| {
            agent_for(url, &proxy)
                .get(url)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "application/octet-stream")
                .config()
                .timeout_global(Some(Duration::from_secs(120)))
                .timeout_connect(Some(Duration::from_secs(10)))
                .timeout_recv_body(Some(Duration::from_secs(20)))
                .build()
                .call()
                .map_err(|_| Failure::Network)
        };
        // The agent never follows redirects itself. Allow only GitHub's HTTPS asset service.
        let mut response = get(&self.url)?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .and_then(asset_redirect)
                .ok_or(Failure::Integrity)?;
            sent(0)?;
            response = get(location.as_str())?;
        }
        if response.status() != 200 {
            return Err(Failure::Network);
        }
        self.store(dir, response.body_mut().as_reader(), sent)
    }

    fn store(
        &self,
        dir: &Path,
        mut source: impl Read,
        mut sent: impl FnMut(u64) -> Result<(), Failure>,
    ) -> Result<File, Failure> {
        let path = dir.join(&self.name);
        let mut out = OpenOptions::new()
            .create_new(true)
            .write(true)
            .share_mode(0)
            .open(&path)
            .map_err(|_| Failure::Disk)?;
        let mut received = 0;
        let mut buf = [0u8; 32 * 1024];
        loop {
            let count = source.read(&mut buf).map_err(|_| Failure::Network)?;
            if count == 0 {
                break;
            }
            received += count as u64;
            if received > self.size {
                return Err(Failure::Integrity);
            }
            out.write_all(&buf[..count]).map_err(|_| Failure::Disk)?;
            sent(received)?;
        }
        if received != self.size {
            return Err(Failure::Network);
        }
        drop(out);
        // Re-read and hash the actual file under a read-only sharing lock, kept until launch.
        let mut file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(path)
            .map_err(|_| Failure::Disk)?;
        let mut hash = Sha256::new();
        let bytes =
            io::copy(&mut (&mut file).take(self.size + 1), &mut hash).map_err(|_| Failure::Disk)?;
        if bytes != self.size || hash.finalize()[..] != self.sha256 {
            return Err(Failure::Integrity);
        }
        Ok(file)
    }
}

impl Release {
    pub fn size(&self) -> u64 {
        self.setup.size + self.zip.size
    }

    pub fn download(
        &self,
        root: &Path,
        cancelled: &AtomicBool,
        mut progress: impl FnMut(u8),
    ) -> Result<Package, Failure> {
        let mut package = Package::create(root, self)?;
        let mut done = 0;
        let mut last = 0;
        for item in [&self.setup, &self.zip] {
            let file = item.fetch(&package.dir, |received| {
                if cancelled.load(Ordering::Relaxed) {
                    return Err(Failure::Cancelled);
                }
                let percent = ((done + received) * 100 / self.size()).min(99) as u8;
                if percent > last {
                    last = percent;
                    progress(percent);
                }
                Ok(())
            })?;
            package.locks.push(file);
            done += item.size;
        }
        Ok(package)
    }
}

#[derive(Debug)]
pub(crate) struct Package {
    dir: PathBuf,
    setup: PathBuf,
    zip: PathBuf,
    locks: Vec<File>,
    launched: bool,
}

impl Package {
    fn create(root: &Path, release: &Release) -> Result<Self, Failure> {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).map_err(|_| Failure::Disk)?;
        let random = u128::from_le_bytes(bytes);
        let dir = root.join(format!("stage-{random:032x}"));
        fs::create_dir_all(root)
            .and_then(|_| fs::create_dir(&dir))
            .map_err(|_| Failure::Disk)?;
        Ok(Self {
            setup: dir.join(&release.setup.name),
            zip: dir.join(&release.zip.name),
            dir,
            locks: Vec::with_capacity(2),
            launched: false,
        })
    }

    pub fn launch(mut self) -> Result<(), Failure> {
        let exe = std::env::current_exe().map_err(|_| Failure::Launch)?;
        let dir = exe.parent().ok_or(Failure::Launch)?;
        let mut directory = std::ffi::OsString::from("/DIR=");
        directory.push(dir);
        std::process::Command::new(&self.setup)
            .current_dir(&self.dir)
            .args([
                "/SOUNDWAVEUPDATE=1",
                "/SILENT",
                "/SP-",
                "/NORESTART",
                "/NOCLOSEAPPLICATIONS",
                "/NORESTARTAPPLICATIONS",
            ])
            .arg(directory)
            .spawn()
            .map_err(|_| Failure::Launch)?;
        self.launched = true;
        Ok(())
    }
}

impl Drop for Package {
    fn drop(&mut self) {
        if !self.launched {
            self.locks.clear();
            let _ = fs::remove_file(&self.setup);
            let _ = fs::remove_file(&self.zip);
            let _ = fs::remove_dir(&self.dir);
        }
    }
}

// Remove only our own past staging files. Never follow junctions or delete a directory tree.
pub(super) fn clean_stale(root: &Path) {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_prefix("stage-")) else {
            continue;
        };
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_dir()
            || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || !meta
                .modified()
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > Duration::from_secs(3600))
        {
            continue;
        }
        let Ok(files) = fs::read_dir(entry.path()) else {
            continue;
        };
        for file in files.flatten() {
            let name = file.file_name();
            let Some(name) = name.to_str().and_then(|n| n.strip_prefix("soundwave-")) else {
                continue;
            };
            if name
                .strip_suffix("-Setup-x64.exe")
                .or_else(|| name.strip_suffix("-Windows-x64.zip"))
                .is_some_and(|v| Version::parse(v).is_ok())
            {
                let _ = fs::remove_file(file.path());
            }
        }
        let _ = fs::remove_dir(entry.path());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metadata(version: &str) -> Metadata {
        let assets = ["Setup-x64.exe", "Windows-x64.zip"].map(|suffix| {
            let name = format!("soundwave-{version}-{suffix}");
            Asset {
                browser_download_url: format!("{DOWNLOADS}/v{version}/{name}"),
                name,
                state: "uploaded".into(),
                size: 3,
                digest: Some(format!("sha256:{:x}", Sha256::digest(b"abc"))),
            }
        });
        Metadata {
            tag_name: format!("v{version}"),
            draft: false,
            prerelease: false,
            assets: assets.into(),
        }
    }

    #[test]
    fn offers_only_newer_complete_stable_versions() {
        let current = "0.12.9";
        assert_eq!(
            metadata("0.12.10").offer(current).unwrap().version,
            "0.12.10"
        );
        for bad in [
            "0.12.8",
            current,
            "0.2.99",
            "0.13.00",
            "1.0",
            "1.0.0-beta",
            "1.0.0+build",
            "../1.0.0",
        ] {
            assert!(metadata(bad).offer(current).is_none());
        }
        for edit in [
            (|m: &mut Metadata| m.draft = true) as fn(&mut Metadata),
            |m| m.prerelease = true,
            |m| m.tag_name = "0.13.0".into(),
            |m| m.assets.truncate(1),
            |m| m.assets[0].browser_download_url.push_str("?bogus"),
            |m| m.assets[1].browser_download_url = "https://example.org/other.zip".into(),
            |m| m.assets[0].name.push_str(".tmp"),
            |m| m.assets[0].state = "open".into(),
            |m| m.assets[0].digest = None,
            |m| m.assets[1].digest = Some("sha256:0".into()),
            |m| m.assets[0].digest = Some(format!("sha256:{}", "+1".repeat(32))),
            |m| m.assets[1].size = MAX_FILE + 1,
            |m| m.assets[0].size = 0,
            |m| m.assets.push(metadata("0.13.0").assets.remove(0)),
        ] {
            let mut release = metadata("0.13.0");
            edit(&mut release);
            assert!(release.offer(current).is_none());
        }
    }

    #[test]
    fn redirects_must_go_directly_to_github_asset_hosts() {
        assert!(
            asset_redirect("https://release-assets.githubusercontent.com/path?token=a").is_some()
        );
        for url in [
            "http://objects.githubusercontent.com/path",
            "https://example.org/path",
            "https://objects.githubusercontent.com.example.org/path",
            "https://user@release-assets.githubusercontent.com/path",
            "https://objects.githubusercontent.com:8080/path",
            "file:///C:/test",
            "/relative",
        ] {
            assert!(asset_redirect(url).is_none());
        }
    }

    #[test]
    fn verifies_bytes_and_removes_failed_and_unlaunched_packages() {
        let release = metadata("1.0.0").offer("0.12.9").unwrap();
        let temp = std::env::temp_dir();
        for (contents, expected) in [
            (&b"ab"[..], Some(Failure::Network)),
            (&b"abcd"[..], Some(Failure::Integrity)),
            (&b"abd"[..], Some(Failure::Integrity)),
            (&b"abc"[..], None),
        ] {
            let package = Package::create(&temp, &release).unwrap();
            let path = package.dir.clone();
            let verified = release.setup.store(&package.dir, contents, |_| Ok(()));
            if let Some(reason) = expected {
                assert_eq!(verified.unwrap_err(), reason);
            } else {
                let lock = verified.unwrap();
                assert!(OpenOptions::new().write(true).open(&package.setup).is_err());
                assert!(fs::remove_file(&package.setup).is_err());
                drop(lock);
            }
            drop(package);
            assert!(!path.exists());
        }
    }

    #[test]
    fn cancelled_transfer_stops_before_opening_a_connection() {
        let release = metadata("1.0.0").offer("0.12.9").unwrap();
        let cancelled = AtomicBool::new(true);
        let result = release.download(&std::env::temp_dir(), &cancelled, |_| {
            panic!("unexpected progress")
        });
        assert_eq!(result.unwrap_err(), Failure::Cancelled);
    }

    #[test]
    #[ignore = "Downloads the public GitHub release for validation, never launches it"]
    fn github_download_smoke() {
        let release = latest()
            .expect("public release metadata")
            .offer("0.0.0")
            .expect("Windows release");
        let mut last = 0;
        let package = release
            .download(&std::env::temp_dir(), &AtomicBool::new(false), |p| {
                assert!(p > last && p < 100);
                last = p;
            })
            .expect("two verified release files");
        assert_eq!(last, 99);
        assert_eq!(package.locks.len(), 2);
        assert_eq!(
            fs::metadata(&package.setup).unwrap().len(),
            release.setup.size
        );
        assert_eq!(fs::metadata(&package.zip).unwrap().len(), release.zip.size);
        let dir = package.dir.clone();
        drop(package);
        assert!(!dir.exists());
    }
}
