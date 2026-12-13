use std::{
    os::windows::ffi::OsStrExt,
    ptr::null,
    time::{Duration, Instant},
};
use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2Environment8};
use windows::{
    core::{w, Interface, Result, GUID, PCWSTR},
    Win32::{
        Media::Audio::{
            eRender, AudioSessionStateExpired, IAudioSessionControl2, IAudioSessionManager2,
            IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
        },
        System::Com::{CoCreateInstance, CLSCTX_ALL},
    },
};
use wry::{WebView, WebViewExtWindows};

const SOUNDWAVE_GROUP: GUID = GUID::from_u128(0xa370effc_6917_4902_ac6d_e9115783af3f);

pub(crate) struct Mixer {
    view: ICoreWebView2,
    environment: ICoreWebView2Environment8,
    devices: IMMDeviceEnumerator,
    icon: Vec<u16>,
    next: Option<Instant>,
    attempts: u8,
}

impl Mixer {
    pub(crate) fn attach(webview: &WebView) -> Result<Self> {
        // Wry initializes COM on this thread. Keep the COM interfaces here.
        let view = unsafe { webview.controller().CoreWebView2()? };
        let environment = webview.environment().cast()?;
        let devices = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
        let icon = std::env::current_exe()
            .map(|path| path.as_os_str().encode_wide().chain([0]).collect())
            .unwrap_or_default();
        Ok(Self {
            view,
            environment,
            devices,
            icon,
            next: None,
            attempts: 0,
        })
    }

    pub(crate) fn audio_changed(&mut self, playing: bool) {
        if self.next.is_some() == playing {
            return;
        }
        self.attempts = 0;
        self.next = playing.then(Instant::now);
    }

    pub(crate) fn update(&mut self) -> Option<Instant> {
        if self.next.is_some_and(|next| Instant::now() >= next) {
            let _ = self.label_sessions();
            // WASAPI can register the session after WebView2 starts emitting sound.
            let delay = match self.attempts {
                0 => Duration::from_millis(250),
                1 => Duration::from_secs(1),
                // Catch newly created sessions after an output device switch during playback.
                _ => Duration::from_secs(6),
            };
            self.attempts = self.attempts.saturating_add(1);
            self.next = Some(Instant::now() + delay);
        }
        self.next
    }

    fn label_sessions(&self) -> Result<()> {
        let mut pids = vec![std::process::id()];
        unsafe {
            let mut browser = 0;
            self.view.BrowserProcessId(&mut browser)?;
            if browser != 0 {
                pids.push(browser);
            }
            let processes = self.environment.GetProcessInfos()?;
            let mut count = 0;
            processes.Count(&mut count)?;
            for index in 0..count {
                let mut pid = 0;
                if processes
                    .GetValueAtIndex(index)
                    .and_then(|process| process.ProcessId(&mut pid))
                    .is_ok()
                    && pid > 0
                {
                    pids.push(pid as u32);
                }
            }

            let devices = self
                .devices
                .EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            for index in 0..devices.GetCount()? {
                if let Ok(device) = devices.Item(index) {
                    let _ = self.label_device(device.Activate(CLSCTX_ALL, None), &pids);
                }
            }
        }
        Ok(())
    }

    fn label_device(&self, manager: Result<IAudioSessionManager2>, pids: &[u32]) -> Result<()> {
        unsafe {
            let sessions = manager?.GetSessionEnumerator()?;
            for index in 0..sessions.GetCount()? {
                let Ok(session) = sessions
                    .GetSession(index)
                    .and_then(|session| session.cast::<IAudioSessionControl2>())
                else {
                    continue;
                };
                if !session.GetProcessId().is_ok_and(|pid| pids.contains(&pid))
                    || session.GetState() == Ok(AudioSessionStateExpired)
                    || session.GetGroupingParam() == Ok(SOUNDWAVE_GROUP)
                {
                    continue;
                }
                if session.SetDisplayName(w!("soundwave"), null()).is_err() {
                    continue;
                }
                if !self.icon.is_empty() {
                    let _ = session.SetIconPath(PCWSTR(self.icon.as_ptr()), null());
                }
                let _ = session.SetGroupingParam(&SOUNDWAVE_GROUP, null());
            }
        }
        Ok(())
    }
}
