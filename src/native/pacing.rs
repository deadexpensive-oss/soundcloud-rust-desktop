//! Wake the event loop for short frame intervals without changing the
//! machine's timer resolution or waiting in the input handler. Longer delays
//! (caret, tooltips, paused/background UI) use the ordinary event-loop timer.
use std::{
    sync::mpsc::{sync_channel, SyncSender},
    time::{Duration, Instant},
};

pub(crate) struct FrameClock {
    sender: SyncSender<Instant>,
    pending: Option<Instant>,
}

impl FrameClock {
    pub fn new(wake: impl Fn() -> bool + Send + 'static) -> Self {
        let (sender, receiver) = sync_channel::<Instant>(1);
        // Current Rust on Windows uses a waitable timer for short sleeps.
        // The helper parks on the channel whenever nothing is animating.
        let _ = std::thread::Builder::new()
            .name("soundwave-frame".into())
            .stack_size(128 * 1024)
            .spawn(move || {
                while let Ok(when) = receiver.recv() {
                    if let Some(wait) = when.checked_duration_since(Instant::now()) {
                        std::thread::sleep(wait);
                    }
                    if !wake() {
                        break;
                    }
                }
            });
        Self {
            sender,
            pending: None,
        }
    }

    pub fn delivered(&mut self) {
        self.pending = None;
    }

    pub fn schedule(&mut self, due: Option<Instant>) -> Option<Instant> {
        let target = due?;
        let now = Instant::now();
        if target <= now || target > now + Duration::from_millis(22) {
            return due;
        }
        // Never queue a backlog if Windows is resizing, suspended or busy.
        // If a nearer event needs to preempt the one outstanding frame,
        // leave its deadline to the event loop.
        if let Some(pending) = self.pending {
            return (target < pending).then_some(target);
        }
        if self.sender.try_send(target).is_err() {
            return due;
        }
        self.pending = due;
        None
    }
}
