//! Single-threaded application controller. The runtime has no Node, I/O,
//! browser, dynamic loader or network bindings. All resources are in the EXE.
use super::{preferences, shell};
use base64::{engine::general_purpose::STANDARD, Engine};
use rquickjs::{
    function::{Func, IntoArgs},
    CatchResultExt, Context, Ctx, FromJs, Function, Object, Runtime, TypedArray,
};
use std::{
    cell::{Cell, RefCell},
    io,
    path::PathBuf,
    rc::Rc,
    time::{Duration, Instant},
};

pub(crate) enum Host {
    Reload,
    Request(u32, String, String, String, String),
    Ipc(String),
    Navigate(String),
    Choose(u32, String),
}

pub(crate) struct NativeUi {
    context: Context,
    runtime: Runtime,
    prefs: PathBuf,
    pub(super) zoom: Rc<Cell<u16>>,
    pending: Rc<RefCell<Option<String>>>,
    save_at: Option<Instant>,
    deferred: bool,
    writer: Option<std::thread::JoinHandle<Result<(), String>>>,
}

fn url_fields(s: String, base: String) -> String {
    let base = url::Url::parse(&base).ok();
    let Ok(u) = url::Url::options().base_url(base.as_ref()).parse(&s) else {
        return "null".into();
    };
    serde_json::json!({
        "protocol": format!("{}:",u.scheme()), "hostname": u.host_str().unwrap_or_default(),
        "pathname":u.path(), "port":u.port().map(|p|p.to_string()).unwrap_or_default(),
        "search": u.query().map(|x|format!("?{x}")).unwrap_or_default(),
        "hash": u.fragment().map(|x|format!("#{x}")).unwrap_or_default(),
        "username": u.username(),"password":u.password().unwrap_or_default()
    })
    .to_string()
}

fn decode(format: String, bytes: TypedArray<'_, u8>, fatal: bool) -> Option<String> {
    let b = bytes.as_bytes()?;
    match format.to_lowercase().as_str() {
        "utf-16le" | "utf-16" | "utf-16be" => {
            if fatal && b.len() % 2 != 0 {
                return None;
            }
            let be = format.ends_with("be");
            let chars: Vec<_> = b
                .chunks_exact(2)
                .map(|p| {
                    if be {
                        u16::from_be_bytes([p[0], p[1]])
                    } else {
                        u16::from_le_bytes([p[0], p[1]])
                    }
                })
                .collect();
            let text = chars.strip_prefix(&[0xfeff]).unwrap_or(&chars);
            if fatal {
                String::from_utf16(text).ok()
            } else {
                Some(String::from_utf16_lossy(text))
            }
        }
        "windows-1251" | "cp1251" => shell::cyrillic(b),
        _ => {
            let b = b.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(b);
            if fatal {
                std::str::from_utf8(b).ok().map(str::to_owned)
            } else {
                Some(String::from_utf8_lossy(b).into_owned())
            }
        }
    }
}

fn install(
    ctx: &Ctx<'_>,
    page: &str,
    saved: &str,
    hwnd: isize,
    start: Instant,
    store: Rc<RefCell<Option<String>>>,
    zoom: Rc<Cell<u16>>,
    send: Rc<dyn Fn(Host)>,
) -> rquickjs::Result<()> {
    let g = ctx.globals();
    g.set(
        "__zoom",
        Func::from(move |percent: u16| {
            if (80..=150).contains(&percent) && percent % 10 == 0 {
                zoom.set(percent);
            }
        }),
    )?;
    g.set("__template", page)?;
    g.set("__saved", saved)?;
    g.set(
        "__clock",
        Func::from(move || start.elapsed().as_secs_f64() * 1000.),
    )?;
    g.set(
        "atob",
        Func::from(|s: String| -> String {
            STANDARD
                .decode(s)
                .unwrap_or_default()
                .into_iter()
                .map(char::from)
                .collect()
        }),
    )?;
    g.set(
        "__random",
        Func::from(|n: u32| -> String {
            if n > 4096 {
                return String::new();
            }
            let mut bytes = vec![0u8; n as usize];
            if getrandom::fill(&mut bytes).is_err() {
                return String::new();
            }
            use std::fmt::Write;
            let mut out = String::with_capacity(n as usize * 2);
            for b in bytes {
                let _ = write!(out, "{b:02x}");
            }
            out
        }),
    )?;
    g.set("__url", Func::from(url_fields))?;
    g.set("__decode", Func::from(decode))?;
    g.set(
        "__copy",
        Func::from(move |text: String| hwnd != 0 && shell::copy(hwnd, &text)),
    )?;
    g.set(
        "__paste",
        Func::from(move || {
            if hwnd == 0 {
                String::new()
            } else {
                shell::paste(hwnd)
            }
        }),
    )?;
    g.set(
        "__fault",
        Func::from(|_message: String| {
            #[cfg(test)]
            eprintln!("UI error: {_message}");
        }),
    )?;
    g.set(
        "__save",
        Func::from(move |s: String| {
            if s.len() <= 1024 * 1024 {
                *store.borrow_mut() = Some(s)
            }
        }),
    )?;
    let emit = send.clone();
    g.set(
        "__request",
        Func::from(move |id: u32, p: String, m: String, h: String, b: String| {
            emit(Host::Request(id, p, m, h, b))
        }),
    )?;
    let emit = send.clone();
    g.set("__ipc", Func::from(move |s: String| emit(Host::Ipc(s))))?;
    let emit = send.clone();
    g.set(
        "__navigate",
        Func::from(move |s: String| emit(Host::Navigate(s))),
    )?;
    let emit = send.clone();
    g.set("__reload", Func::from(move || emit(Host::Reload)))?;
    // Media Foundation can finish preparing an old source after logout.
    // Never hand the replacement controller an ID from its predecessor.
    static NEXT_MEDIA: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    g.set(
        "__nextMediaId",
        Func::from(|| NEXT_MEDIA.fetch_add(1, std::sync::atomic::Ordering::Relaxed)),
    )?;
    g.set(
        "__choose",
        Func::from(move |id: u32, s: String| send(Host::Choose(id, s))),
    )?;
    Ok(())
}

#[cfg(test)]
fn err(label: &str, e: impl std::fmt::Display) -> io::Error {
    io::Error::other(format!("{label}: {e}"))
}
#[cfg(not(test))]
fn err(label: &str, _e: impl std::fmt::Display) -> io::Error {
    // Don't expose request arguments, account contents or tokens.
    io::Error::other(format!("Ошибка в интерфейсе soundwave ({label})."))
}

fn modules(ctx: &Ctx<'_>) -> io::Result<()> {
    let eval = |name: &str, s: &str| ctx.eval::<(), _>(s).catch(ctx).map_err(|e| err(name, e));
    macro_rules! load { ($($f:literal),+)=>{$(eval($f,include_str!($f))?;)+} }
    eval(
        "numbers",
        "globalThis.Intl={NumberFormat:class{format(x){return String(+Number(x).toFixed(6))}}}",
    )?;
    load!(
        "generated/tree.js",
        "platform.js",
        "controls.js",
        "style.js",
        "listbox.js",
        "input.js",
        "library.js"
    );
    eval("panels", "__native.panels=Object.create(null)")?;
    macro_rules! panel {
        ($name:literal) => {
            eval(
                $name,
                concat!(
                    "__native.panels['/",
                    $name,
                    ".css']=()=>{};\n__native.panels['/",
                    $name,
                    ".js']=()=>{\n",
                    include_str!(concat!("../", $name, ".js")),
                    "\n};"
                ),
            )?;
        };
    }
    panel!("direct");
    panel!("import-formats");
    panel!("import-matches");
    panel!("playlist-import");
    macro_rules! rules {
        ($file:literal) => {
            eval(
                $file,
                concat!(
                    "((add,has,ancestor,parent,prev,sibling)=>{",
                    include_str!($file),
                    "\n})(...__native.rules)"
                ),
            )?;
        };
    }
    rules!("generated/rules.js");
    load!(
        "../discord.js",
        "../windows-audio.js",
        "../playback.js",
        "../mix.js",
        "../wave.js",
        "../overview.js",
        "../playlist-library.js",
        "../explore.js",
        "../player.js",
        "../wave-panel.js",
        "../vape.js",
        "../names.js",
        "../settings.js",
        "../rooms.js",
        "../onboarding.js",
        "../updates.js"
    );
    eval("social", include_str!("../social.js"))?;
    load!("../links.js");
    eval("start", "__native.start()")
}

impl NativeUi {
    pub fn new(
        page: &str,
        prefs: PathBuf,
        hwnd: isize,
        send: impl Fn(Host) + 'static,
    ) -> io::Result<Self> {
        let start = Instant::now();
        let runtime = Runtime::new().map_err(|e| err("runtime", e))?;
        runtime.set_max_stack_size(2 * 1024 * 1024);
        runtime.set_memory_limit(144 * 1024 * 1024);
        runtime.set_gc_threshold(12 * 1024 * 1024);
        let context = Context::full(&runtime).map_err(|e| err("context", e))?;
        let saved = preferences::open(&prefs);
        let zoom = Rc::new(Cell::new(100));
        let pending = Rc::new(RefCell::new(saved.dirty.then(|| saved.data.clone())));
        context.with(|ctx| -> io::Result<()> {
            install(
                &ctx,
                page,
                &saved.data,
                hwnd,
                start,
                pending.clone(),
                zoom.clone(),
                Rc::new(send),
            )
            .catch(&ctx)
            .map_err(|e| err("init", e))?;
            modules(&ctx)
        })?;
        let ui = Self {
            context,
            runtime,
            prefs,
            zoom,
            pending,
            save_at: None,
            deferred: saved.deferred,
            writer: None,
        };
        ui.drain();
        Ok(ui)
    }

    pub(super) fn call<A, T>(&self, name: &str, args: A) -> io::Result<T>
    where
        A: for<'a> IntoArgs<'a>,
        T: for<'a> FromJs<'a>,
    {
        self.context.with(|ctx| {
            let result = (|| -> rquickjs::Result<T> {
                let n: Object = ctx.globals().get("__native")?;
                let f: Function = n.get(name)?;
                f.call(args)
            })();
            result.catch(&ctx).map_err(|e| err(name, e))
        })
    }

    pub(super) fn send<A: for<'a> IntoArgs<'a>>(&self, name: &str, args: A) {
        if let Err(_e) = self.call::<_, ()>(name, args) {
            #[cfg(test)]
            eprintln!("UI: {_e}");
        }
    }

    fn drain(&self) {
        for _ in 0..256 {
            match self.runtime.execute_pending_job() {
                Ok(false) => break,
                Ok(true) => (),
                Err(e) => e.0.with(|ctx| {
                    let _ex = ctx.catch();
                    #[cfg(test)]
                    eprintln!("Unhandled UI job: {_ex:?}");
                }),
            }
        }
    }

    pub fn emit(&self, channel: &str, value: &str) {
        self.send("emit", (channel, value))
    }
    pub fn reply(&self, id: u32, status: u16, body: Vec<u8>) {
        self.send(
            "reply",
            (id, status, String::from_utf8(body).unwrap_or_default()),
        );
    }
    pub fn choice(&self, id: u32, result: shell::Choice) {
        match result {
            shell::Choice::Cancel => self.send("choice", (id, "cancel")),
            shell::Choice::Unreadable => self.send("choice", (id, "error")),
            shell::Choice::File(name, data) => {
                // Transfer a bounded buffer into QuickJS without a base64 string,
                // or millions of temporary JS numbers for a large playlist.
                let result = self.context.with(|ctx| -> rquickjs::Result<()> {
                    let n: Object = ctx.globals().get("__native")?;
                    let f: Function = n.get("choice")?;
                    let bytes = TypedArray::<u8>::new(ctx, data)?;
                    f.call((id, "file", name, bytes))
                });
                if result.is_err() {
                    self.send("choice", (id, "error"));
                }
            }
        }
    }
    pub fn resize(&self, w: f32, h: f32, dpi: f32, reduce: bool) {
        self.send("resize", (w, h, dpi, reduce))
    }
    pub fn visibility(&self, visible: bool, focused: bool) {
        self.send("visibility", (visible, focused));
        if !visible {
            self.runtime.run_gc()
        }
    }

    pub(super) fn snapshot(&self, force: bool) -> io::Result<String> {
        self.drain();
        self.call("snapshot", (force,))
    }

    pub fn pump(&mut self) {
        self.drain();
        self.send("runTimers", ());
        self.drain();
        if self.writer.is_some() || self.pending.borrow().is_some() {
            let when = *self
                .save_at
                .get_or_insert_with(|| Instant::now() + Duration::from_millis(350));
            if Instant::now() >= when {
                self.persist(false)
            }
        }
    }

    pub fn deadline(&self) -> Option<Instant> {
        if self.runtime.is_job_pending() {
            return Some(Instant::now());
        }
        let ms = self.call::<_, f64>("deadline", ()).unwrap_or(-1.);
        let when = (ms >= 0.)
            .then(|| Instant::now() + Duration::from_millis(ms.clamp(1., 86400000.) as u64));
        when.into_iter().chain(self.save_at).min()
    }

    pub fn flush(&mut self) {
        self.persist(true);
    }

    fn persist(&mut self, closing: bool) {
        self.save_at = None;
        // Don't wait for antivirus/file-system I/O in the Windows message loop.
        // At most one write is in flight. Any later change supersedes it.
        if !closing && self.writer.as_ref().is_some_and(|job| !job.is_finished()) {
            self.save_at = Some(Instant::now() + Duration::from_millis(200));
            return;
        }
        if let Some(writer) = self.writer.take() {
            if let Ok(Err(failed)) = writer.join() {
                self.pending.borrow_mut().get_or_insert(failed);
                if !closing {
                    self.save_at = Some(Instant::now() + Duration::from_secs(3));
                    return;
                }
            }
        }
        let Some(s) = self.pending.take() else { return };
        if self.prefs.as_os_str().is_empty() {
            return;
        }
        let path = self.prefs.clone();
        let deferred = self.deferred;
        if !closing {
            let next = s.clone();
            if let Ok(job) = std::thread::Builder::new()
                .name("soundwave-settings".into())
                .spawn(move || preferences::store(&path, &next, deferred).map_err(|_| next))
            {
                self.writer = Some(job);
                self.save_at = Some(Instant::now() + Duration::from_millis(350));
                return;
            }
        }
        if preferences::store(&self.prefs, &s, deferred).is_err() {
            self.pending.replace(Some(s));
            self.save_at = Some(Instant::now() + Duration::from_secs(3));
        }
    }

    #[cfg(test)]
    pub(super) fn eval<T: for<'js> FromJs<'js>>(&self, script: &str) -> T {
        let result = self
            .context
            .with(|ctx| ctx.eval::<T, _>(script).catch(&ctx).unwrap());
        self.drain();
        result
    }
}
