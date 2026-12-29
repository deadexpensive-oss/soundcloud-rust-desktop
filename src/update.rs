//! One check per native window. Workers only fetch or stage files. The window
//! must still be alive, with a matching user request, to launch the installer.
mod github;

use crate::desktop::AppEvent;
use github::{Failure, Package, Release};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
};
use tao::event_loop::EventLoopProxy;
use crate::desktop::NativeUi;

#[derive(Deserialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Check,
    Install,
    Later,
    Releases,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request<'a> {
    token: &'a str,
    update: Action,
}

pub(crate) fn parse(body: &str, token: &str) -> Option<Event> {
    let request = serde_json::from_str::<Request>(body).ok()?;
    (request.token == token).then_some(Event::Action(request.update))
}

pub(crate) enum Event {
    Action(Action),
    Checked(Option<Release>),
    Progress(u8),
    Finished(Result<Package, Failure>),
}

#[derive(Default)]
enum Phase {
    #[default]
    New,
    Checking,
    Offered(Release),
    Downloading(Release, u8, Arc<AtomicBool>),
    Done,
}

pub(crate) struct Updater {
    phase: Phase,
    root: PathBuf,
    proxy: EventLoopProxy<AppEvent>,
}

impl Updater {
    pub fn new(profile: PathBuf, proxy: EventLoopProxy<AppEvent>) -> Self {
        Self {
            phase: Phase::New,
            root: profile.join("updates"),
            proxy,
        }
    }

    pub fn handle(&mut self, event: Event, native_ui: &NativeUi) -> bool {
        // A portable test client must not offer a public installer that
        // switches it to a different account and room service.
        if option_env!("SOUNDWAVE_PRIVATE_BUILD") == Some("1") {
            return false;
        }
        let send = |value: Value| {
            native_ui.emit("update", &value.to_string());
        };
        let show = |release: &Release, progress: Option<u8>| {
            send(
                json!({"state": "offer", "version": release.version, "bytes": release.size(), "progress": progress}),
            );
        };
        match (&mut self.phase, event) {
            (_, Event::Action(Action::Releases)) => {
                crate::account::open_browser(
                    "https://github.com/deadexpensive-oss/soundcloud-rust-desktop/releases/latest",
                );
            }
            (Phase::New, Event::Action(Action::Check)) => {
                self.phase = Phase::Checking;
                let proxy = self.proxy.clone();
                let root = self.root.clone();
                if thread::Builder::new()
                    .name("release-check".into())
                    .spawn(move || {
                        github::clean_stale(&root);
                        let _ = proxy.send_event(AppEvent::Update(Event::Checked(github::check())));
                    })
                    .is_err()
                {
                    self.phase = Phase::Done;
                }
            }
            (Phase::Checking, Event::Checked(Some(release))) => {
                show(&release, None);
                self.phase = Phase::Offered(release);
            }
            (Phase::Checking, Event::Checked(None))
            | (Phase::Offered(_), Event::Action(Action::Later)) => self.phase = Phase::Done,
            (Phase::Offered(release), Event::Action(Action::Install)) => {
                let proxy = self.proxy.clone();
                let root = self.root.clone();
                let task = release.clone();
                let cancel = Arc::new(AtomicBool::new(false));
                let cancelled = cancel.clone();
                if thread::Builder::new()
                    .name("release-download".into())
                    .spawn(move || {
                        let result = task.download(&root, &cancelled, |value| {
                            let _ = proxy.send_event(AppEvent::Update(Event::Progress(value)));
                        });
                        let _ = proxy.send_event(AppEvent::Update(Event::Finished(result)));
                    })
                    .is_ok()
                {
                    self.phase = Phase::Downloading(release.clone(), 0, cancel);
                } else {
                    send(error_message(Failure::Launch));
                }
            }
            // A reloaded native_ui can resume showing progress without a second check.
            (Phase::Downloading(release, percent, _), Event::Action(Action::Check)) => {
                show(release, Some(*percent));
            }
            (Phase::Downloading(_, _, cancel), Event::Action(Action::Later)) => {
                cancel.store(true, Ordering::Relaxed);
                // Discard any result already queued by the worker, even a verified package.
                self.phase = Phase::Done;
            }
            (Phase::Downloading(_, percent, _), Event::Progress(value)) => {
                *percent = value;
                send(json!({"state":"progress", "progress":value}));
            }
            (Phase::Downloading(release, _, _), Event::Finished(result)) => {
                match result.and_then(Package::launch) {
                    Ok(()) => {
                        self.phase = Phase::Done;
                        send(json!({"state":"installing"}));
                        return true;
                    }
                    Err(reason) => {
                        self.phase = Phase::Offered(release.clone());
                        send(error_message(reason));
                    }
                }
            }
            _ => {}
        }
        false
    }
}

fn error_message(failure: Failure) -> Value {
    let message = match failure {
        Failure::Network => "Не удалось скачать обновление. Проверьте подключение к интернету.",
        Failure::Integrity => "Файлы не прошли проверку. Установка отменена.",
        Failure::Disk => "Не удалось сохранить файлы. Проверьте свободное место на диске.",
        Failure::Launch => "Не удалось запустить установщик. Попробуйте ещё раз.",
        Failure::Cancelled => "Загрузка отменена.",
    };
    json!({"state":"error", "message":message})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_messages_require_the_current_window_token_and_never_accept_paths() {
        assert!(matches!(
            parse(r#"{"token":"abc","update":"check"}"#, "abc"),
            Some(Event::Action(Action::Check))
        ));
        for msg in [
            r#"{"update":"install"}"#,
            r#"{"token":"old","update":"install"}"#,
            r#"{"token":"abc","update":"install","path":"C:/anything"}"#,
            r#"{"token":"abc","update":"check","url":"https://example.com"}"#,
            r#"{"token":"abc","update":"other"}"#,
        ] {
            assert!(parse(msg, "abc").is_none());
        }
    }
}
