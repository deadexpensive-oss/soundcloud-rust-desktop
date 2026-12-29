//! One read-only worker for playback. A long library page must not delay a
//! skip. Only the main catalog worker owns login, token refresh and writes.
use super::{describe_error, fail, network, reply, social, submit, Api, Job, Route, Session};
use hyper_util::client::proxy::matcher::Matcher;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{sync_channel, SyncSender, TrySendError},
    Arc, Mutex, OnceLock, Weak,
};
use crate::desktop::RequestAsyncResponder;
use zeroize::Zeroizing;

pub(super) fn same_owner(a: Option<&social::Member>, b: Option<&social::Member>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if a.session() == b.session()
        && a.linked.is_some() && a.linked == b.linked)
}

#[derive(Default, Clone)]
pub(super) struct Verified(Arc<Mutex<Option<(social::Member, Weak<Session>)>>>);

impl Verified {
    pub(super) fn clear(&self) {
        *self.0.lock().unwrap() = None;
    }

    pub(super) fn update(&self, api: &Api) {
        let mut slot = self.0.lock().unwrap();
        if let (Some(member), Some(account)) = (&api.member, &api.account) {
            if api.profile_matches() {
                *slot = Some((member.clone(), Arc::downgrade(account)));
                return;
            }
        }
        *slot = None;
    }

    // Do not keep a token alive on logout or use a client-supplied identity.
    fn session(&self, owner: Option<&social::Member>) -> Option<Arc<Session>> {
        let slot = self.0.lock().ok()?;
        let (checked, session) = slot.as_ref()?;
        if !same_owner(owner, Some(checked)) {
            return None;
        }
        session.upgrade().filter(|s| !s.expired())
    }
}

#[derive(Default)]
pub(super) struct Lane {
    pub(super) verified: Verified,
    worker: OnceLock<Option<SyncSender<Job>>>,
    busy: Arc<AtomicBool>,
}

// Returning the slot on all exit paths lets a later selection use the worker
// again. A slow discarded prefetch must not queue a click behind itself.
struct Occupied<'a>(&'a AtomicBool);
impl Drop for Occupied<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl Lane {
    // All non-track requests, including unresolved links and playlist metadata,
    // keep the existing serial order. No worker exists until the first track.
    pub(super) fn dispatch(
        &self,
        job: Job,
        catalog: &SyncSender<Job>,
        network: &network::Settings,
        social: &social::Client,
    ) -> Option<Job> {
        if !matches!(&job.route, Route::Stream(source) if source.track_id.is_some())
            || self.verified.session(job.stream_owner.as_ref()).is_none()
        {
            return Some(job);
        }
        let worker = self.worker.get_or_init(|| {
            let (send, receive) = sync_channel::<Job>(1);
            let mut transport = network.transport(&Matcher::from_system());
            let catalog = catalog.clone();
            let verified = self.verified.clone();
            let busy = self.busy.clone();
            let social = social.clone();
            std::thread::Builder::new()
                .name("soundcloud-stream".into())
                .spawn(move || {
                    while let Ok(job) = receive.recv() {
                        let _slot = Occupied(&busy);
                        let owner = job.stream_owner.as_ref();
                        if !same_owner(owner, social.member().as_ref()) {
                            fail(job.responder, 409, "Профиль SoundCloud изменился.");
                            continue;
                        }
                        let Some(session) = verified.session(owner) else {
                            submit(&catalog, job);
                            continue;
                        };
                        let Route::Stream(source) = &job.route else {
                            unreachable!()
                        };
                        let header = Zeroizing::new(format!(
                            "OAuth {}",
                            session.token.access_token.as_str()
                        ));
                        drop(session);
                        transport.refresh(&Matcher::from_system());
                        let result = transport.track_stream(
                            source,
                            source.track_id.unwrap(),
                            source.secret_token().as_deref(),
                            &header,
                        );
                        drop(header);
                        if matches!(result, Err(ureq::Error::StatusCode(401))) {
                            // Only the main worker may renew a grant, and it checks
                            // the original owner again before taking any action.
                            submit(&catalog, job);
                        } else if verified.session(owner).is_none() {
                            fail(job.responder, 409, "Сеанс SoundCloud изменился.");
                        } else {
                            respond(&social, owner, job.responder, result);
                        }
                    }
                })
                .ok()?;
            Some(send)
        });
        let Some(worker) = worker else {
            return Some(job);
        };
        if self.busy.swap(true, Ordering::AcqRel) {
            return Some(job);
        }
        match worker.try_send(job) {
            Ok(()) => None,
            Err(TrySendError::Disconnected(job) | TrySendError::Full(job)) => {
                self.busy.store(false, Ordering::Release);
                Some(job)
            }
        }
    }
}

pub(super) fn respond(
    social: &social::Client,
    owner: Option<&social::Member>,
    responder: RequestAsyncResponder,
    result: Result<Value, ureq::Error>,
) {
    if social::required() && !same_owner(owner, social.member().as_ref()) {
        fail(responder, 409, "Профиль SoundCloud изменился.");
        return;
    }
    match result {
        Ok(result) => reply(responder, 200, result),
        Err(ureq::Error::StatusCode(403 | 404 | 410 | 422 | 451)) => fail(
            responder,
            422,
            "SoundCloud не предоставляет полный поток для этой записи.",
        ),
        Err(error) => {
            let (code, message) = describe_error(&error);
            if let Some(seconds) = network::retry_after(&error) {
                reply(
                    responder,
                    429,
                    serde_json::json!({"error":message, "retryAfter":seconds}),
                );
            } else {
                fail(responder, code, message);
            }
        }
    }
}
