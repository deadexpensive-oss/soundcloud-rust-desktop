//! Single Windows profile, no TCP server and no idle polling. The per-launch
//! nonce is separate from the NativeUi API token. Never write URLs to disk.
use super::{parse, Target};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE},
    Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX, SECURITY_ANONYMOUS},
    System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeServerProcessId,
        PeekNamedPipe, PIPE_READMODE_MESSAGE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_MESSAGE,
        PIPE_WAIT,
    },
    UI::WindowsAndMessaging::AllowSetForegroundWindow,
};

const RENDEZVOUS: &str = "window.channel";
const MAX_FRAME: usize = 1024;

fn name(pid: u32) -> String {
    format!(r"\\.\pipe\soundwave-links-{pid}")
}

fn unavailable() -> io::Error {
    io::Error::other("Окно soundwave недоступно.")
}

fn create(pid: u32) -> io::Result<File> {
    let path: Vec<u16> = name(pid).encode_utf16().chain([0]).collect();
    // The default DACL is derived from the creating process. Remote clients
    // are refused even if the current user has an administrative network logon.
    let handle = unsafe {
        CreateNamedPipeW(
            path.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            MAX_FRAME as u32,
            MAX_FRAME as u32,
            100,
            null(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_handle(handle) })
}

// Local clients write exactly one bounded message. Never wait indefinitely
// for a peer that connected without sending anything.
fn receive(pipe: &mut File) -> io::Result<String> {
    let until = Instant::now() + Duration::from_millis(350);
    let mut buffer = [0; MAX_FRAME];
    loop {
        let mut available = 0;
        if unsafe {
            PeekNamedPipe(
                pipe.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        } == 0
            || available as usize > MAX_FRAME
        {
            return Err(unavailable());
        }
        if available > 0 {
            let count = pipe.read(&mut buffer)?;
            return std::str::from_utf8(&buffer[..count])
                .map(str::to_owned)
                .map_err(|_| unavailable());
        }
        if Instant::now() >= until {
            return Err(unavailable());
        }
        thread::sleep(Duration::from_millis(3));
    }
}

fn accept(pipe: &mut File, nonce: &str, send: &impl Fn(Target) -> bool) -> io::Result<()> {
    let request = receive(pipe)?;
    let (secret, raw) = request.split_once('\n').ok_or_else(unavailable)?;
    if secret != nonce {
        return Err(unavailable());
    }
    let target = if raw == "focus" {
        Target::Focus
    } else {
        parse(raw).ok_or_else(unavailable)?
    };
    if send(target) {
        pipe.write_all(b"1")?;
        // Wait for the caller to consume the response and close its handle.
        // FlushFileBuffers could block forever on an abandoned connection.
        let _ = receive(pipe);
    }
    Ok(())
}

pub(super) fn listen(
    profile: &Path,
    send: impl Fn(Target) -> bool + Send + 'static,
) -> io::Result<()> {
    let pid = std::process::id();
    let mut pipe = create(pid)?;
    let mut data = [0; 24];
    getrandom::fill(&mut data).map_err(|_| unavailable())?;
    let nonce = base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, data);
    crate::account::replace_file(
        &profile.join(RENDEZVOUS),
        format!("{pid}\n{nonce}").as_bytes(),
    )?;
    thread::Builder::new()
        .name("soundwave-links".into())
        .stack_size(256 * 1024)
        .spawn(move || {
            loop {
                let connected = unsafe { ConnectNamedPipe(pipe.as_raw_handle(), null_mut()) };
                let error = if connected == 0 {
                    io::Error::last_os_error().raw_os_error()
                } else {
                    None
                };
                if connected != 0 || error == Some(ERROR_PIPE_CONNECTED as i32) {
                    let _ = accept(&mut pipe, &nonce, &send);
                } else if error != Some(ERROR_NO_DATA as i32) {
                    break;
                }
                // A client may have left before ConnectNamedPipe ran.
                unsafe {
                    DisconnectNamedPipe(pipe.as_raw_handle());
                }
            }
        })?;
    Ok(())
}

pub(super) fn forward(profile: &Path, target: Target) -> io::Result<()> {
    let mut record = String::new();
    File::open(profile.join(RENDEZVOUS))?
        .take(64)
        .read_to_string(&mut record)?;
    let (pid, nonce) = record.split_once('\n').ok_or_else(unavailable)?;
    let pid: u32 = pid.parse().map_err(|_| unavailable())?;
    if pid == 0 || nonce.len() != 32 {
        return Err(unavailable());
    }
    let until = Instant::now() + Duration::from_millis(70);
    let mut pipe = loop {
        match File::options()
            .read(true)
            .write(true)
            .security_qos_flags(SECURITY_ANONYMOUS)
            .open(name(pid))
        {
            Ok(pipe) => break pipe,
            Err(error)
                if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32)
                    && Instant::now() < until =>
            {
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error),
        }
    };
    let mut owner = 0;
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut owner) } == 0 || owner != pid
    {
        return Err(unavailable());
    }
    let raw = match target {
        Target::Focus => "focus".to_owned(),
        Target::Track(url) => url,
        Target::Room(code) => format!("soundwave://room/{code}"),
    };
    unsafe {
        AllowSetForegroundWindow(pid);
    }
    pipe.write_all(format!("{nonce}\n{raw}").as_bytes())?;
    if receive(&mut pipe)? != "1" {
        return Err(unavailable());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn actual_pipe_accepts_only_session_bound_requests() {
        let pid = std::process::id();
        let mut pipe = create(pid).unwrap();
        let profile = std::env::temp_dir().join(format!("soundwave-links-test-{pid}"));
        let secret = "VALID-SESSION-BOUND-NONCE-123456";
        std::fs::create_dir(&profile).unwrap();
        let rendezvous = profile.join(RENDEZVOUS);
        std::fs::write(&rendezvous, format!("{pid}\n{secret}")).unwrap();
        let handle = thread::spawn(move || {
            for ok in [false, true] {
                let connected = unsafe { ConnectNamedPipe(pipe.as_raw_handle(), null_mut()) };
                if connected == 0 {
                    assert_eq!(
                        io::Error::last_os_error().raw_os_error(),
                        Some(ERROR_PIPE_CONNECTED as i32)
                    );
                }
                let accepted = accept(&mut pipe, secret, &|target| {
                    assert!(ok, "wrong nonce reached the UI");
                    assert_eq!(target, Target::Room("ABC12345".into()));
                    true
                });
                assert_eq!(accepted.is_ok(), ok);
                unsafe {
                    DisconnectNamedPipe(pipe.as_raw_handle());
                }
            }
        });
        let mut client = File::options()
            .read(true)
            .write(true)
            .open(name(pid))
            .unwrap();
        client
            .write_all(b"other\nhttps://soundcloud.com/a/b")
            .unwrap();
        assert!(receive(&mut client).is_err());
        drop(client);
        forward(&profile, Target::Room("ABC12345".into())).unwrap();
        handle.join().unwrap();
        std::fs::remove_file(rendezvous).unwrap();
        std::fs::remove_dir(profile).unwrap();
    }
}
