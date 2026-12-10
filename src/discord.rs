use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    ptr::null_mut,
    sync::mpsc::{self, Receiver, RecvTimeoutError, Sender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;
use windows_sys::Win32::{
    Storage::FileSystem::SECURITY_IDENTIFICATION,
    System::Pipes::{PeekNamedPipe, SetNamedPipeHandleState, PIPE_NOWAIT},
};
use wry::{http::Request, RequestAsyncResponder};

use crate::desktop::response;

const IO_TIMEOUT: Duration = Duration::from_secs(2);
const CONNECT_INTERVAL: Duration = Duration::from_secs(5);
const FRAME_LIMIT: usize = 64 * 1024;
const PROJECT_APPLICATION_ID: &str = "1580721414401564985";

#[derive(Clone)]
pub(crate) struct Presence {
    commands: Sender<Command>,
}

enum Command {
    Set(Option<Activity>),
    Close,
}

#[derive(Deserialize)]
struct Update {
    application_id: Option<String>,
    track: Option<Track>,
}

#[derive(Deserialize)]
struct Track {
    title: String,
    artist: String,
    artwork: Option<String>,
    #[serde(default)]
    paused: bool,
    start: Option<u64>,
    end: Option<u64>,
}

struct Activity {
    application_id: String,
    data: Value,
}

impl Presence {
    pub(crate) fn start() -> io::Result<(Self, JoinHandle<()>)> {
        let (commands, receive) = mpsc::channel();
        let worker = thread::Builder::new()
            .name("discord-rpc".into())
            .spawn(move || run(receive))?;
        Ok((Self { commands }, worker))
    }

    pub(crate) fn close(&self) {
        let _ = self.commands.send(Command::Close);
    }

    pub(crate) fn handle(&self, request: &Request<Vec<u8>>, responder: RequestAsyncResponder) {
        let (status, data) = match *request.method() {
            wry::http::Method::GET => (
                200,
                json!({ "application_id": option_env!("RUST_PLAYER_DISCORD_APPLICATION_ID")
                    .filter(|id| valid_id(id)).unwrap_or(PROJECT_APPLICATION_ID) }),
            ),
            wry::http::Method::POST => match parse_update(request.body()) {
                Ok(activity) => match self.commands.send(Command::Set(activity)) {
                    Ok(()) => (200, json!({})),
                    Err(_) => (503, json!({ "error": "Discord RPC недоступен." })),
                },
                Err(()) => (400, json!({ "error": "Некорректный запрос Discord RPC." })),
            },
            _ => (405, json!({})),
        };
        responder.respond(response(
            status,
            "application/json",
            data.to_string().into_bytes(),
        ));
    }
}

fn valid_id(id: &str) -> bool {
    (17..=20).contains(&id.len())
        && id.bytes().all(|byte| byte.is_ascii_digit())
        && id.parse::<u64>().is_ok_and(|id| id > 0)
}

fn activity_text(value: &str) -> String {
    let mut remaining = 128;
    value
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take_while(|ch| {
            if ch.len_utf16() > remaining {
                return false;
            }
            remaining -= ch.len_utf16();
            true
        })
        .collect()
}

fn artwork_url(value: &str) -> Option<Url> {
    let mut url = Url::parse(value).ok()?;
    if url.scheme() != "https"
        || !url
            .host_str()
            .is_some_and(|host| host.ends_with(".sndcdn.com"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    url.set_query(None);
    url.set_fragment(None);
    (url.as_str().len() <= 313).then_some(url)
}

fn parse_update(body: &[u8]) -> Result<Option<Activity>, ()> {
    if body.len() > 4096 {
        return Err(());
    }
    let update: Update = serde_json::from_slice(body).map_err(|_| ())?;
    let Some(track) = update.track else {
        return Ok(None);
    };
    let application_id = update.application_id.filter(|id| valid_id(id)).ok_or(())?;
    let title = activity_text(&track.title);
    let artist = activity_text(&track.artist);
    if title.is_empty() || artist.is_empty() {
        return Err(());
    }
    let (details, state) = if track.paused {
        (
            activity_text(&format!("⏸ {title}")),
            activity_text(&format!("На паузе · {artist}")),
        )
    } else {
        (title, artist)
    };
    let mut data = json!({
        "type": 2, "status_display_type": 2, "details": details, "state": state,
    });
    if !track.paused {
        if let Some(start) = track.start {
            data["timestamps"] = json!({ "start": start });
            if let Some(end) = track.end.filter(|end| *end > start) {
                data["timestamps"]["end"] = json!(end);
            }
        }
    }
    if let Some(artwork) = track.artwork.as_deref().and_then(artwork_url) {
        data["assets"] = json!({ "large_image": artwork.as_str() });
    }
    Ok(Some(Activity {
        application_id,
        data,
    }))
}

fn run(receive: Receiver<Command>) {
    let mut wanted: Option<Activity> = None;
    let mut sent: Option<Value> = None;
    let mut client: Option<Client> = None;
    let mut retry_at = Instant::now();
    loop {
        let next = if wanted.is_some() {
            receive.recv_timeout(CONNECT_INTERVAL)
        } else {
            receive.recv().map_err(|_| RecvTimeoutError::Disconnected)
        };
        let message = match next {
            Ok(mut command) => {
                while !matches!(command, Command::Close) {
                    let Ok(newest) = receive.try_recv() else {
                        break;
                    };
                    command = newest;
                }
                Some(command)
            }
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        match message {
            Some(Command::Close) => break,
            Some(Command::Set(activity)) => {
                if wanted.as_ref().map(|value| &value.application_id)
                    != activity.as_ref().map(|value| &value.application_id)
                {
                    clear(client.take());
                    sent = None;
                    retry_at = Instant::now();
                }
                wanted = activity;
            }
            None => {}
        }

        let Some(activity) = &wanted else { continue };
        if client.is_none() && Instant::now() >= retry_at {
            client = Client::connect(&activity.application_id).ok();
            retry_at = Instant::now() + CONNECT_INTERVAL;
        }
        if let Some(connected) = &mut client {
            let changed = sent.as_ref() != Some(&activity.data);
            let result = if changed {
                connected.activity(Some(&activity.data))
            } else {
                connected.poll()
            };
            if result.is_err() {
                client = None;
                sent = None;
                retry_at = Instant::now() + CONNECT_INTERVAL;
            } else if changed {
                sent = Some(activity.data.clone());
            }
        }
    }
    clear(client);
}

fn clear(client: Option<Client>) {
    if let Some(mut client) = client {
        let _ = client.send_activity(None);
    }
}

struct Client {
    pipe: File,
    nonce: u64,
}

impl Client {
    fn connect(id: &str) -> io::Result<Self> {
        let mut last_error = io::ErrorKind::NotFound.into();
        let deadline = Instant::now() + IO_TIMEOUT;
        for index in 0..10 {
            let path = format!(r"\\.\pipe\discord-ipc-{index}");
            match Self::open_pipe(&path, id, deadline) {
                Ok(client) => return Ok(client),
                Err(error) => last_error = error,
            }
            if Instant::now() >= deadline {
                break;
            }
        }
        Err(last_error)
    }

    fn open_pipe(path: &str, id: &str, deadline: Instant) -> io::Result<Self> {
        let pipe = OpenOptions::new()
            .read(true)
            .write(true)
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(path)?;
        // The worker gives reads and writes bounded time, including on shutdown.
        if unsafe {
            SetNamedPipeHandleState(pipe.as_raw_handle(), &PIPE_NOWAIT, null_mut(), null_mut())
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut client = Self { pipe, nonce: 0 };
        client.write_frame(0, json!({ "v": 1, "client_id": id }).to_string().as_bytes())?;
        client.wait_for(deadline, |reply| reply["evt"] == "READY")?;
        Ok(client)
    }

    fn send_activity(&mut self, data: Option<&Value>) -> io::Result<String> {
        self.nonce += 1;
        let nonce = self.nonce.to_string();
        let payload = json!({
            "cmd": "SET_ACTIVITY", "nonce": nonce,
            "args": { "pid": std::process::id(), "activity": data },
        });
        self.write_frame(1, payload.to_string().as_bytes())?;
        Ok(nonce)
    }

    fn activity(&mut self, data: Option<&Value>) -> io::Result<()> {
        let nonce = self.send_activity(data)?;
        self.wait_for(Instant::now() + IO_TIMEOUT, |reply| reply["nonce"] == nonce)
    }

    fn poll(&mut self) -> io::Result<()> {
        if pipe_bytes(&self.pipe)? > 0 {
            self.receive_frame(Instant::now() + IO_TIMEOUT)?;
        }
        Ok(())
    }

    fn wait_for(&mut self, deadline: Instant, matches: impl Fn(&Value) -> bool) -> io::Result<()> {
        while Instant::now() < deadline {
            if let Some(reply) = self.receive_frame(deadline)? {
                if matches(&reply) {
                    if reply["evt"] == "ERROR" {
                        return Err(io::Error::other("Discord rejected the activity"));
                    }
                    return Ok(());
                }
            }
        }
        Err(io::ErrorKind::TimedOut.into())
    }

    fn receive_frame(&mut self, deadline: Instant) -> io::Result<Option<Value>> {
        let mut header = [0; 8];
        read_until(&mut self.pipe, &mut header, deadline)?;
        let opcode = u32::from_le_bytes(header[..4].try_into().unwrap());
        let length = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
        if length > FRAME_LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut payload = vec![0; length];
        read_until(&mut self.pipe, &mut payload, deadline)?;
        match opcode {
            1 => Ok(Some(serde_json::from_slice(&payload)?)),
            2 => Err(io::ErrorKind::ConnectionAborted.into()),
            3 => {
                self.write_frame(4, &payload)?;
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    fn write_frame(&mut self, opcode: u32, payload: &[u8]) -> io::Result<()> {
        let mut frame = Vec::with_capacity(8 + payload.len());
        frame.extend(opcode.to_le_bytes());
        frame.extend((payload.len() as u32).to_le_bytes());
        frame.extend(payload);
        self.pipe.write_all(&frame)
    }
}

fn pipe_bytes(pipe: &File) -> io::Result<usize> {
    let mut available = 0;
    let result = unsafe {
        PeekNamedPipe(
            pipe.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            &mut available,
            null_mut(),
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(available as usize)
}

fn read_until(pipe: &mut File, mut buffer: &mut [u8], deadline: Instant) -> io::Result<()> {
    while !buffer.is_empty() {
        let available = pipe_bytes(pipe)?.min(buffer.len());
        if available == 0 {
            if Instant::now() >= deadline {
                return Err(io::ErrorKind::TimedOut.into());
            }
            thread::sleep(Duration::from_millis(15));
        } else {
            pipe.read_exact(&mut buffer[..available])?;
            buffer = &mut buffer[available..];
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{os::windows::io::FromRawHandle, ptr::null};
    use windows_sys::Win32::{
        Foundation::{ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE},
        Storage::FileSystem::PIPE_ACCESS_DUPLEX,
        System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, PIPE_TYPE_BYTE, PIPE_WAIT},
    };

    use super::*;

    fn read_test_frame(pipe: &mut File) -> (u32, Vec<u8>) {
        let mut header = [0; 8];
        pipe.read_exact(&mut header).unwrap();
        let opcode = u32::from_le_bytes(header[..4].try_into().unwrap());
        let length = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
        assert!(length <= FRAME_LIMIT);
        let mut body = vec![0; length];
        pipe.read_exact(&mut body).unwrap();
        (opcode, body)
    }

    #[test]
    fn exchanges_listening_and_clear_frames_over_a_windows_pipe() {
        let id = "123456789012345678";
        let path = format!(r"\\.\pipe\rust-player-rpc-test-{}", std::process::id());
        let name: Vec<_> = path.encode_utf16().chain([0]).collect();
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_WAIT,
                1,
                8192,
                8192,
                0,
                null(),
            )
        };
        assert_ne!(handle, INVALID_HANDLE_VALUE);
        let pipe = unsafe { File::from_raw_handle(handle) };
        let server = thread::spawn(move || {
            if unsafe { ConnectNamedPipe(pipe.as_raw_handle(), null_mut()) } == 0 {
                assert_eq!(
                    io::Error::last_os_error().raw_os_error(),
                    Some(ERROR_PIPE_CONNECTED as i32)
                );
            }
            let mut server = Client { pipe, nonce: 0 };
            let (opcode, body) = read_test_frame(&mut server.pipe);
            assert_eq!(opcode, 0);
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"v":1,"client_id":id})
            );
            server.write_frame(3, b"ping").unwrap();
            assert_eq!(read_test_frame(&mut server.pipe), (4, b"ping".to_vec()));
            server
                .write_frame(1, br#"{"cmd":"DISPATCH","evt":"READY"}"#)
                .unwrap();

            for expected in [Some(false), Some(true), None] {
                let (opcode, payload) = read_test_frame(&mut server.pipe);
                assert_eq!(opcode, 1);
                let message: Value = serde_json::from_slice(&payload).unwrap();
                assert_eq!(message["cmd"], "SET_ACTIVITY");
                if let Some(paused) = expected {
                    let activity = &message["args"]["activity"];
                    assert_eq!(activity["type"], 2);
                    assert_eq!(activity["status_display_type"], 2);
                    assert_eq!(
                        activity["assets"]["large_image"],
                        "https://i1.sndcdn.com/cover.jpg"
                    );
                    if paused {
                        assert_eq!(activity["details"], "⏸ Песня");
                        assert_eq!(activity["state"], "На паузе · Исполнитель");
                        assert!(activity.get("timestamps").is_none());
                    } else {
                        assert_eq!(activity["details"], "Песня");
                        assert_eq!(activity["state"], "Исполнитель");
                        assert_eq!(activity["timestamps"]["end"], 180);
                    }
                } else {
                    assert!(message["args"]["activity"].is_null());
                }
                server
                    .write_frame(
                        1,
                        json!({"cmd":"SET_ACTIVITY","nonce":message["nonce"]})
                            .to_string()
                            .as_bytes(),
                    )
                    .unwrap();
            }
        });

        let mut client = Client::open_pipe(&path, id, Instant::now() + IO_TIMEOUT).unwrap();
        for paused in [false, true] {
            let update = json!({
                "application_id": id, "track": {
                    "title": "Песня", "artist": "Исполнитель", "start": 60, "end": 180,
                    "paused": paused, "artwork": "https://i1.sndcdn.com/cover.jpg?token=test#image"
                }
            });
            let activity = parse_update(update.to_string().as_bytes())
                .unwrap()
                .unwrap();
            client.activity(Some(&activity.data)).unwrap();
        }
        client.activity(None).unwrap();
        server.join().unwrap();
    }

    #[test]
    fn limits_rpc_artwork_to_public_soundcloud_cdn_urls() {
        assert!(artwork_url("http://i1.sndcdn.com/cover.jpg").is_none());
        assert!(artwork_url("https://i1.sndcdn.com.example.com/cover.jpg").is_none());
        assert!(artwork_url("https://user:pass@i1.sndcdn.com/cover.jpg").is_none());
        assert!(artwork_url("https://i1.sndcdn.com:9999/cover.jpg").is_none());
    }
}
