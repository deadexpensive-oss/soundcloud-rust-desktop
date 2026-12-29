use std::{
    fs, io,
    path::PathBuf,
    sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TryRecvError, TrySendError},
    sync::Arc,
    time::Duration,
};

use crate::desktop::RequestAsyncResponder;
use http::Request;
use hyper_util::client::proxy::matcher::Matcher;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use ureq::http::Method;
use url::Url;

use crate::{
    account::{PendingLogin, Session, Token},
    desktop::response,
};

mod authorization;
mod discovery;
mod social;
use discovery::{Discover, Follow};
mod network;
mod playback;
mod streams;
pub(crate) use network::MediaRoute;
pub(crate) use playback::{is_media as is_soundcloud_media, is_media_resource};
mod playlists;
use authorization::{broker_error_message, Authorization};
use playback::StreamRequest;
use playlists::PlaylistEdit;

const API: &str = "https://api.soundcloud.com";

pub struct Catalog {
    jobs: Option<SyncSender<Job>>,
    streams: streams::Lane,
    network: network::Settings,
    social: social::Client,
}

struct Job {
    route: Route,
    responder: RequestAsyncResponder,
    stream_owner: Option<social::Member>,
}

enum Route {
    LinkSoundwave,
    CheckProfile(network::Mode),
    Status,
    Login,
    CancelLogin,
    Disconnect,
    Stream(StreamRequest),
    Resolve(StreamRequest),
    EditPlaylist(PlaylistEdit),
    DeletePlaylist(playlists::DeletePlaylist),
    Follow(Follow),
    SetTrackLike { id: u64, liked: bool },
    Resource { url: Url, kind: Resource },
}

#[derive(Clone, Copy)]
enum Resource {
    RoomTrack(u64),
    Discover(Discover),
    Search,
    Trending,
    Related,
    LikeStates,
    Tracks,
    SystemPlaylistTracks,
    PlaylistCover,
    Playlists,
    Profile { via: Option<network::Mode> },
}

#[derive(Serialize)]
struct NextPage {
    key: String,
    value: String,
}

struct Api {
    transport: network::Transport,
    auth: Authorization,
    social: social::Client,
    member: Option<social::Member>,
    checked_scope: Option<String>,
    path: PathBuf,
    account: Option<Arc<Session>>,
    vault_unavailable: bool,
    guest: Option<Session>,
    pending: Option<PendingLogin>,
    login_exchange: Option<Receiver<Result<Token, ureq::Error>>>,
    login_error: Option<&'static str>,
}

fn proxy_for(target: &str, system_proxy: &Matcher) -> Option<ureq::Proxy> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    // Let the destination-aware matcher apply Windows exclusions, NO_PROXY
    // and HTTPS_PROXY precedence. An HTTP-only variable is not an HTTPS route.
    let destination = target.parse().ok()?;
    let resolved = system_proxy.intercept(&destination)?;
    let proxy = ureq::Proxy::new(&resolved.uri().to_string()).ok()?;
    if let Some((user, password)) = resolved.raw_auth() {
        return ureq::Proxy::builder(proxy.protocol())
            .host(proxy.host())
            .port(proxy.port())
            .username(user)
            .password(password)
            .build()
            .ok();
    }
    if let Some(auth) = resolved.basic_auth() {
        let pair = STANDARD
            .decode(auth.to_str().ok()?.strip_prefix("Basic ")?)
            .ok()?;
        let (user, password) = std::str::from_utf8(&pair).ok()?.split_once(':')?;
        return ureq::Proxy::builder(proxy.protocol())
            .host(proxy.host())
            .port(proxy.port())
            .username(user)
            .password(password)
            .build()
            .ok();
    }
    // In a Windows map "https=127.0.0.1:port", https denotes the
    // destination. An unqualified endpoint speaks HTTP CONNECT. Never
    // reinterpret an explicitly configured TLS proxy as plain HTTP.
    if proxy.protocol() == ureq::ProxyProtocol::Https
        && destination.scheme_str() == Some("https")
        && std::env::var_os("HTTPS_PROXY").is_none()
    {
        if let Ok(settings) = windows_registry::CURRENT_USER
            .open(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        {
            if settings.get_u32("ProxyEnable").unwrap_or(0) != 0 {
                if let Ok(map) = settings.get_string("ProxyServer") {
                    if let Some(connect) = windows_connect(&map, &proxy) {
                        return Some(connect);
                    }
                }
            }
        }
    }
    Some(proxy)
}

fn windows_connect(map: &str, resolved: &ureq::Proxy) -> Option<ureq::Proxy> {
    let endpoint = map
        .split(';')
        .rev()
        .find_map(|value| value.trim().strip_prefix("https="))?;
    let authority = endpoint.parse::<ureq::http::uri::Authority>().ok()?;
    if authority.as_str().contains('@')
        || !authority.host().eq_ignore_ascii_case(resolved.host())
        || authority.port_u16() != Some(resolved.port())
    {
        return None;
    }
    ureq::Proxy::new(&format!("http://{authority}")).ok()
}

pub(crate) fn agent_for(target: &str, system_proxy: &Matcher) -> ureq::Agent {
    new_agent(proxy_for(target, system_proxy))
}

fn new_agent(proxy: Option<ureq::Proxy>) -> ureq::Agent {
    ureq::Agent::new_with_config(request_config(proxy))
}

fn request_config(proxy: Option<ureq::Proxy>) -> ureq::config::Config {
    ureq::Agent::config_builder()
        .proxy(proxy)
        .timeout_global(Some(Duration::from_secs(12)))
        .max_redirects(0)
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
}

impl Catalog {
    pub fn icon_access(&self) -> impl Fn() -> bool + 'static {
        let social = self.social.clone();
        move || social.member().is_some_and(|member| member.premium())
    }

    pub(crate) fn requires_login(&self) -> bool {
        social::required()
    }

    pub(crate) fn media_route(&self) -> MediaRoute {
        self.network.media_route()
    }

    pub fn open(directory: PathBuf) -> io::Result<Self> {
        let proxy = Matcher::from_system();
        let mut network = network::Settings::open(&directory);
        let social = social::Client::open(directory.clone(), network.account_route());
        network.access = social.catalog_access();
        let streams = streams::Lane::default();
        let jobs = if let Some(auth) = Authorization::load(&directory, &proxy)? {
            fs::create_dir_all(&directory)?;
            let session_lock = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(directory.join("account.lock"))?;
            session_lock.try_lock().map_err(|error| {
                io::Error::other(format!("Этот профиль SoundCloud уже открыт. {error}"))
            })?;
            let (send, receive) = mpsc::sync_channel::<Job>(3);
            let transport = network.transport(&proxy);
            let identity = social.clone();
            let verified = streams.verified.clone();
            std::thread::Builder::new()
                .name("soundcloud-api".into())
                .spawn(move || {
                    let _session_lock = session_lock;
                    let path = directory.join("account.dat");
                    let account = if social::required() {
                        Ok(None)
                    } else {
                        Session::load(&path, auth.session_key())
                    };
                    let mut api = Api {
                        transport,
                        auth,
                        social: identity,
                        member: None,
                        checked_scope: None,
                        path,
                        vault_unavailable: account.is_err(),
                        account: account.ok().flatten().map(Arc::new),
                        guest: None,
                        pending: None,
                        login_exchange: None,
                        login_error: None,
                    };

                    loop {
                        let job = if api.pending.is_some() || api.login_exchange.is_some() {
                            api.sync_member();
                            api.poll_login();
                            match receive.recv_timeout(Duration::from_millis(150)) {
                                Ok(job) => job,
                                Err(RecvTimeoutError::Timeout) => continue,
                                Err(RecvTimeoutError::Disconnected) => break,
                            }
                        } else {
                            let Ok(job) = receive.recv() else { break };
                            job
                        };
                        if matches!(
                            job.route,
                            Route::Disconnect | Route::Login | Route::LinkSoundwave
                        ) {
                            verified.clear();
                        }
                        api.handle(job);
                        verified.update(&api);
                    }
                })?;
            Some(send)
        } else {
            None
        };
        Ok(Self {
            jobs,
            streams,
            network,
            social,
        })
    }

    pub fn handle(&self, request: &Request<Vec<u8>>, responder: RequestAsyncResponder) {
        if request.uri().path().starts_with("/api/social/")
            && request.uri().path() != "/api/social/link"
        {
            self.social.handle(request, responder);
            return;
        }
        if let Some(path) = request.uri().path().strip_prefix("/artwork/") {
            self.network.artwork(path, responder);
            return;
        }
        if matches!(
            request.uri().path(),
            "/api/network" | "/api/network/check" | "/api/network/account"
        ) {
            self.network.handle(request, responder);
            return;
        }
        let Some(jobs) = &self.jobs else {
            if request.uri().path() == "/api/status" {
                reply(
                    responder,
                    200,
                    json!({ "configured": false, "connected": false, "pending": false }),
                );
            } else {
                fail(
                    responder,
                    503,
                    "Для этой функции требуется зарегистрированное API-приложение SoundCloud.",
                );
            }
            return;
        };

        let route = if request.uri().path() == "/api/social/link"
            && request.method() == "POST"
            && request.uri().query().is_none()
            && request.body() == b"{}"
        {
            Some(Route::LinkSoundwave)
        } else {
            parse_route(request)
        };
        let Some(route) = route else {
            fail(responder, 400, "Неизвестный или некорректный запрос.");
            return;
        };
        let stream_owner = if matches!(route, Route::Stream(_)) {
            self.social.member()
        } else {
            None
        };
        let job = Job {
            route,
            responder,
            stream_owner,
        };
        if let Some(job) = self
            .streams
            .dispatch(job, jobs, &self.network, &self.social)
        {
            submit(jobs, job);
        }
    }
}

fn submit(jobs: &SyncSender<Job>, job: Job) {
    if let Err(TrySendError::Full(job) | TrySendError::Disconnected(job)) = jobs.try_send(job) {
        fail(
            job.responder,
            503,
            "Подождите завершения текущего запроса и повторите.",
        );
    }
}

impl Api {
    fn sync_member(&mut self) {
        if !social::required() {
            return;
        }
        let member = self.social.member();
        let changed = self.member.as_ref().map(social::Member::session)
            != member.as_ref().map(social::Member::session);
        let unlinked = self.member.as_ref().is_some_and(|m| m.linked.is_some())
            && member.as_ref().is_some_and(|m| m.linked.is_none());
        if changed || unlinked {
            self.cancel_login();
            self.account = None;
            self.vault_unavailable = false;
            self.checked_scope = None;
            if let Some(next) = &member {
                self.path = next.path(self.path.parent().expect("account directory"));
                self.restore_session();
            }
        }
        self.member = member;
    }

    fn restore_session(&mut self) {
        let loaded = Session::load(&self.path, self.auth.session_key());
        self.vault_unavailable = loaded.is_err();
        self.account = loaded.ok().flatten().map(Arc::new);
    }

    fn profile_matches(&self) -> bool {
        self.account.is_some()
            && self.checked_scope.is_some()
            && self.member.as_ref().and_then(|m| m.linked.as_ref()) == self.checked_scope.as_ref()
    }

    fn update_network(&mut self) {
        let system_proxy = Matcher::from_system();
        self.transport.refresh(&system_proxy);
        self.auth
            .update_network(self.transport.mode(), &system_proxy);
    }

    fn handle(
        &mut self,
        Job {
            route,
            responder,
            stream_owner,
        }: Job,
    ) {
        let retry = self.vault_unavailable;
        self.sync_member();
        if retry
            && self.vault_unavailable
            && matches!(route, Route::Status)
            && self.pending.is_none()
            && self.login_exchange.is_none()
        {
            self.restore_session();
        }
        if social::required() {
            if self.member.is_none() {
                fail(responder, 401, "Войдите в soundwave заново.");
                return;
            }
            if matches!(route, Route::Stream(_))
                && !streams::same_owner(stream_owner.as_ref(), self.member.as_ref())
            {
                fail(
                    responder,
                    409,
                    "Профиль SoundCloud изменился. Открой список заново.",
                );
                return;
            }
            if !matches!(
                route,
                Route::Status
                    | Route::Login
                    | Route::CancelLogin
                    | Route::Disconnect
                    | Route::LinkSoundwave
                    | Route::CheckProfile(_)
                    | Route::Resource {
                        kind: Resource::Profile { .. },
                        ..
                    }
            ) && !self.profile_matches()
            {
                fail(responder, 401, "Подключите свой профиль SoundCloud.");
                return;
            }
        }
        if self.auth.hosted()
            && self.account.is_none()
            && !matches!(
                route,
                Route::Status | Route::Login | Route::CancelLogin | Route::Disconnect
            )
        {
            fail(
                responder,
                401,
                "Войдите в SoundCloud, чтобы открыть каталог и библиотеку.",
            );
            return;
        }
        match route {
            Route::CheckProfile(mode) => {
                // Explicit read-only diagnostic: no refresh, no session writes,
                // no change to the saved connection or the verified account.
                let Some(session) = self.account.as_ref().filter(|s| !s.expired()) else {
                    fail(
                        responder,
                        401,
                        "Сначала обнови вход в SoundCloud. Текущие настройки сохранены.",
                    );
                    return;
                };
                let header = zeroize::Zeroizing::new(format!(
                    "OAuth {}",
                    session.token.access_token.as_str()
                ));
                match self
                    .transport
                    .profile_using(mode, &header, &Matcher::from_system())
                {
                    Ok((user, backup)) => {
                        let linked = self
                            .member
                            .as_ref()
                            .and_then(|member| member.linked.as_deref());
                        match profile_status(&user, linked, backup) {
                            Ok(value) => reply(responder, 200, value),
                            Err((code, message)) => fail(responder, code, message),
                        }
                    }
                    Err(error) => {
                        let (code, message) = describe_error(&error);
                        let message = if code == 401 {
                            "SoundCloud не принял текущую сессию. Обнови вход."
                        } else {
                            message
                        };
                        reply(
                            responder,
                            code,
                            json!({"error":message,"retryAfter":network::retry_after(&error)}),
                        );
                    }
                }
            }
            Route::LinkSoundwave => {
                let Some(member) = &self.member else {
                    fail(responder, 401, "unauthorized");
                    return;
                };
                if member.linked.is_some() {
                    fail(responder, 409, "soundcloud_mismatch");
                    return;
                }
                let owner = member.clone();
                if self.account.is_none() || self.checked_scope.is_none() {
                    fail(responder, 403, "soundcloud_required");
                    return;
                }
                self.update_network();
                match self.authorization(true, false) {
                    Ok(header) => self.social.link(owner, header, responder),
                    Err(ureq::Error::StatusCode(401)) => {
                        fail(responder, 403, "soundcloud_required")
                    }
                    Err(ureq::Error::StatusCode(429)) => fail(responder, 429, "soundcloud_limited"),
                    Err(_) => fail(responder, 503, "soundcloud_unavailable"),
                }
            }
            Route::Status => reply(
                responder,
                200,
                json!({
                    "configured": true, "connected": self.account.is_some(),
                    "vaultUnavailable": self.vault_unavailable,
                    "pending": self.pending.is_some() || self.login_exchange.is_some(),
                    "exchanging": self.login_exchange.is_some(), "error": self.login_error,
                    "authorization_url": self.pending.as_ref().map(PendingLogin::authorization),
                }),
            ),
            Route::Login => {
                if self.pending.is_some() || self.login_exchange.is_some() || self.account.is_some()
                {
                    fail(responder, 409, "Вход уже начат или аккаунт подключён.");
                    return;
                }
                self.login_error = None;
                self.update_network();
                let client_id = match self.auth.client_id() {
                    Ok(id) => id,
                    Err(error) => {
                        fail(responder, 503, broker_error_message(&error));
                        return;
                    }
                };
                match PendingLogin::start(&client_id) {
                    Ok(login) => {
                        let data =
                            json!({ "pending": true, "authorization_url": login.authorization() });
                        self.pending = Some(login);
                        reply(responder, 202, data);
                    }
                    Err(error) => fail(responder, 502, error),
                }
            }
            Route::CancelLogin => {
                self.cancel_login();
                reply(responder, 200, json!({ "pending": false }));
            }
            Route::Disconnect => self.disconnect(responder),
            Route::Follow(change) => {
                if self.account.is_none() {
                    fail(responder, 401, "Войдите в аккаунт SoundCloud.");
                    return;
                }
                match self.set_following(change) {
                    Ok(body) => reply(responder, 200, body),
                    Err(error) => {
                        let (code, message) = describe_error(&error);
                        fail(responder, code, message);
                    }
                }
            }
            Route::SetTrackLike { id, liked } => {
                if self.account.is_none() {
                    fail(responder, 401, "Войдите в аккаунт SoundCloud.");
                    return;
                }
                let result = self.authenticated(|api, header| {
                    let url = format!("{API}/likes/tracks/soundcloud:tracks:{id}");
                    let method = if liked { Method::POST } else { Method::DELETE };
                    let response = api.transport.request(method, &url, header, None)?;
                    if response.status().is_success() {
                        Ok(())
                    } else {
                        Err(ureq::Error::StatusCode(response.status().as_u16()))
                    }
                });
                match result {
                    Ok(()) => reply(responder, 200, json!({ "liked": liked })),
                    Err(error) => {
                        let (code, message) = describe_error(&error);
                        fail(responder, code, message);
                    }
                }
            }
            Route::DeletePlaylist(deletion) => match self.delete_playlist(&deletion) {
                Ok(()) => reply(responder, 200, json!({"deleted": true})),
                Err(error) => {
                    let (code, message) = match error {
                        ureq::Error::StatusCode(403) => {
                            (403, "Можно удалять только свои плейлисты.")
                        }
                        ureq::Error::StatusCode(404) => {
                            (404, "Плейлист уже недоступен. Обнови список.")
                        }
                        ureq::Error::StatusCode(409) => {
                            (409, "Профиль или плейлист изменился. Открой его заново.")
                        }
                        _ => describe_error(&error),
                    };
                    fail(responder, code, message);
                }
            },
            Route::EditPlaylist(edit) => {
                if self.account.is_none() {
                    fail(responder, 401, "Войдите в аккаунт SoundCloud.");
                    return;
                }
                match self.authenticated(|api, header| api.edit_playlist(&edit, header)) {
                    Ok(changed) => reply(
                        responder,
                        200,
                        json!({
                            "added": changed && !edit.remove,
                            "removed": changed && edit.remove,
                        }),
                    ),
                    Err(error) => {
                        let (code, message) = match error {
                            ureq::Error::StatusCode(403 | 404) => {
                                (403, "SoundCloud не разрешил изменить этот плейлист.")
                            }
                            ureq::Error::StatusCode(409) => (409,
                                "SoundCloud вернул неполный состав плейлиста. Плейлист не изменён."),
                            ureq::Error::StatusCode(412) => (409,
                                "Плейлист изменился. Повторите попытку."),
                            ureq::Error::StatusCode(400 | 422) => (422,
                                "SoundCloud не принял трек. Проверьте доступ к треку и размер плейлиста."),
                            _ => describe_error(&error),
                        };
                        fail(responder, code, message);
                    }
                }
            }
            Route::Stream(source) => {
                let result =
                    self.authenticated(|api, header| api.resolve_playback(&source, header));
                streams::respond(&self.social, stream_owner.as_ref(), responder, result);
            }
            Route::Resolve(source) => {
                match self.authenticated(|api, header| api.inspect_source(&source, header)) {
                    Ok(result) => reply(responder, 200, result),
                    Err(ureq::Error::StatusCode(404)) => {
                        fail(responder, 404, "Запись или подборка SoundCloud недоступна.");
                    }
                    Err(error) => {
                        let (code, message) = describe_error(&error);
                        fail(responder, code, message);
                    }
                }
            }
            Route::Resource { url, kind } => {
                let account_required = match kind {
                    Resource::Search | Resource::Trending | Resource::Related => false,
                    Resource::Discover(request) => request.needs_account(),
                    _ => true,
                };
                if account_required && self.account.is_none() {
                    fail(responder, 401, "Войдите в аккаунт SoundCloud.");
                    return;
                }
                match self.get_resource(&url, kind) {
                    Ok(result) => {
                        if matches!(kind, Resource::Profile { .. }) {
                            self.checked_scope = result["waveScope"].as_str().map(str::to_owned);
                        }
                        reply(responder, 200, result)
                    }
                    Err(error) if network::retry_after(&error).is_some() => {
                        reply(
                            responder,
                            429,
                            json!({
                                "error":"SoundCloud временно ограничил запросы.",
                                "retryAfter":network::retry_after(&error)
                            }),
                        );
                    }
                    Err(error)
                        if (matches!(kind, Resource::Search) || url.path() == "/playlists")
                            && search_can_retry(&error) =>
                    {
                        reply(
                            responder,
                            503,
                            json!({
                                "error": "SoundCloud временно не отвечает на поиск.",
                                "retryable": true,
                            }),
                        );
                    }
                    Err(error) => {
                        let (code, message) = resource_error(&error, kind, self.account.is_some());
                        let connection = matches!(&error, ureq::Error::Other(inner)
                            if inner.downcast_ref::<network::Issue>().is_some());
                        reply(
                            responder,
                            code,
                            json!({"error":message, "connection":connection}),
                        );
                    }
                }
            }
        }
    }

    fn poll_login(&mut self) {
        if let Some(exchange) = &self.login_exchange {
            match exchange.try_recv() {
                Ok(result) => {
                    self.login_exchange = None;
                    self.finish_login(result);
                }
                Err(TryRecvError::Disconnected) => {
                    self.login_exchange = None;
                    self.login_error = Some("Не удалось завершить вход. Повторите попытку.");
                }
                Err(TryRecvError::Empty) => {}
            }
            return;
        }
        let Some(result) = self.pending.as_ref().and_then(PendingLogin::poll) else {
            return;
        };
        self.pending = None;
        let callback = match result {
            Ok(callback) => callback,
            Err(error) => {
                self.login_error = Some(error);
                return;
            }
        };
        self.update_network();
        let auth = self.auth.clone();
        let (send, receive) = mpsc::channel();
        match std::thread::Builder::new()
            .name("soundcloud-login".into())
            .spawn(move || {
                let _ = send.send(auth.exchange(&callback));
            }) {
            Ok(_) => self.login_exchange = Some(receive),
            Err(_) => self.login_error = Some("Не удалось запустить завершение входа."),
        }
    }

    fn finish_login(&mut self, result: Result<Token, ureq::Error>) {
        self.checked_scope = None;
        match result {
            Ok(token) => {
                let session = Session::new(self.auth.session_key(), token);
                if session.save(&self.path).is_err() {
                    self.login_error =
                        Some("Вход выполнен. Сессию не удалось сохранить между запусками.");
                }
                self.vault_unavailable = false;
                self.account = Some(Arc::new(session));
            }
            Err(error) => {
                self.login_error = Some(if self.auth.hosted() {
                    broker_error_message(&error)
                } else {
                    "SoundCloud отклонил завершение входа. Проверьте ключ и адрес возврата."
                });
            }
        }
    }

    fn get_resource(&mut self, url: &Url, kind: Resource) -> Result<Value, ureq::Error> {
        // The user explicitly requested a one-off check before saving a new route.
        // Only /me is allowed, and the token stays in the native client.
        if let Resource::Profile { via: Some(mode) } = kind {
            let system = Matcher::from_system();
            let (profile, _) = self.authenticated(|api, header| {
                if mode == network::Mode::System
                    && !matches!(
                        api.transport.mode(),
                        network::Mode::Relay | network::Mode::Direct
                    )
                {
                    return Err(ureq::Error::StatusCode(409));
                }
                api.transport.profile_using(mode, header, &system)
            })?;
            if mode == network::Mode::System && self.transport.mode() == network::Mode::Relay {
                let linked = self
                    .member
                    .as_ref()
                    .and_then(|member| member.linked.as_deref());
                if profile_status(&profile, linked, true).is_ok() {
                    self.transport.reserve_checked(&system);
                }
            }
            return Ok(player_profile(&profile));
        }
        let result = match self.authenticated(|api, header| api.get_json(url, header)) {
            Err(ureq::Error::StatusCode(404))
                if matches!(kind, Resource::Discover(Discover::Following)) =>
            {
                return Ok(json!({ "following": false }));
            }
            // Some accounts have access to followed tracks but not to the activity feed.
            // An empty feed lets the home page use that alternative. Keep auth,
            // network and rate limit failures visible and retryable.
            Err(ureq::Error::StatusCode(400 | 403 | 404))
                if matches!(kind, Resource::Discover(Discover::Feed)) =>
            {
                return Ok(json!({ "tracks": [], "playlists": [] }));
            }
            Err(ureq::Error::StatusCode(403 | 404)) if matches!(kind, Resource::Related) => {
                return Ok(json!({ "tracks": [], "next": null }));
            }
            Err(ureq::Error::StatusCode(404)) if matches!(kind, Resource::Trending) => {
                return Ok(json!({ "tracks": [], "next": null }));
            }
            result => result?,
        };
        if let Resource::RoomTrack(expected) = kind {
            let item = track(&result)
                .filter(|v| {
                    v["public"] == true
                        && v["private"] == false
                        && v["urn"] == format!("soundcloud:tracks:{expected}")
                })
                .ok_or(ureq::Error::StatusCode(404))?;
            return Ok(json!({ "track": item }));
        }
        if let Resource::Discover(request) = kind {
            return Ok(request.response(url, &result));
        }
        if matches!(kind, Resource::Profile { .. }) {
            return Ok(player_profile(&result));
        }
        if matches!(kind, Resource::LikeStates) {
            let tracks = if result.get("urn").is_some() {
                vec![&result]
            } else {
                collection(&result).collect()
            };
            let states: serde_json::Map<String, Value> = tracks
                .into_iter()
                .filter_map(|item| {
                    let urn = item.get("urn")?.as_str()?;
                    let liked = item.get("user_favorite")?.as_bool()?;
                    Some((urn.to_owned(), json!(liked)))
                })
                .collect();
            return Ok(json!({ "states": states }));
        }
        let items = if matches!(
            kind,
            Resource::Trending | Resource::SystemPlaylistTracks | Resource::PlaylistCover
        ) {
            result.get("tracks").unwrap_or(&result)
        } else {
            &result
        };
        if matches!(kind, Resource::PlaylistCover) {
            let artwork = artwork_url(&result).or_else(|| collection(items).find_map(artwork_url));
            return Ok(json!({ "artwork": artwork }));
        }
        let next = result
            .get("next_href")
            .and_then(Value::as_str)
            .and_then(|href| next_page(url, href));
        let items: Vec<_> = collection(items)
            .filter_map(|item| match kind {
                Resource::Playlists => playlist(item),
                _ => track(item),
            })
            .collect();

        let key = if matches!(kind, Resource::Playlists) {
            "playlists"
        } else {
            "tracks"
        };
        let mut output = json!({ "next": next });
        output[key] = json!(items);
        Ok(output)
    }

    fn authenticated<T>(
        &mut self,
        request: impl Fn(&Self, &str) -> Result<T, ureq::Error>,
    ) -> Result<T, ureq::Error> {
        self.update_network();
        let account = self.account.is_some();
        let cached = if account {
            self.account.as_deref()
        } else {
            self.guest.as_ref()
        }
        .is_some_and(|session| !session.expired());
        let header = self.authorization(account, false)?;
        match request(self, &header) {
            // Only refresh a cached token. If this call already renewed it,
            // a second rotation cannot make the resource accessible. A single
            // endpoint's refusal must never delete a newly issued grant.
            Err(ureq::Error::StatusCode(401)) if cached => {
                let header = self.authorization(account, true)?;
                request(self, &header)
            }
            result => result,
        }
    }

    fn get_json(&self, url: &Url, header: &str) -> Result<Value, ureq::Error> {
        self.transport
            .request(Method::GET, url.as_str(), header, None)?
            .body_mut()
            .with_config()
            .limit(8 * 1024 * 1024)
            .read_json()
    }

    fn authorization(
        &mut self,
        account: bool,
        force_refresh: bool,
    ) -> Result<zeroize::Zeroizing<String>, ureq::Error> {
        let stored = if account {
            self.account.as_deref()
        } else {
            self.guest.as_ref()
        };
        if let Some(session) = stored {
            if !force_refresh && !session.expired() {
                return Ok(zeroize::Zeroizing::new(format!(
                    "OAuth {}",
                    session.token.access_token.as_str()
                )));
            }
        }

        let refresh = stored
            .as_ref()
            .and_then(|session| session.token.refresh_token.as_ref())
            .map(|token| token.as_str());
        let next = match refresh {
            Some(refresh) => self.auth.refresh(refresh),
            None if account => Err(ureq::Error::StatusCode(401)),
            None => self.auth.new_guest_token(),
        };
        let token = match next {
            Err(ureq::Error::StatusCode(400 | 401)) if account => {
                self.account = None;
                let _ = fs::remove_file(&self.path);
                return Err(ureq::Error::StatusCode(401));
            }
            Err(ureq::Error::StatusCode(400 | 401)) if refresh.is_some() => {
                self.auth.new_guest_token()?
            }
            Err(ureq::Error::StatusCode(429)) => return Err(ureq::Error::StatusCode(429)),
            Err(_) if account && self.auth.hosted() => return Err(network::Issue::Broker.into()),
            result => result?,
        };
        let header = zeroize::Zeroizing::new(format!("OAuth {}", token.access_token.as_str()));
        let session = Session::new(self.auth.session_key(), token);
        if account {
            if session.save(&self.path).is_err() {
                self.login_error = Some("Сессию не удалось сохранить между запусками.");
            }
            self.account = Some(Arc::new(session));
        } else {
            self.guest = Some(session);
        }
        Ok(header)
    }

    fn cancel_login(&mut self) {
        self.pending = None;
        self.login_exchange = None;
        self.login_error = None;
    }

    fn disconnect(&mut self, responder: RequestAsyncResponder) {
        self.cancel_login();
        self.checked_scope = None;
        if let Err(error) = fs::remove_file(&self.path) {
            if error.kind() != io::ErrorKind::NotFound {
                fail(
                    responder,
                    500,
                    "Не удалось удалить локальную сессию. Повторите выход.",
                );
                return;
            }
        }
        self.vault_unavailable = false;
        let Some(session) = self.account.take() else {
            reply(
                responder,
                200,
                json!({ "connected": false, "revoked": true }),
            );
            return;
        };
        self.update_network();
        let revoked = self
            .transport
            .request(
                Method::POST,
                &format!("{API}/disconnect"),
                &format!("OAuth {}", session.token.access_token.as_str()),
                None,
            )
            .is_ok_and(|response| response.status().is_success());
        reply(
            responder,
            200,
            json!({ "connected": false, "revoked": revoked }),
        );
    }
}

fn collection(response: &Value) -> impl Iterator<Item = &Value> {
    response
        .as_array()
        .or_else(|| response.get("collection").and_then(Value::as_array))
        .into_iter()
        .flatten()
}

fn track(value: &Value) -> Option<Value> {
    let item = value.get("track").unwrap_or(value);
    if item.get("access").and_then(Value::as_str) != Some("playable")
        || item.get("streamable").and_then(Value::as_bool) == Some(false)
    {
        return None;
    }
    let mut url = Url::parse(item.get("permalink_url")?.as_str()?).ok()?;
    if url.scheme() != "https" || url.host_str() != Some("soundcloud.com") {
        return None;
    }
    if let Some(secret) = item
        .get("secret_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        url.query_pairs_mut().append_pair("secret_token", secret);
    }
    // Some lists still return only the numeric ID for the same recording.
    let urn = item
        .get("urn")
        .and_then(Value::as_str)
        .and_then(|urn| urn_id(urn, "soundcloud:tracks:"))
        .or_else(|| item.get("id")?.as_u64().filter(|id| *id != 0))
        .map(|id| format!("soundcloud:tracks:{id}"));
    Some(json!({
        "url": url.as_str(),
        "urn": urn,
        "title": item.get("title")?.as_str()?,
        "artist": item.pointer("/user/username").and_then(Value::as_str),
        "artistInfo": item.get("user").and_then(discovery::artist),
        "artist_urn": item.get("user_urn"),
        "likes": item.get("favoritings_count").or_else(|| item.get("likes_count")).and_then(Value::as_u64),
        "plays": item.get("playback_count").and_then(Value::as_u64),
        "date": discovery::release_date(item),
        "genre": item.get("genre").and_then(Value::as_str).map(|s| s.chars().take(80).collect::<String>()),
        "tags": item.get("tag_list").and_then(Value::as_str).map(|s| s.chars().take(240).collect::<String>()),
        "liked": item.get("user_favorite").and_then(Value::as_bool),
        "artist_url": item.pointer("/user/permalink_url").and_then(Value::as_str),
        "artwork": item.get("artwork_url"),
        "duration": item.get("duration"),
        "access": item.get("access"),
        "streamable": item.get("streamable"),
        "bpm": item.get("bpm").and_then(Value::as_f64).filter(|v| (20.0..=400.0).contains(v)),
        "keySignature": item.get("key_signature").and_then(Value::as_str).filter(|v| v.len() <= 32 && !v.contains(char::is_control)),
        "public": item.get("sharing").and_then(Value::as_str) == Some("public"),
        "private": item.get("sharing").and_then(Value::as_str) == Some("private") || url.query_pairs().any(|(key, _)| key == "secret_token"),
    }))
}

fn playlist(value: &Value) -> Option<Value> {
    let item = value.get("playlist").unwrap_or(value);
    let urn = item
        .get("urn")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            Some(format!(
                "soundcloud:playlists:{}",
                item.get("id")?.as_u64()?
            ))
        })?;
    Some(json!({
        "urn": urn,
        "title": item.get("title")?.as_str()?,
        "count": item.get("track_count"),
        "artwork": artwork_url(item)
            .or_else(|| collection(item.get("tracks").unwrap_or(&Value::Null)).find_map(artwork_url)),
        "artist": item.pointer("/user/username").and_then(Value::as_str),
        "artistInfo": item.get("user").and_then(discovery::artist),
        "date": item.get("liked_at").and_then(Value::as_str)
            .or_else(|| item.get("created_at").and_then(Value::as_str)),
    }))
}

// The cache namespace depends on the SoundCloud user, never on a display
// name, OAuth application, access token or shared relay.
fn profile_status(
    user: &Value,
    linked: Option<&str>,
    backup: bool,
) -> Result<Value, (u16, &'static str)> {
    let sanitized = player_profile(user);
    let scope = sanitized["waveScope"]
        .as_str()
        .ok_or((502, "Не удалось подтвердить профиль SoundCloud."))?;
    if linked.is_some_and(|expected| expected != scope) {
        return Err((
            409,
            "В SoundCloud открыт другой профиль. Проверь привязку аккаунта.",
        ));
    }
    Ok(json!({"ok":true, "backup":backup}))
}

fn player_profile(user: &Value) -> Value {
    let avatar = public_image(user.get("avatar_url"));
    let mut profile = json!({
        "username": user.get("username").and_then(Value::as_str),
        "avatar_url": avatar,
    });
    if let Some(id) = discovery::user_id(user) {
        let scope = Sha256::digest(format!("soundwave:recommendations:v1:{id}"));
        profile["waveScope"] = json!(format!("{scope:x}"));
    }
    profile
}

fn public_image(image: Option<&Value>) -> Option<String> {
    image
        .and_then(Value::as_str)
        .and_then(|raw| Url::parse(raw).ok())
        .filter(|url| {
            url.scheme() == "https"
                && url
                    .host_str()
                    .is_some_and(|host| host.ends_with(".sndcdn.com"))
                && url.port().is_none()
                && url.username().is_empty()
                && url.password().is_none()
                && !url.path().ends_with("/default_avatar_large.png")
        })
        .map(|mut url| {
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        })
}

fn artwork_url(value: &Value) -> Option<&str> {
    value
        .get("track")
        .unwrap_or(value)
        .get("artwork_url")?
        .as_str()
        .filter(|url| !url.is_empty())
}

#[derive(Deserialize)]
struct TrackLike {
    urn: String,
    liked: bool,
}

fn parse_route(request: &Request<Vec<u8>>) -> Option<Route> {
    let path = request.uri().path();
    if request.method() == "POST" {
        return match path {
            "/api/profile/check" if request.uri().query().is_none() => {
                network::Mode::profile_check(request.body()).map(Route::CheckProfile)
            }
            "/api/profile/relay" | "/api/profile/windows"
                if request.uri().query().is_none() && request.body().is_empty() =>
            {
                let mode = if path == "/api/profile/windows" {
                    network::Mode::System
                } else {
                    network::Mode::Relay
                };
                Some(Route::Resource {
                    url: Url::parse(&format!("{API}/me")).ok()?,
                    kind: Resource::Profile { via: Some(mode) },
                })
            }
            "/api/artist-follow" => Follow::parse(request.body()),
            "/api/login" => Some(Route::Login),
            "/api/cancel-login" => Some(Route::CancelLogin),
            "/api/disconnect" => Some(Route::Disconnect),
            "/api/playlists/delete" if request.uri().query().is_none() => Some(
                Route::DeletePlaylist(playlists::DeletePlaylist::parse(request.body())?),
            ),
            "/api/playlist-tracks" => {
                Some(Route::EditPlaylist(PlaylistEdit::parse(request.body())?))
            }
            "/api/track-likes" if request.body().len() <= 256 => {
                let action: TrackLike = serde_json::from_slice(request.body()).ok()?;
                Some(Route::SetTrackLike {
                    id: urn_id(&action.urn, "soundcloud:tracks:")?,
                    liked: action.liked,
                })
            }
            _ => None,
        };
    }
    if request.method() != "GET" {
        return None;
    }
    let params = url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .collect::<Vec<_>>();
    let param = |name| {
        params
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_ref())
    };
    let (path, kind) = match path {
        "/api/room-track" => {
            let id = urn_id(param("urn")?, "soundcloud:tracks:")?;
            return Some(Route::Resource {
                url: Url::parse(&format!("{API}/tracks/soundcloud:tracks:{id}")).ok()?,
                kind: Resource::RoomTrack(id),
            });
        }
        "/api/status" => return Some(Route::Status),
        "/api/stream" => {
            return Some(Route::Stream(StreamRequest::new(
                param("url")?,
                param("urn"),
                param("attempt")
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0),
            )?))
        }
        "/api/resolve" => return Some(Route::Resolve(StreamRequest::new(param("url")?, None, 0)?)),
        "/api/explore" => Discover::route(param("kind")?, param("urn"), param("q"))?,
        "/api/catalog" => match param("kind") {
            None | Some("tracks") => ("/tracks".to_owned(), Resource::Search),
            Some("playlists") => Discover::route("playlists", None, param("q"))?,
            _ => return None,
        },
        "/api/trending" => {
            let genre = param("genre")?;
            match genre {
                "hip-hop" | "all-genres" | "trap" | "pop" | "electronic" | "indie" | "folk"
                | "alternative-rock" | "dubstep" | "r-n-b" | "rock" | "metal" | "ambient" => {}
                _ => return None,
            }
            let mut url =
                Url::parse(&format!("{API}/system-playlists/trending-by-genre:{genre}")).ok()?;
            url.query_pairs_mut().append_pair("access", "playable");
            return Some(Route::Resource {
                url,
                kind: Resource::Trending,
            });
        }
        "/api/track-likes" => {
            let mut ids = Vec::new();
            for (_, urn) in params.iter().filter(|(key, _)| key == "urn") {
                if ids.len() == 30 {
                    return None;
                }
                ids.push(urn_id(urn, "soundcloud:tracks:")?);
            }
            let first = ids.first()?;
            if ids.len() == 1 {
                (
                    format!("/tracks/soundcloud:tracks:{first}"),
                    Resource::LikeStates,
                )
            } else {
                let urns = ids
                    .iter()
                    .map(|id| format!("soundcloud:tracks:{id}"))
                    .collect::<Vec<_>>()
                    .join(",");
                let mut url = Url::parse(&format!("{API}/tracks")).ok()?;
                url.query_pairs_mut()
                    .append_pair("urns", &urns)
                    .append_pair("limit", &ids.len().to_string());
                return Some(Route::Resource {
                    url,
                    kind: Resource::LikeStates,
                });
            }
        }
        "/api/related" => {
            let id = urn_id(param("urn")?, "soundcloud:tracks:")?;
            (
                format!("/tracks/soundcloud:tracks:{id}/related"),
                Resource::Related,
            )
        }
        "/api/profile" => ("/me".to_owned(), Resource::Profile { via: None }),
        "/api/library" => match param("section")? {
            "likes" => ("/me/likes/tracks".to_owned(), Resource::Tracks),
            "history" => ("/me/recently-played/tracks".to_owned(), Resource::Tracks),
            "uploads" => ("/me/tracks".to_owned(), Resource::Tracks),
            "following" => (
                "/me/followings".to_owned(),
                Resource::Discover(Discover::Followings),
            ),
            "following-tracks" => ("/me/followings/tracks".to_owned(), Resource::Tracks),
            "playlists" => ("/me/playlists".to_owned(), Resource::Playlists),
            "liked-playlists" => ("/me/likes/playlists".to_owned(), Resource::Playlists),
            "liked-system-playlists" => {
                ("/me/likes/system-playlists".to_owned(), Resource::Playlists)
            }
            section @ ("playlist" | "playlist-cover") => {
                let urn = param("urn")?;
                let (path, kind) = if let Some(id) = urn_id(urn, "soundcloud:playlists:") {
                    (
                        format!("/playlists/soundcloud:playlists:{id}/tracks"),
                        Resource::Tracks,
                    )
                } else {
                    let urn = valid_system_playlist_urn(urn)?;
                    (
                        format!("/system-playlists/{urn}"),
                        Resource::SystemPlaylistTracks,
                    )
                };
                (
                    path,
                    if section == "playlist-cover" {
                        Resource::PlaylistCover
                    } else {
                        kind
                    },
                )
            }
            _ => return None,
        },
        _ => return None,
    };
    let mut url = Url::parse(&format!("{API}{path}")).ok()?;
    let queue_page =
        param("queue") == Some("1") && path.starts_with("/playlists/") && path.ends_with("/tracks");
    if let Resource::Discover(request) = kind {
        request.configure(&mut url, param("q"), queue_page);
    } else if !matches!(
        kind,
        Resource::Profile { .. } | Resource::LikeStates | Resource::SystemPlaylistTracks
    ) && !path.ends_with("/recently-played/tracks")
        && !path.starts_with("/system-playlists/")
    {
        let limit = match kind {
            Resource::Tracks if queue_page => "100",
            Resource::Related => "18",
            Resource::PlaylistCover => "5",
            _ => "30",
        };
        url.query_pairs_mut()
            .append_pair("limit", limit)
            .append_pair("linked_partitioning", "true");
    }
    if matches!(kind, Resource::Search) {
        let query = param("q")?.trim();
        if query.is_empty() || query.chars().count() > 160 || query.chars().any(char::is_control) {
            return None;
        }
        url.query_pairs_mut().append_pair("q", query);
    }
    if matches!(kind, Resource::Search | Resource::Related) {
        url.query_pairs_mut().append_pair("access", "playable");
    }
    if path == "/me/playlists" {
        url.query_pairs_mut().append_pair("show_tracks", "false");
    }
    if let Some((key, value)) = params.iter().find(|(key, value)| valid_page(key, value)) {
        url.query_pairs_mut().append_pair(key, value);
    }
    Some(Route::Resource { url, kind })
}

fn urn_id(urn: &str, prefix: &str) -> Option<u64> {
    urn.strip_prefix(prefix)?.parse().ok().filter(|&id| id > 0)
}

fn valid_system_playlist_urn(urn: &str) -> Option<&str> {
    let id = urn.strip_prefix("soundcloud:system-playlists:")?;
    let valid = id.len() <= 160
        && id.contains(':')
        && id.split(':').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        });
    valid.then_some(urn)
}

fn valid_page(key: &str, value: &str) -> bool {
    match key {
        "cursor" => !value.is_empty() && value.len() <= 2048,
        "offset" => value.parse::<u32>().is_ok(),
        _ => false,
    }
}

fn next_page(original: &Url, href: &str) -> Option<NextPage> {
    let url = original.join(href).ok()?;
    if url.origin() != original.origin() {
        return None;
    }
    url.query_pairs()
        .find(|(key, value)| valid_page(key, value))
        .map(|(key, value)| NextPage {
            key: key.into_owned(),
            value: value.into_owned(),
        })
}

fn resource_error(error: &ureq::Error, kind: Resource, connected: bool) -> (u16, &'static str) {
    if connected
        && !matches!(kind, Resource::Profile { .. })
        && matches!(error, ureq::Error::StatusCode(401))
    {
        return (403, "SoundCloud не открыл этот раздел. Вход сохранён.");
    }
    describe_error(error)
}

fn describe_error(error: &ureq::Error) -> (u16, &'static str) {
    if let ureq::Error::Other(inner) = error {
        if let Some(issue) = inner.downcast_ref::<network::Issue>() {
            return issue.describe();
        }
    }
    match error {
        ureq::Error::StatusCode(401) => (
            401,
            "SoundCloud не принял авторизацию. Войдите снова или проверьте ключ API.",
        ),
        ureq::Error::StatusCode(400 | 403) => (
            502,
            "SoundCloud отклонил запрос. Проверьте настройки доступа.",
        ),
        ureq::Error::StatusCode(429) => (
            429,
            "SoundCloud ограничил число запросов. Попробуйте позже.",
        ),
        _ => (
            502,
            "Не удалось получить данные SoundCloud. Повторите запрос позже.",
        ),
    }
}

fn search_can_retry(error: &ureq::Error) -> bool {
    matches!(
        error,
        ureq::Error::StatusCode(408 | 500 | 502 | 503 | 504)
            | ureq::Error::Timeout(_)
            | ureq::Error::Io(_)
            | ureq::Error::ConnectionFailed
            | ureq::Error::HostNotFound
    )
}

fn fail(responder: RequestAsyncResponder, status: u16, error: &str) {
    reply(responder, status, json!({ "error": error }));
}

fn reply(responder: RequestAsyncResponder, status: u16, body: Value) {
    responder.respond(response(
        status,
        "application/json",
        body.to_string().into_bytes(),
    ));
}

#[cfg(test)]
mod profile_tests {
    use super::*;

    #[test]
    fn windows_connect_only_corrects_an_exact_unschemed_mapping() {
        let proxy = ureq::Proxy::new("https://127.0.0.1:8081").unwrap();
        let connect = windows_connect("http=127.0.0.1:8080;https=127.0.0.1:8081", &proxy).unwrap();
        assert_eq!(connect.protocol(), ureq::ProxyProtocol::Http);
        assert_eq!(connect.port(), 8081);
        for map in [
            "https=https://127.0.0.1:8081",
            "https=127.0.0.1:8080",
            "https=other.invalid:8081",
            "https=me@127.0.0.1:8081",
            "https://127.0.0.1:8081",
        ] {
            assert!(windows_connect(map, &proxy).is_none());
        }
    }

    #[test]
    fn system_uses_the_https_route_and_respects_host_exclusions() {
        let system = Matcher::builder()
            .all("127.0.0.1:1234")
            .https("http://listener:test@127.0.0.1:5555")
            .no("skip.invalid")
            .build();
        let proxy = proxy_for(API, &system).unwrap();
        assert_eq!(proxy.port(), 5555);
        assert_eq!(proxy.username(), Some("listener"));
        assert_eq!(proxy.password(), Some("test"));
        assert!(proxy_for("https://skip.invalid", &system).is_none());
        assert!(proxy_for(API, &Matcher::builder().http("127.0.0.1:1234").build()).is_none());
    }

    #[test]
    fn individual_library_denials_are_not_login_failures() {
        let denied = ureq::Error::StatusCode(401);
        assert_eq!(resource_error(&denied, Resource::Tracks, true).0, 403);
        assert_eq!(resource_error(&denied, Resource::Tracks, false).0, 401);
        assert_eq!(
            resource_error(&denied, Resource::Profile { via: None }, true).0,
            401
        );
        assert_eq!(
            resource_error(&ureq::Error::StatusCode(429), Resource::Tracks, true).0,
            429
        );
    }

    #[test]
    fn draft_profile_check_only_accepts_local_settings_and_never_exposes_the_profile() {
        let parse = |method: &str, path: &str, body: &str| {
            parse_route(
                &Request::builder()
                    .method(method)
                    .uri(path)
                    .body(body.as_bytes().to_vec())
                    .unwrap(),
            )
        };
        let path = "/api/profile/check";
        let body = r#"{"mode":"direct"}"#;
        assert!(matches!(
            parse("POST", path, body),
            Some(Route::CheckProfile(network::Mode::Direct))
        ));
        assert!(parse("GET", path, body).is_none());
        assert!(parse("POST", "/api/profile/check?to=elsewhere", body).is_none());
        for invalid in [
            r#"{"mode":"gateway"}"#,
            r#"{"mode":"http","port":0}"#,
            r#"{"mode":"socks5","host":"other.invalid","port":9999}"#,
            r#"{"mode":"direct","token":"extra"}"#,
            "",
        ] {
            assert!(parse("POST", path, invalid).is_none());
        }
        let profile = json!({"username":"private", "id":123, "email":"ignored@example.invalid"});
        let clean = player_profile(&profile);
        let scope = clean["waveScope"].as_str().unwrap();
        assert_eq!(
            profile_status(&profile, Some(scope), true).unwrap(),
            json!({"ok":true,"backup":true})
        );
        assert_eq!(
            profile_status(&profile, None, false).unwrap(),
            json!({"ok":true,"backup":false})
        );
        assert_eq!(
            profile_status(&profile, Some("different"), false)
                .unwrap_err()
                .0,
            409
        );
        assert_eq!(
            profile_status(&json!({"username":"nobody"}), None, false)
                .unwrap_err()
                .0,
            502
        );
    }

    #[test]
    fn profile_relay_is_an_explicit_fixed_destination_request() {
        let parse = |method: &str, path: &str, body: &[u8]| {
            parse_route(
                &Request::builder()
                    .method(method)
                    .uri(path)
                    .body(body.to_vec())
                    .unwrap(),
            )
        };
        assert!(matches!(
            parse("POST", "/api/profile/relay", b""),
            Some(Route::Resource {url, kind: Resource::Profile {via:Some(network::Mode::Relay)}})
                if url.as_str() == "https://api.soundcloud.com/me"
        ));
        assert!(matches!(
            parse("POST", "/api/profile/windows", b""),
            Some(Route::Resource {url, kind: Resource::Profile {via:Some(network::Mode::System)}})
                if url.as_str() == "https://api.soundcloud.com/me"
        ));
        assert!(parse("GET", "/api/profile/windows", b"").is_none());
        assert!(parse("POST", "/api/profile/windows?uri=example.org", b"").is_none());
        assert!(parse("POST", "/api/profile/windows", b"{}").is_none());
        assert!(parse("GET", "/api/profile/relay", b"").is_none());
        assert!(parse("POST", "/api/profile/relay?host=example.org", b"").is_none());
        assert!(parse("POST", "/api/profile/relay", b"{}").is_none());
        assert!(matches!(
            parse("GET", "/api/profile?via_relay=true", b""),
            Some(Route::Resource {
                kind: Resource::Profile { via: None },
                ..
            })
        ));
    }

    #[test]
    fn track_identity_matches_across_catalog_and_library() {
        let mut item = json!({
            "title": "Sky", "access": "playable", "id": 721,
            "permalink_url": "https://soundcloud.com/artist/sky"
        });
        let from_library = track(&json!({"track": item})).unwrap();
        assert_eq!(from_library["urn"], "soundcloud:tracks:721");
        item["urn"] = json!("soundcloud:tracks:721");
        item["id"] = Value::Null;
        assert_eq!(track(&item).unwrap()["urn"], from_library["urn"]);
        item["urn"] = json!("soundcloud:tracks:0");
        assert!(track(&item).unwrap()["urn"].is_null());
    }

    #[test]
    fn profile_scopes_are_stable_across_renames_and_do_not_expose_the_account() {
        let user = json!({
            "username": "Луна",
            "avatar_url": "https://i1.sndcdn.com/avatars-abc-large.jpg?size=98#preview",
            "email": "unused@example.invalid",
            "id": 42,
        });
        let profile = player_profile(&user);
        assert_eq!(profile["username"], "Луна");
        assert_eq!(
            profile["avatar_url"],
            "https://i1.sndcdn.com/avatars-abc-large.jpg"
        );
        assert_eq!(profile.as_object().unwrap().len(), 3);
        assert_eq!(profile["waveScope"].as_str().unwrap().len(), 64);
        assert_eq!(
            profile["waveScope"],
            player_profile(&json!({"urn":"soundcloud:users:42","username":"other"}))["waveScope"]
        );
        assert_ne!(
            profile["waveScope"],
            player_profile(&json!({"id":43,"username":"Луна"}))["waveScope"]
        );
        assert!(player_profile(&json!({"id":0})).get("waveScope").is_none());
    }

    #[test]
    fn absent_or_unsuitable_avatars_leave_the_name_available() {
        for raw in [
            "",
            "http://i1.sndcdn.com/avatar.jpg",
            "https://i1.sndcdn.com.example.com/avatar.jpg",
            "https://i1.sndcdn.com:82/avatar.jpg",
            "https://name@i1.sndcdn.com/avatars.jpg",
            "https://a1.sndcdn.com/images/default_avatar_large.png",
        ] {
            assert_eq!(
                player_profile(&json!({"username":"sun", "avatar_url":raw})),
                json!({"username": "sun", "avatar_url": null})
            );
        }
        assert_eq!(
            player_profile(&json!({"username":"sun"})),
            json!({"username":"sun","avatar_url":null})
        );
    }
}
