use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    ptr::{null, null_mut},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;
use windows_sys::Win32::{
    Foundation::{LocalFree, ERROR_CANCELLED},
    Security::{
        Credentials::{
            CredUIPromptForCredentialsW, CREDUI_FLAGS_ALWAYS_SHOW_UI, CREDUI_FLAGS_DO_NOT_PERSIST,
            CREDUI_FLAGS_GENERIC_CREDENTIALS, CREDUI_INFOW,
        },
        Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    },
    UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
};
use zeroize::{Zeroize, Zeroizing};

pub const REDIRECT: &str = "http://127.0.0.1:8765/callback";
const CLIENT_ID_ENV: &str = "SOUNDCLOUD_CLIENT_ID";
const CLIENT_SECRET_ENV: &str = "SOUNDCLOUD_CLIENT_SECRET";

#[derive(Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub client_id: String,
    pub client_secret: Zeroizing<String>,
}

impl Credentials {
    pub fn configure(directory: &Path) -> io::Result<bool> {
        let caption = wide("soundwave · SoundCloud API");
        let message = wide(
            "Enter the application's Client ID as the user name and Client Secret as the password.",
        );
        let target = wide("soundwave");
        let info = CREDUI_INFOW {
            cbSize: std::mem::size_of::<CREDUI_INFOW>() as u32,
            hwndParent: null_mut(),
            pszMessageText: message.as_ptr(),
            pszCaptionText: caption.as_ptr(),
            hbmBanner: null_mut(),
        };
        let mut id = [0u16; 514];
        let mut secret = Zeroizing::new([0u16; 257]);
        // The buffers live through the synchronous dialog and are sized for the
        // maximum input accepted by the generic credential dialog.
        let status = unsafe {
            CredUIPromptForCredentialsW(
                &info,
                target.as_ptr(),
                null(),
                0,
                id.as_mut_ptr(),
                id.len() as u32,
                secret.as_mut_ptr(),
                secret.len() as u32,
                null_mut(),
                CREDUI_FLAGS_GENERIC_CREDENTIALS
                    | CREDUI_FLAGS_ALWAYS_SHOW_UI
                    | CREDUI_FLAGS_DO_NOT_PERSIST,
            )
        };
        if status == 0 {
            let credentials = Self {
                client_id: from_wide(&id),
                client_secret: Zeroizing::new(from_wide(&secret[..])),
            }
            .validated()
            .ok_or_else(|| io::Error::other("Enter both SoundCloud API credentials."));
            credentials
                .and_then(|credentials| credentials.save(directory))
                .map(|()| true)
        } else if status == ERROR_CANCELLED {
            Ok(false)
        } else {
            Err(io::Error::from_raw_os_error(status as i32))
        }
    }

    pub fn load(directory: &Path) -> Option<Self> {
        let client_id = std::env::var(CLIENT_ID_ENV).ok();
        let client_secret = std::env::var(CLIENT_SECRET_ENV).ok().map(Zeroizing::new);
        // Consume process overrides before launching any external browser.
        std::env::remove_var(CLIENT_ID_ENV);
        std::env::remove_var(CLIENT_SECRET_ENV);

        let from_environment =
            client_id
                .zip(client_secret)
                .and_then(|(client_id, client_secret)| {
                    Self {
                        client_id,
                        client_secret,
                    }
                    .validated()
                });
        from_environment.or_else(|| {
            let encrypted = fs::read(directory.join("api-credentials.dat")).ok()?;
            let data = protect(&encrypted, false).ok()?;
            serde_json::from_slice::<Self>(&data).ok()?.validated()
        })
    }

    fn validated(mut self) -> Option<Self> {
        self.client_id = self.client_id.trim().to_owned();
        let trimmed = self.client_secret.trim();
        if trimmed.len() != self.client_secret.len() {
            self.client_secret = Zeroizing::new(trimmed.to_owned());
        }
        (!self.client_id.is_empty() && !self.client_secret.is_empty()).then_some(self)
    }

    fn save(&self, directory: &Path) -> io::Result<()> {
        fs::create_dir_all(directory)?;
        let path = directory.join("api-credentials.dat");
        let data = Zeroizing::new(serde_json::to_vec(self)?);
        replace_file(&path, &protect(&data, true)?)
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn from_wide(buffer: &[u16]) -> String {
    let length = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
    String::from_utf16_lossy(&buffer[..length])
}

#[derive(Serialize, Deserialize)]
pub struct Token {
    pub access_token: Zeroizing<String>,
    pub expires_in: u64,
    pub refresh_token: Option<Zeroizing<String>>,
}

#[derive(Serialize, Deserialize)]
pub struct Session {
    client_id: String,
    pub token: Token,
    expires_at: u64,
}

impl Session {
    pub fn new(client_id: &str, token: Token) -> Self {
        Self {
            client_id: client_id.to_owned(),
            expires_at: now().saturating_add(token.expires_in.saturating_sub(30)),
            token,
        }
    }

    pub fn expired(&self) -> bool {
        self.expires_at <= now()
    }

    pub fn load(path: &Path, client_id: &str) -> io::Result<Option<Self>> {
        let Some(encrypted) = read_vault(path)? else {
            return Ok(None);
        };
        let decoded = protect(&encrypted, false)?;
        let result: Self =
            serde_json::from_slice(&decoded).map_err(|_| io::ErrorKind::InvalidData)?;
        Ok((result.client_id == client_id).then_some(result))
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        let encoded = Zeroizing::new(serde_json::to_vec(self)?);
        write_vault(path, &protect(&encoded, true)?)
    }
}

// Disk scanners can briefly hold an exclusive handle while the updater
// exits. Only account worker threads call this. Never retry a network grant.
fn vault_io<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for delay in [20, 60] {
        match op() {
            Err(err) if matches!(err.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(std::time::Duration::from_millis(delay))
            }
            result => return result,
        }
    }
    op()
}
pub(crate) fn read_vault(path: &Path) -> io::Result<Option<Vec<u8>>> {
    vault_io(|| match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    })
}
pub(crate) fn write_vault(path: &Path, bytes: &[u8]) -> io::Result<()> {
    vault_io(|| replace_file(path, bytes))
}

pub(crate) fn replace_file(path: &Path, data: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temporary, data)?;
    let result = fs::rename(&temporary, path);
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub(crate) fn protect(data: &[u8], encrypt: bool) -> io::Result<Zeroizing<Vec<u8>>> {
    let size = u32::try_from(data.len()).map_err(io::Error::other)?;
    let blob = CRYPT_INTEGER_BLOB {
        cbData: size,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // DPAPI reads the input blob and allocates its output with LocalAlloc.
    let result = unsafe {
        if encrypt {
            CryptProtectData(
                &blob,
                null(),
                null(),
                null_mut(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &blob,
                null_mut(),
                null(),
                null_mut(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    let bytes = unsafe {
        let buffer = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let bytes = Zeroizing::new(buffer.to_vec());
        buffer.zeroize();
        LocalFree(output.pbData.cast());
        bytes
    };
    Ok(bytes)
}

pub struct PendingLogin {
    listener: TcpListener,
    deadline: Instant,
    state: String,
    verifier: String,
    authorization: Url,
}

pub struct Callback {
    pub code: String,
    pub verifier: String,
}

impl PendingLogin {
    pub fn start(client_id: &str) -> Result<Self, &'static str> {
        let listener = TcpListener::bind("127.0.0.1:8765").map_err(|_| {
            "Порт 8765 занят. Закройте второй экземпляр приложения и повторите вход."
        })?;
        let pending = Self::prepare(listener, client_id)?;
        open_browser(pending.authorization());
        Ok(pending)
    }

    fn prepare(listener: TcpListener, client_id: &str) -> Result<Self, &'static str> {
        listener
            .set_nonblocking(true)
            .map_err(|_| "Не удалось открыть локальный вход.")?;
        let state = random_value()?;
        let verifier = random_value()?;
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut authorization =
            Url::parse("https://secure.soundcloud.com/authorize").expect("fixed OAuth URL");
        authorization.query_pairs_mut().extend_pairs([
            ("client_id", client_id),
            ("redirect_uri", REDIRECT),
            ("response_type", "code"),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("state", &state),
        ]);
        Ok(Self {
            listener,
            deadline: Instant::now() + Duration::from_secs(180),
            state,
            verifier,
            authorization,
        })
    }

    pub fn authorization(&self) -> &str {
        self.authorization.as_str()
    }

    pub fn poll(&self) -> Option<Result<Callback, &'static str>> {
        if Instant::now() >= self.deadline {
            return Some(Err("Время для входа истекло. Попробуйте ещё раз."));
        }
        let mut stream = match self.listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => return None,
            Err(_) => return Some(Err("Локальное соединение с браузером прервано.")),
        };
        let request = read_callback(&mut stream);
        let Some(request) = request else {
            html(&mut stream, "400 Bad Request", "Некорректный запрос.");
            return None;
        };

        if request.path() != "/callback"
            || !request
                .query_pairs()
                .any(|(key, value)| key == "state" && value == self.state)
        {
            html(
                &mut stream,
                "400 Bad Request",
                "Запрос не соответствует начатому входу.",
            );
            return None;
        }
        if let Some((_, code)) = request
            .query_pairs()
            .find(|(key, value)| key == "code" && !value.is_empty())
        {
            html(
                &mut stream,
                "200 OK",
                "Ответ получен. Вернитесь в приложение.",
            );
            return Some(Ok(Callback {
                code: code.into_owned(),
                verifier: self.verifier.clone(),
            }));
        }
        html(
            &mut stream,
            "200 OK",
            "Вход отменён. Вернитесь в приложение.",
        );
        Some(Err("SoundCloud отменил вход или не разрешил доступ."))
    }
}

fn read_callback(stream: &mut TcpStream) -> Option<Url> {
    stream
        .set_read_timeout(Some(Duration::from_millis(750)))
        .ok()?;
    stream
        .set_write_timeout(Some(Duration::from_millis(750)))
        .ok()?;
    let mut line = String::new();
    BufReader::new(stream.take(8192))
        .read_line(&mut line)
        .ok()?;
    if !line.ends_with('\n') {
        return None;
    }
    let mut fields = line.split_whitespace();
    if fields.next()? != "GET" {
        return None;
    }
    let target = fields.next()?;
    if !target.starts_with('/') || target.starts_with("//") {
        return None;
    }
    Url::parse(&format!("http://127.0.0.1:8765{target}")).ok()
}

fn html(stream: &mut TcpStream, status: &str, message: &str) {
    let page =
        format!("<!doctype html><meta charset=utf-8><title>soundwave</title><p>{message}</p>");
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{page}",
        page.len(),
    );
}

fn random_value() -> Result<String, &'static str> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| "Не удалось создать защищённый запрос входа.")?;
    Ok(URL_SAFE_NO_PAD.encode(random))
}

pub fn open_browser(url: &str) -> bool {
    let verb: Vec<u16> = "open\0".encode_utf16().collect();
    let target: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
    // ShellExecuteW reads the two NUL-terminated strings synchronously.
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    result as isize > 32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_accepts_only_the_matching_oauth_state() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let pending = PendingLogin::prepare(listener, "test-client").unwrap();
        let params: std::collections::HashMap<_, _> = pending.authorization.query_pairs().collect();
        assert_eq!(
            pending.authorization.host_str(),
            Some("secure.soundcloud.com")
        );
        assert_eq!(params["redirect_uri"], REDIRECT);
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(
            params["code_challenge"],
            URL_SAFE_NO_PAD.encode(Sha256::digest(pending.verifier.as_bytes()))
        );

        let callback = |state: &str| {
            let mut socket = TcpStream::connect(address).unwrap();
            write!(
                socket,
                "GET /callback?code=example&state={state} HTTP/1.1\r\nHost: {address}\r\n\r\n"
            )
            .unwrap();
            let result = pending.poll();
            let mut page = String::new();
            socket.read_to_string(&mut page).unwrap();
            (result, page)
        };
        let (wrong, page) = callback("wrong");
        assert!(wrong.is_none());
        assert!(page.starts_with("HTTP/1.1 400"));

        let (accepted, page) = callback(&pending.state);
        let accepted = accepted.unwrap().unwrap();
        assert_eq!(accepted.code, "example");
        assert_eq!(accepted.verifier, pending.verifier);
        assert!(page.starts_with("HTTP/1.1 200"));
        assert!(!page.contains("code=example"));
    }

    #[test]
    fn windows_can_encrypt_and_read_the_same_session() {
        let clear = br#"{"client_id":"test-app","token":{"access_token":"test-access","expires_in":3600,"refresh_token":"test-refresh"},"expires_at":0}"#;
        let encrypted = protect(clear, true).unwrap();
        assert_ne!(encrypted.as_slice(), clear);
        let decoded = protect(&encrypted, false).unwrap();
        let session: Session = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(session.token.access_token.as_str(), "test-access");
        assert_eq!(serde_json::to_vec(&session).unwrap(), clear);
    }

    #[test]
    fn loading_environment_credentials_consumes_the_process_overrides() {
        std::env::set_var(CLIENT_ID_ENV, "test-app");
        std::env::set_var(CLIENT_SECRET_ENV, " test-secret ");
        let credentials = Credentials::load(Path::new(".")).unwrap();
        assert_eq!(credentials.client_secret.as_str(), "test-secret");
        assert!(std::env::var_os(CLIENT_ID_ENV).is_none());
        assert!(std::env::var_os(CLIENT_SECRET_ENV).is_none());
    }
}
