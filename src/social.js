'use strict';

(() => {
  const button = $('#rooms-open'), dialog = $('#social-dialog'), content = $('#social-content');
  const message = $('#social-message');
  const vape = window.soundwaveVape;
  const names = window.soundwaveNames;
  const messagesButton = $('#direct-open');
  let messages, messagesAssets, watching = false, watchTimer, watchFailures = 0;
  let chatSetup;
  let friendRequests=0;
  let cursor = '', profileCursor = '', contactCursor = '';
  let checkedAt = 0, checkingProfile = false;
  let purchase, checkTimer;
  const inviteOnly = dialog.dataset.inviteOnly === 'true';
  let user, pending = false, invite = '', manage = false;
  let synced = null, loading = null, held = false, leaving = false, problem = '';
  let lastChecked, lastPublic, retryLookup = false, guestSeek = false;
  const errors = {
    unconfigured: 'Для этой сборки ещё не подключён сервер soundwave.',
    service_unavailable: 'Нет связи с сервером soundwave. Проверьте подключение и повторите.',
    service_timeout: 'Сервер аккаунтов soundwave не ответил вовремя. Проверь подключение в настройках.',
    service_proxy: 'Прокси не пропускает запрос к soundwave. Проверь тип и порт в настройках.',
    service_tls: 'Не удалось установить защищённое соединение с soundwave. Проверь дату и время Windows и настройки сети.',
    storage_error: 'Windows не удалось сохранить изменения входа.',
    login_locked: 'Windows не удалось прочитать сохранённый вход. Данные не удалены.',
    invalid_username: 'Введи от 4 до 32 английских букв без цифр, пробелов и знаков.',
    invalid_email: 'Проверь адрес электронной почты.',
    email_required: 'Для регистрации нужна подтверждённая почта. Открой новую сборку soundwave.',
    mail_unavailable: 'Не удалось отправить письмо. Повтори попытку через минуту.',
    invalid_code: 'Код не подошёл. Проверь шесть цифр из письма.',
    code_expired: 'Этот код больше не действует. Запроси новый.',
    email_taken: 'У тебя уже есть аккаунт. Войди с этой почтой и паролем.',
    invalid_password: 'Используйте пароль длиной от 8 до 128 символов.',
    password_mismatch: 'Пароли не совпадают. Введи новый пароль ещё раз.',
    invite_required: 'Для регистрации нужен код комнаты или код организатора.',
    invalid_invite: 'Код не подошёл. Убедитесь, что комната ещё существует и в ней есть место.',
    invalid_credentials: 'Проверь данные для входа и пароль.', username_taken: 'Этот ник уже занят. Выбери другой.',
    unauthorized: 'Войдите в soundwave заново.', too_many_requests: 'Слишком много запросов. Повторите позже.',
    busy: 'Сервер занят. Повторите через несколько секунд.', soundcloud_required: 'Сначала войдите в SoundCloud.',
    payments_off: 'Оплата пока недоступна.',
    account_blocked: 'Доступ к аккаунту soundwave заблокирован. Обратись к администратору.',
    account_changed: 'Данные аккаунта изменились. Войди ещё раз.',
    vape_required: 'Цвет ника доступен с активной подпиской «вейп».',
    invalid_name_style: 'Проверь выбранные цвета.',
    invalid_message: 'Введи сообщение длиной до 1000 символов.',
    chat_missing: 'Этот аккаунт больше недоступен.',
    chat_restricted: 'Отправить сообщение этому пользователю сейчас нельзя.',
    friends_full: 'Список друзей у одного из вас заполнен.',
    friend_requests_full: 'Слишком много открытых заявок. Попробуй позже.',
    friend_changed: 'Заявка уже изменилась. Список обновлён.',
    friend_cooldown: 'Повторную заявку можно отправить через сутки.',
    share_unavailable: 'Не удалось подтвердить, что трек публичный и доступен целиком.',
    chat_unavailable: 'Чат временно недоступен. Попробуй позже.',
    update_required: 'Для подключения обнови soundwave.',
    chat_storage: 'Windows не удалось сохранить ключ переписки. Проверь доступ к папке приложения.',
    key_conflict: 'Ключ переписки изменился. Отправка остановлена.',
    peer_update_required: 'Собеседнику нужно открыть новую версию soundwave.',
    recovery_required: 'Введи личный код с другого ПК, чтобы открыть переписку.',
    invalid_recovery: 'Код не подходит для этого аккаунта. Проверь его на первом ПК.',
    message_changed: 'Сообщение уже было отправлено. Проверь переписку.',
    already_lifetime: 'У этого аккаунта уже есть бессрочный «вейп».',
    offer_changed: 'Условия изменились. Открой профиль ещё раз, чтобы обновить данные.',
    invalid_checkout: 'Не удалось проверить ссылку на оплату. Счёт не открыт.',
    browser_failed: 'Не удалось открыть Robokassa. Проверь браузер по умолчанию.',
    invalid_soundcloud_token: 'Серверу не удалось подтвердить вход в SoundCloud.', soundcloud_unavailable: 'SoundCloud сейчас недоступен.',
    soundcloud_refused: 'SoundCloud отклонил проверку со стороны сервера. Повтори попытку позже.',
    soundcloud_limited: 'SoundCloud временно ограничил привязку профиля.',
    soundcloud_mismatch: 'Профиль не совпадает с привязанным SoundCloud. Проверь выбранный аккаунт.',
    soundcloud_in_use: 'Этот профиль SoundCloud уже привязан к другому аккаунту.',
    room_not_found: 'Код неверный или комната уже закрыта.', room_full: 'В комнате уже 100 человек.',
    room_unavailable: 'Комната друга больше недоступна. Попроси у ведущего приглашение.',
    member_left: 'Этот слушатель уже покинул комнату.',
    protected_participant: 'Нельзя исключить себя или ведущего.',
    room_removed: 'После исключения вернуться в комнату можно через минуту.',
    already_in_room: 'Сначала выйдите из текущей комнаты.', invalid_request: 'Проверьте введённые данные.',
  };
  function say(text = '') {
    message.textContent = text;
    message.hidden = !text;
  }
  function report(text) {
    problem = text;
    if (dialog.open) say(text);
    button.title = text || (room.active() ? 'Открыть комнату' : 'Слушать вместе');
    button.classList.toggle('room-warning', !!text);
  }
  async function request(route, data) {
    const privateRequest=route.startsWith('direct/') || route.startsWith('profile/') ||
      route==='rooms' || route.startsWith('rooms/') || route.startsWith('sessions/');
    const owner=privateRequest ? user?.id : null;
    const options = data === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    };
    const response = await playerFetch('/api/social/' + route, options);
    const result = await response.json();
    if (response.status===426 && result.error==='update_required') {
      window.soundwaveRequireUpdate?.(result.minimum);
    }
    if (privateRequest && owner!==user?.id) {
      throw Object.assign(new Error(),{status:409,code:'account_changed'});
    }
    if (window.soundwaveAccess?.ready && (result.error === 'unauthorized' || result.error === 'soundcloud_required'
      || response.ok && route === 'me' && (result.user?.id !== user?.id || result.user?.soundcloud?.waveScope !== waveScope))) {
      window.soundwaveAccess.reset();
    }
    if (!response.ok) throw Object.assign(new Error(), { status: response.status, code: result.error, data: result });
    return result;
  }

  window.soundwaveSessions=setupSessionPanel(request,errors);
  function selected() { return playback.queue[playback.index]; }
  async function lookup(urn, signal) {
    const result = await api('/api/room-track?' + new URLSearchParams({ urn }), { signal, priority: true, timeout: 17000 });
    const track = normalizeTrack(result.track);
    if (!track?.public || track.private || track.urn !== urn || !isFullTrack(track)) throw new Error();
    return track;
  }
  const empty = () => ({ track: null, playing: false, positionMs: 0 });
  async function local() {
    const track = selected();
    if (!track?.urn || track.private || !isFullTrack(track)) return empty();
    if (!track.public && track !== lastChecked) {
      try { lastPublic = await lookup(track.urn); }
      catch { lastPublic = null; }
      if (lastPublic) lastChecked = track;
    }
    if (track !== selected()) return null;
    const source = track.public ? track : lastPublic;
    if (!source) return empty();
    const clean = (value, fallback) => {
      const label = Array.from(value.trim()).slice(0, 256).join('');
      return !label || /[\p{Cc}\p{Cs}]|:\/\/|secret_token=|[?&](?:signature|policy|key-pair-id)=/iu.test(label) ? fallback : label;
    };
    const playing = hostPlaying();
    return {
      track: { urn: source.urn, title: clean(source.title, 'Трек'), artist: clean(source.artist, 'SoundCloud') },
      playing, positionMs: Math.max(0, Math.round((audio.currentTime || playback.attempt?.resume || playback.retryPosition || 0) * 1000)),
    };
  }
  function hostPlaying() {
    return !!(playback.ready && playback.wantsPlay && playback.attempt?.started && !audio.paused
      && !audio.error && !audio.ended && !playback.attempt.buffering);
  }
  function drift(state, position) {
    const track = selected();
    if (track?.private || !track?.urn) return !!state.track;
    if (!state.track) return true;
    return state.track.urn !== track.urn || hostPlaying() !== state.playing ||
      (hostPlaying() && Math.abs(position - audio.currentTime) > 1.8);
  }
  const room = listeningRoom({ request, local, follow, render: showRoom, report, closed, drift });
  function marker(on) {
    button.setAttribute('aria-pressed', String(on));
    button.querySelector('i').hidden = !on;
    button.querySelector('.nav-label').textContent = on ? 'В комнате' : 'Слушать вместе';
    button.setAttribute('aria-label', on ? 'Открыть комнату' : 'Слушать вместе');
  }
  function closed(reason, pause) {
    closeRoomConfirm();
    loading?.abort();
    loading = null;
    guestSeek = retryLookup = false;
    if (pause && synced && selected() === synced) stopPlayback();
    synced = null;
    held = false;
    lastChecked = lastPublic = null;
    marker(false);
    if (reason && !dialog.open) playbackStatus(reason);
    report('');
    if (dialog.open) { render(); say(reason); }
  }
  function correct(force = false) {
    if (!room.following() || !synced || selected() !== synced || !playback.ready || held || audio.seeking ||
        !Number.isFinite(audio.duration) || audio.error) return;
    const at = Math.min(room.position(), Math.max(0, audio.duration - .2));
    if (Math.abs(audio.currentTime - at) > (force ? .7 : 1.8)) audio.currentTime = at;
  }
  async function follow(state, changed) {
    if (held) return;
    const urn = state.track?.urn;
    if (!changed && !retryLookup) { correct(); return; }
    const isRetry = !changed;
    retryLookup = false;
    loading?.abort();
    const task = loading = new AbortController();
    if (!urn) {
      if (synced && selected() === synced) stopPlayback();
      synced = null;
      return;
    }
    if (!synced || synced.urn !== urn || selected() !== synced || audio.error || !playback.attempt) {
      if (synced && selected() === synced) stopPlayback();
      synced = null;
      try {
        const track = await lookup(urn, task.signal);
        if (task.signal.aborted || held || !room.following()) return;
        stopPlayback();
        synced = track;
        playback.queue = [track];
        playback.fromAccount = true;
        await playAt(0, { autoplay: state.playing, resume: room.position() });
        if (!task.signal.aborted) { report(''); correct(true); }
      } catch (error) {
        if (!task.signal.aborted) {
          retryLookup = !isRetry && ![401,403,404,422,429].includes(error.status);
          report('Этот трек недоступен. Следующий запустится автоматически.');
        }
      }
      return;
    }
    if (!state.playing) pausePlayback();
    guestSeek = !playback.ready || !Number.isFinite(audio.duration) || audio.seeking;
    correct(true);
    if (state.playing && !playback.wantsPlay) {
      if (playback.ready) await tryPlay(playback.controller.signal);
      else playback.wantsPlay = true;
    }
  }
  function catchUp() {
    held = false;
    const state = room.current();
    if (!state || !room.following()) return;
    showRoom(state);
    follow(state, true);
  }
  async function leave(keep = false) {
    if (leaving || !room.active()) return;
    leaving = true;
    room.stop('', keep);
    try { await request('rooms/leave', {}); }
    catch (error) { say(errors[error.code] || 'Не удалось подтвердить выход. Комната закроется автоматически.'); }
    finally { leaving = false; }
  }
  window.SoundwaveRooms = {
    active: room.active, changed: room.changed, following: room.following,
    select(track) { if (room.following() && track !== synced) void leave(true); },
  };
  audio.addEventListener('loadedmetadata', () => {
    if (room.following()) {
      guestSeek = audio.seeking;
      correct(true);
    }
  });
  audio.addEventListener('seeked', () => {
    if (guestSeek) { guestSeek = false; correct(true); }
  });
  // No countdown or animation loop. The host publishes only control changes
  // and a corrected timestamp if local playback drifted during a long wait.
  for (const event of ['playing','pause','seeked','waiting','error','ended']) {
    audio.addEventListener(event, () => {
      if (room.hosting()) room.changed(event === 'seeked' ? 200 : 80);
      else if (room.following() && event === 'playing') correct(true);
    });
  }
  function guestToggle(e) {
    if (!room.following() || !synced || selected() !== synced) return;
    if (e.type === 'mediakey' && !['play','pause'].includes(e.detail)) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (held || !playback.wantsPlay) {
      if (e.detail !== 'pause') catchUp();
    } else if (e.detail !== 'play') {
      held = true;
      pausePlayback();
      showRoom(room.current());
    }
  }
  $('#toggle-play').addEventListener('click', guestToggle, true);
  audio.addEventListener('mediakey', guestToggle, true);
  $('#seek').addEventListener('input', e => {
    if (!room.following()) return;
    e.stopImmediatePropagation();
    playbackPosition();
  }, true);

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  function action(label, fn, cls = 'secondary') {
    const b = el('button', cls, label);
    b.type = 'button';
    b.onclick = () => perform(fn);
    return b;
  }
  function field(name, label, type, auto, max) {
    const input = el('input');
    input.type = type;
    input.name = name;
    input.required = true;
    input.autocomplete = auto;
    input.placeholder = label;
    input.setAttribute('aria-label', label);
    input.maxLength = max;
    input.spellcheck = false;
    return input;
  }
  function invitationField() {
    const input = field('code', 'Код или ссылка', 'text', 'off', 128);
    input.autocapitalize = 'off';
    input.value = invite;
    input.oninput = () => {
      const code = listeningRoomCode(input.value);
      if (code && input.value.length > 8) input.value = code;
    };
    return input;
  }
  function submit(label, fn, cls = 'accent') {
    const form = el('form', 'room-form');
    const b = el('button', cls, label);
    b.type = 'submit';
    form.append(b);
    form.onsubmit = e => {
      e.preventDefault();
      perform(() => fn(new FormData(form)));
    };
    return form;
  }
  async function perform(fn) {
    if (pending) return;
    pending = true;
    say('');
    content.setAttribute('aria-busy','true');
    try { await fn(); }
    catch (e) {
      if (e.code === 'unauthorized') {
        acceptUser(null);
        if (room.active()) room.stop();
        render();
      }
      const wait = e.data?.retryAfter;
      if (e.status === 429 && Number.isInteger(wait) && wait > 0 && wait <= 86400) {
        const time = wait < 60 ? wait + ' с' : Math.ceil(wait / 60) + ' мин';
        say((e.code === 'soundcloud_limited' ? errors.soundcloud_limited : 'Слишком много запросов.')
          + ' Повторите через ' + time + '.');
      } else say(errors[e.code] || 'Не удалось выполнить действие. Повторите попытку.');
    } finally { pending = false; content.removeAttribute('aria-busy'); }
  }
  function signIn() {
    // Account creation only exists on the email verification screen.
    if (window.soundwaveAccess) return window.soundwaveAccess.reset();
    content.append(el('p', 'room-copy', errors.unconfigured));
  }
  function displayName(name, paid, style) {
    const row = el('span','sw-name');
    const label = el('strong','',name);
    label.title = name;
    if (paid && style) names.paint(label,style);
    row.append(label);
    if (paid) row.append(el('span','vape-badge','вейп'));
    return row;
  }
  const avatarFilename=/^avatars-[A-Za-z0-9_-]{1,144}-large\.(?:jpg|jpeg|png|webp)$/;
  function showAvatar(face,peer) {
    const file=peer?.avatar;
    if (typeof file!=='string' || !avatarFilename.test(file)) return face;
    const image=el('img','social-avatar');
    image.alt='';
    image.loading='lazy';
    image.decoding='async';
    image.referrerPolicy='no-referrer';
    image.draggable=false;
    // Keep the initial while the lazy image loads or both CDN hosts fail.
    // A transparent picture must not let it show through once loaded.
    image.addEventListener('load',()=>{
      if (face.firstChild?.nodeType===Node.TEXT_NODE) face.firstChild.remove();
    },{once:true});
    face.classList.add('social-face');
    face.append(image);
    setCoverImage(image,'https://i1.sndcdn.com/'+file);
    return face;
  }
  async function syncAvatar() {
    // Login has already matched the local /me profile to this account.
    // Reuse it instead of fetching every correspondent's SoundCloud profile.
    if (!user?.soundcloud || !window.soundwaveAccess?.ready || !account.connected) return;
    let avatar=null;
    if (account.avatar) {
      const file=/^https:\/\/i[12]\.sndcdn\.com\/([^/?#]+)(?:[?#].*)?$/.exec(account.avatar)?.[1];
      if (!file || !avatarFilename.test(file)) return;
      avatar=file;
    }
    if ((user.avatar??null)===avatar) return;
    const owner=user.id;
    try {
      await request('profile/avatar',{avatar});
      if (user?.id===owner) user.avatar=avatar;
    } catch { /* The next login can retry. Listening must never wait for an avatar. */ }
  }
  window.addEventListener('soundwave-ready',syncAvatar);
  function acceptUser(value) {
    if (user?.id !== value?.id) {
      chatSetup=null;
      clearTimeout(watchTimer);
      messages?.reset();
      cursor = profileCursor = contactCursor = '';
      friendRequests=0;
      unread(0);
    }
    user = value;
    window.soundwaveSessions?.account(window.soundwaveAccess?.ready ? user?.id : null);
    checkedAt = Date.now();
    vape.update(value);
    names.update(value);
    messagesButton.hidden = !(value && window.soundwaveAccess?.ready);
    if (purchase && (purchase.id !== user?.id || vape.activeUntil() > purchase.until)) {
      clearTimeout(checkTimer);
      purchase = null;
    }
  }
  // Reload entitlements on normal use, not with a permanent polling loop.
  async function refreshAccess(force) {
    if (checkingProfile || pending || purchase || !window.soundwaveAccess?.ready ||
        !user || (force !== true && Date.now() - checkedAt < 60_000)) return;
    checkedAt = Date.now();
    checkingProfile = true;
    const previous = user;
    try {
      const {user:profile} = await request('me');
      if (user !== previous || !window.soundwaveAccess?.ready || !profile) return;
      acceptUser(profile);
      renderProfile();
      if (dialog.open && manage && !pending && !dialog.querySelector('input')) render();
    } catch { /* Transient network errors leave local playback alone. */ }
    finally { checkingProfile = false; }
  }
  window.addEventListener('focus',refreshAccess);
  audio.addEventListener('playing',refreshAccess);
  $('#discord-settings').addEventListener('click',refreshAccess);

  // Only these bundled resources may be loaded dynamically. No setting,
  // message, search result or API response supplies executable markup.
  function panelScript(url) {
    if (!['/direct.js','/import-formats.js','/import-matches.js','/playlist-import.js',
    ].includes(url)) {
      throw new TypeError('Unknown panel');
    }
    return url;
  }
  const panelPolicy=window.trustedTypes?.createPolicy('soundwave-panels',{createScriptURL:panelScript});
  function loadPanelAsset(kind, url) {
    return new Promise((resolve,reject) => {
      if (kind!=='script' && (kind!=='link' || !['/direct.css','/playlist-import.css',
      ].includes(url))) {
        throw new TypeError('Unknown panel');
      }
      const asset = document.createElement(kind);
      if (kind === 'link') { asset.rel = 'stylesheet'; asset.href = url; }
      else asset.src = panelPolicy ? panelPolicy.createScriptURL(url) : panelScript(url);
      asset.onload = resolve;
      asset.onerror = () => {asset.remove();reject(new Error());};
      document.head.append(asset);
    });
  }
  names.bind(async style => {
    const id=user?.id;
    try {
      const result = await request('profile/name',{style});
      if (user?.id===id) user.nameStyle=result.style;
      return result;
    } catch (error) {
      if (error.code==='vape_required') refreshAccess(true);
      throw new Error(errors[error.code] || 'Не удалось сохранить цвет ника. Попробуй ещё раз.');
    }
  });
  // The parser, matcher and review UI are local assets, only needed on this tab.
  const importAssets = new Map();
  window.loadPlaylistImport = () => Promise.all(
    ['/playlist-import.css','/import-formats.js','/import-matches.js','/playlist-import.js'].map(url => {
      if (!importAssets.has(url)) {
        importAssets.set(url,loadPanelAsset(url.endsWith('.js') ? 'script' : 'link',url)
          .catch(error => { importAssets.delete(url); throw error; }));
      }
      return importAssets.get(url);
    })
  );

  // One revision-only request while visible. Text, avatars and full inbox
  // rows load only on demand. A room has its own independent native worker.
  function unread(total) {
    const mark=$('#direct-unread');
    const count=total+friendRequests;
    mark.hidden=!(count>0);
    mark.textContent=count>99?'99+':String(count||'');
    const hint=(total?'Непрочитанных сообщений · '+total:'Сообщения')+
      (friendRequests?' · Заявок в друзья · '+friendRequests:'');
    messagesButton.title=hint;
    messagesButton.setAttribute('aria-label',hint);
  }
  async function watchMessages() {
    clearTimeout(watchTimer);
    if (watching || document.hidden || !user || !window.soundwaveAccess?.ready) return;
    const owner=user.id;
    watching=true;
    let delay=0;
    try {
      const result=await request('direct/watch',{cursor});
      if (user?.id!==owner || !window.soundwaveAccess?.ready) return;
      if (!/^[a-f0-9]{24}$/.test(result.cursor)||!Number.isSafeInteger(result.unread)) throw Error();
      const changed=result.cursor!==cursor;
      const contacts=result.contacts!==contactCursor;
      const resumed=watchFailures>0;
      if (profileCursor && profileCursor!==result.profile) refreshAccess(true);
      cursor=result.cursor;
      contactCursor=result.contacts;
      profileCursor=result.profile;
      watchFailures=0;
      if (Number.isSafeInteger(result.requests) && result.requests>=0) friendRequests=result.requests;
      unread(result.unread);
      window.soundwaveSessions?.tick();
      if (contacts || resumed) refreshFriendRooms();
      if (changed || resumed) messages?.refresh(contacts || resumed);
      if (changed) delay=150;
    } catch (error) {
      if (user?.id!==owner || !window.soundwaveAccess?.ready) return;
      watchFailures++;
      delay=Math.max(Number(error.data?.retryAfter || 0)*1000,Math.min(45000,1500*2**Math.min(watchFailures,5)));
      messages?.offline();
    } finally {
      watching=false;
      if (!document.hidden && user && window.soundwaveAccess?.ready) watchTimer=setTimeout(watchMessages,delay);
    }
  }
  function prepareChat() {
    if (!user || !window.soundwaveAccess?.ready) return Promise.reject(Error());
    if (!chatSetup) {
      // One identity check per login. No periodic key requests and no chat
      // assets until a user actually opens Messages.
      const pending=request('direct/setup',{}).then(result=>{
        if (!result.ready) throw Error();
      });
      chatSetup=pending;
      pending.catch(()=>{if (chatSetup===pending) chatSetup=null;});
    }
    return chatSetup;
  }
  async function openDirect(peer,track) {
    if (!user || !window.soundwaveAccess?.ready || messagesButton.disabled) return;
    const owner=user.id;
    messagesButton.disabled=true;
    try {
      messagesAssets ??= Promise.all([
        loadPanelAsset('link','/direct.css'),loadPanelAsset('script','/direct.js'),
      ]);
      await messagesAssets;
      if (user?.id!==owner || !window.soundwaveAccess?.ready) return;
      messages ??= window.createDirectView({request,errors,displayName,unread,names,prepareChat,lookup,joinFriendRoom,showAvatar,
        requestCount:()=>friendRequests});
      if (track) messages.share(track);
      else messages.open(peer);
    } catch {
      messagesAssets=null;
      playbackStatus('Не удалось открыть сообщения. Попробуй ещё раз.');
    } finally {messagesButton.disabled=false;}
  }
  messagesButton.onclick=()=>openDirect();
  window.soundwaveShareTrack=track=>{
    if (canShareTrack(track)) return openDirect(null,track);
  };
  window.addEventListener('soundwave-ready',watchMessages);
  window.addEventListener('soundwave-ready',()=>{prepareChat().catch(()=>{});});
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) clearTimeout(watchTimer);
    else watchMessages();
  });
  async function checkPayment(manual = false) {
    const expected = purchase;
    if (!expected || expected.checking || expected.id !== user?.id) return;
    expected.checking = true;
    clearTimeout(checkTimer);
    try {
      const {user:profile} = await request('me');
      if (purchase !== expected || profile?.id !== expected.id) return;
      acceptUser(profile);
      renderProfile();
      if (!purchase && dialog.open) {
        render();
        say('Подписка «вейп» активна. Можно выбрать тему.');
      } else if (manual) say('Подтверждение ещё не пришло. Подожди немного и проверь снова.');
    } finally { expected.checking = false; }
  }
  // Only watch for the result of a checkout started in this window. A return
  // from the browser is a reason to ask /me, never proof of payment.
  function scheduleCheck() {
    clearTimeout(checkTimer);
    if (!purchase || document.hidden || !document.hasFocus() ||
        purchase.checks >= 5 || Date.now() > purchase.started + 20 * 60_000) return;
    checkTimer = setTimeout(async () => {
      if (!purchase || document.hidden || !document.hasFocus()) return;
      purchase.checks++;
      try { await checkPayment(); } catch { /* The manual status action remains available. */ }
      scheduleCheck();
    }, [500, 2200, 4800, 8500, 14000][purchase.checks]);
  }
  window.addEventListener('focus', scheduleCheck);
  window.addEventListener('soundwave-vape-expired', () => {
    renderProfile();
    if (dialog.open && user) render();
  });
  function subscription() {
    const box = el('section','vape-card');
    const head = el('div','vape-header');
    const offer = vape.offer(), testing = offer.mode === 'test';
    const active = vape.enabled(), lifetime = vape.lifetime();
    const granted = active && user.vape?.managed === true;
    head.append(el('span','vape-badge','вейп'), el('strong','', lifetime ? 'Бессрочно' :
      granted ? 'Подписка активна' : testing ? 'Тест без списаний' : '199 ₽ за 30 дней'));
    const details = el('p','', lifetime || granted ? vape.caption() :
      vape.caption() + (active ? ' Продление добавит 30 дней.' : '') + ' Без автопродления.');
    box.append(head, details);
    const buttons = el('div','vape-actions');
    const showThemes = action(active ? 'Выбрать тему' : 'Смотреть темы', () => {
      dialog.close();
      $('#discord-settings').click();
      $('[data-panel="appearance"]').click();
    }, active ? 'accent' : 'secondary');
    const buy = action(testing ? 'Тестовая оплата' : active ? 'Продлить за 199 ₽' : 'Купить за 199 ₽', async () => {
      const id = user.id;
      const result = await request('vape/checkout', offer);
      if (!result.opened || user?.id !== id) return;
      purchase = {id, until:offer.until, checks:0, started:Date.now()};
      if (dialog.open) render();
      scheduleCheck();
    }, active ? 'secondary' : 'accent');
    if (offer.mode === 'off') {
      if (!active) box.append(el('p','vape-notice','Оплата пока недоступна.'));
      buttons.append(showThemes);
    } else if (purchase) {
      box.append(el('p','vape-notice','Ожидаем подтверждения Robokassa. Если уже оплатил, повторять платёж не нужно.'));
      buttons.append(action('Проверить оплату', () => checkPayment(true),'accent'),
        action('Закрыть ожидание', async () => {
          const {user:profile} = await request('me');
          clearTimeout(checkTimer);
          purchase = null;
          acceptUser(profile);
          renderProfile();
          render();
        }));
    } else if (active) buttons.append(showThemes, buy);
    else buttons.append(buy, showThemes);
    box.append(buttons);
    content.append(box);
  }
  function userRow() {
    const row = el('div', 'room-profile');
    const text = el('div','room-identity');
    text.append(displayName(user.username,vape.enabled(),names.current()), el('small','',user.soundcloud ? 'SoundCloud · ' + user.soundcloud.username : 'Аккаунт soundwave'));
    row.append(showAvatar(el('b','room-initial',Array.from(user.username)[0].toLocaleUpperCase()),user), text,
      action(manage ? 'К комнатам' : 'Профиль', () => {manage = !manage; render();}, 'room-manage'));
    content.append(row);
  }
  function profile() {
    if (window.soundwaveAccess?.ready) subscription();
    const panel = el('section','room-box');
    panel.append(el('strong','','SoundCloud'));
    if (user.soundcloud) {
      panel.append(el('p','room-copy','Привязан профиль ' + user.soundcloud.username +
        '. Управление привязкой в «Настройки → Интеграции».'));
    } else if (account.connected) {
      panel.append(el('p','room-copy','Для проверки профиля сервер soundwave один раз получит временный токен SoundCloud. Сохранятся только идентификатор и имя.'),
        action('Привязать ' + (account.username || 'SoundCloud'), async () => {
          user = (await request('link', {})).user;
          render(); say('Профиль SoundCloud привязан.');
        },'accent'));
    } else panel.append(connect());
    const logout = action('Выйти из soundwave', async () => {
      await request('logout', {});
      signedOut();
    });
    const details = el('details','room-delete');
    const remove = submit('Удалить аккаунт навсегда', async data => {
      const password = data.get('password');
      remove.reset();
      await request('delete', {password});
      signedOut();
    },'secondary');
    remove.prepend(field('password','Подтвердите пароль soundwave','password','current-password',256));
    details.append(el('summary','','Удалить аккаунт'),el('p','room-copy','Удалятся аккаунт soundwave, его сеансы и привязка. Ваш профиль SoundCloud останется.'),remove);
    content.append(panel, logout, details);
  }
  function signedOut() {
    acceptUser(null);
    manage = false;
    if (room.active()) room.stop();
    if (window.soundwaveAccess) return window.soundwaveAccess.reset();
    render();
  }
  function connect() {
    return action('Войти в SoundCloud', () => {
      dialog.close();
      showAccount();
      if (!account.connected && !account.pending && !account.busy && catalogConfigured) $('#connect').click();
    });
  }
  function enter(data) {
    if (!data.room) {say('Комната уже закрыта.');return;}
    invite = '';
    window.soundwaveMix?.reset();
    if (user.id !== data.room.hostId) stopPlayback();
    marker(true);
    report('');
    room.enter(data,user.id);
    button.title = 'Открыть комнату';
  }
  async function attend(path, data) {
    if (leaving) {say('Завершаем выход из предыдущей комнаты…');return;}
    try { enter(await request(path,data)); }
    catch (e) {
      if (e.code !== 'already_in_room') throw e;
      enter(await request('rooms/current'));
      say('У вас уже открыта комната. Выйдите из неё для смены.');
    }
  }
  function accessChoice(initial, choose) {
    const block=el('div','room-access');
    const tabs=el('div','room-tabs');
    tabs.setAttribute('role','group');
    tabs.setAttribute('aria-label','Доступ в комнату');
    const hint=el('p','room-copy');
    function select(mode) {
      for (const b of tabs.children) b.setAttribute('aria-pressed',String(b.dataset.mode===mode));
      hint.textContent=mode==='friends'
        ? (room.active() ? 'Без кода могут войти только друзья ведущего.' : 'Твои друзья могут зайти без кода. Остальным нужно приглашение.')
        : room.active()
          ? 'Вход только по коду или ссылке.'
          : 'Войти можно только по коду или ссылке. Друзья не увидят комнату в списке.';
    }
    for (const [mode,title] of [['private','Закрытая'],['friends','Открытая']]) {
      const tab=action(title,async()=>{
        if (tab.getAttribute('aria-pressed')==='true') return;
        await choose(mode);
        if (tab.isConnected && !room.active()) select(mode);
      },'room-tab');
      tab.dataset.mode=mode;
      tabs.append(tab);
    }
    select(initial);
    block.append(tabs,hint);
    return block;
  }
  function joinFriendRoom(peer) {
    if (pending || !user || !window.soundwaveAccess?.ready || !peer?.id ||
        !/^[a-f0-9]{24}$/.test(peer.openRoom)) return;
    manage=false;
    if (!dialog.open) dialog.showModal();
    if (room.active()) {
      render();
      if (room.current().hostId!==peer.id) say(errors.already_in_room);
      return;
    }
    if (!account.connected) return render();
    $('#social-title').textContent='Слушать вместе';
    if (!content.querySelector('.room-friends')) {
      content.replaceChildren(el('p','room-copy','Подключаемся к комнате…'));
    }
    return perform(async()=>{
      try { await attend('rooms/join',{hostId:peer.id,openRoom:peer.openRoom}); }
      finally {
        if (dialog.open && !room.active()) render();
      }
    });
  }
  let roomDirectoryVersion=0;
  async function refreshFriendRooms() {
    if (!dialog.open || manage || room.active() || !window.soundwaveAccess?.ready || !user) return;
    const region=content.querySelector('.room-friends');
    if (!region) return;
    const version=++roomDirectoryVersion;
    const visible=()=>version===roomDirectoryVersion && dialog.open && region.isConnected && !room.active();
    try {
      const {friends}=await request('direct/friends',{view:'rooms'});
      if (!visible()) return;
      const rows=el('div','room-friend-list');
      for (const friend of friends) {
        if (!friend.id || !/^[a-f0-9]{24}$/.test(friend.openRoom)) continue;
        const line=el('div','room-friend');
        const join=el('button','room-friend-join','Войти');
        join.type='button';
        join.setAttribute('aria-label','Присоединиться к комнате '+friend.username);
        join.onclick=()=>joinFriendRoom(friend);
        line.append(showAvatar(el('span','friend-avatar',Array.from(friend.username)[0]?.toLocaleUpperCase()),friend),
          displayName(friend.username,friend.vape===true,friend.nameStyle),join);
        rows.append(line);
      }
      region.hidden=!rows.childElementCount;
      region.replaceChildren(el('strong','','Комнаты друзей'),rows);
      names.cleanup();
    } catch (e) {
      if (!visible()) return;
      region.hidden=e.code==='invalid_request' || e.code==='update_required';
      region.replaceChildren(el('p','room-copy','Не удалось загрузить комнаты друзей.'),
        action('Повторить', refreshFriendRooms));
    }
  }
  function lobby() {
    if (!account.connected) {
      content.append(el('p','room-copy','Для прослушивания войдите в свой SoundCloud.'), connect());
      return;
    }
    const live=el('section','room-friends');
    live.hidden=true;
    const create = el('section','room-box');
    let visibility='private';
    create.append(el('strong','','Своя комната'),
      accessChoice(visibility,mode=>{visibility=mode;}),
      action('Создать комнату', () => attend('rooms', visibility==='private'?{}:{visibility}), 'accent'));
    const join = submit('Войти', data => {
      const code = listeningRoomCode(data.get('code'));
      if (!code) {say('Вставьте ссылку на комнату или код из 8 латинских букв и цифр.');return;}
      return attend('rooms/join', {code});
    }, invite ? 'accent' : 'secondary');
    join.classList.add('room-join');
    join.prepend(invitationField());
    content.append(live,create, el('strong','',invite ? 'Приглашение в комнату' : 'Войти по коду или ссылке'),join);
    if (!user.soundcloud) content.append(action('Привязать SoundCloud', () => {manage = true;render();}, 'room-manage'));
    refreshFriendRooms();
  }
  function mayManageRoom() {
    return room.hosting();
  }
  async function roomAction(code, action, data = {}) {
    const current = room.current();
    if (!current || current.code !== code || !mayManageRoom()) return;
    if (action === 'kick' && (data.memberId === user.id || data.memberId === current.hostId ||
        !current.members.some(m=>m.id===data.memberId))) return;
    if (room.hosting()) {
      if (action === 'kick') return room.kick(data.memberId);
      if (action === 'visibility') return room.setVisibility(data.visibility);
      if (action === 'close') return leave(false);
    }
  }
  const roomConfirm = $('#room-confirm');
  let roomTarget;
  function closeRoomConfirm() {
    roomTarget = null;
    $('#room-accept').onclick = null;
    if (roomConfirm.open) roomConfirm.close();
  }
  $('#room-cancel').onclick = closeRoomConfirm;
  roomConfirm.addEventListener('close',()=>{ if (!roomConfirm.open) closeRoomConfirm(); });
  function confirmRoom(code, person) {
    if (!mayManageRoom() || room.current()?.code !== code || !dialog.open || manage) return;
    roomTarget = {code, memberId:person?.id};
    $('#room-confirm-heading').textContent = person ? 'Исключить слушателя?' : 'Завершить комнату?';
    $('#room-confirm-text').textContent = person
      ? person.username + ' сможет вернуться через минуту. Остальные продолжат слушать.'
      : 'Все слушатели отключатся. Приглашения в эту комнату перестанут работать.';
    const accept = $('#room-accept');
    accept.textContent = person ? 'Исключить' : 'Завершить';
    accept.onclick = () => {
      if (!roomConfirm.open || !dialog.open || manage || pending) return;
      closeRoomConfirm();
      perform(()=>roomAction(code, person ? 'kick' : 'close', person ? {memberId:person.id} : {}));
    };
    roomConfirm.showModal();
    $('#room-cancel').focus({preventScroll:true});
  }
  function roomMembers(state, allowed) {
    const previous = content.querySelector('.room-members');
    const signature = JSON.stringify([state.code,state.hostId,user.id,allowed,window.soundwaveAccess?.ready,state.members]);
    if (previous && previous._signature === signature) return previous;
    const list = el('div','room-members');
    list._signature = signature;
    list.style.height = Math.min(4,state.members.length)*50+'px';
    for (const person of state.members) {
      const me = person.id === user.id, host = person.id === state.hostId;
      const row = el('div','room-member');
      const clickable = me || window.soundwaveAccess?.ready;
      const link = el(clickable ? 'button' : 'div','member-link');
      if (clickable) {
        link.type = 'button';
        link.title = me ? 'Мой профиль' : 'Написать ' + person.username;
        link.setAttribute('aria-label',link.title);
        link.onclick = () => {
          if (me) {manage=true;render();return;}
          dialog.close();
          openDirect(person);
        };
      }
      const initial = Array.from(person.username)[0]?.toLocaleUpperCase() || '•';
      link.append(showAvatar(el('span','member-avatar',initial),person),
        displayName(person.username, person.vape === true,person.nameStyle));
      row.append(link);
      if (host || me) row.append(el('span',host ? 'member-host' : 'member-self',host ? (me ? 'Ведущий · Вы' : 'Ведущий') : 'Вы'));
      else if (allowed) {
        const remove=action('Исключить',()=>confirmRoom(state.code,person),'member-kick');
        remove.setAttribute('aria-label','Исключить '+person.username);
        row.append(remove);
      }
      list.append(row);
    }
    return list;
  }
  function showRoom(state) {
    if (manage || !dialog.open) return;
    const focus = content.contains(document.activeElement) ? document.activeElement : null;
    const allowed = mayManageRoom();
    if (roomTarget && (!allowed || roomTarget.code !== state.code ||
        (roomTarget.memberId && !state.members.some(m=>m.id===roomTarget.memberId)))) closeRoomConfirm();
    const card = el('section','room-live');
    const status = el('div','room-song');
    const song = el('div','room-song-text');
    song.append(el('strong','',state.track?.title || 'Ждём трек'),
      el('small','', !state.track ? (room.hosting() ? 'Выбери трек в плеере, чтобы начать.' : 'Музыку выбирает ведущий.')
        : (held ? 'Пауза у вас' : state.playing ? 'Играет' : 'Пауза') + ' · ' + state.track.artist));
    status.append(el('span','room-note'),song);
    const heading=el('div','room-heading');
    heading.append(el('strong','','Участники'),el('span','room-count',String(state.members.length)));
    const list=roomMembers(state,allowed);
    if (state.members.length > 2) {
      const pager=el('span','member-pages');
      pager.dataset.count=String(Math.min(5,state.members.length));
      for (const [direction,title] of [[-1,'Предыдущие участники'],[1,'Следующие участники']]) {
        const jump=el('button',direction < 0 ? 'member-prev' : 'member-next',direction < 0 ? '↑' : '↓');
        jump.type='button';
        jump.title=title;
        jump.setAttribute('aria-label',title);
        jump.onclick=()=>list.scrollBy({top:direction*Math.max(1,Math.floor(list.clientHeight/50))*50});
        pager.append(jump);
      }
      heading.insertBefore(pager,heading.querySelector('.room-access-label') || heading.querySelector('.room-manage-link'));
    }
    const scroll=list.scrollTop;
    const top=el('div','room-invite');
    top.append(el('span','','Код комнаты'),el('strong','room-code',state.code));
    if (allowed && state.visibility) {
      card.append(accessChoice(state.visibility,visibility=>roomAction(state.code,'visibility',{visibility})));
    } else {
      heading.append(el('span','room-access-label',state.visibility==='friends' ? 'Открытая' : 'Закрытая'));
    }
    const controls = el('div','room-pair');
    const copy = async link => {
      if (link) say('Проверяем ссылку…');
      const value = await roomShareValue(state.code, link, request);
      const current = () => dialog.open && !manage && room.current()?.code === state.code;
      if (!current()) return;
      const isLink = value !== state.code;
      try {
        await navigator.clipboard.writeText(value);
        if (current()) say(isLink ? 'Ссылка скопирована.' : link
          ? 'Страница приглашений недоступна. Скопирован код комнаты.' : 'Код скопирован.');
      } catch {
        if (!current()) return;
        const activeCard=content.querySelector('.room-live');
        if (!activeCard) return;
        const selected=isLink ? el('span','room-share-url',value) : activeCard.querySelector('.room-code');
        if (isLink) {
          activeCard.querySelector('.room-share-url')?.remove();
          activeCard.append(selected);
        }
        getSelection().selectAllChildren(selected);
        say(isLink ? 'Скопируйте выделенную ссылку.' : 'Скопируйте выделенный код.');
      }
    };
    if (listeningRoomLink(state.code)) controls.append(action('Копировать ссылку', () => copy(true),'accent'));
    controls.append(action('Копировать код', () => copy(false)));
    card.append(top,controls);
    const footer=el('div','room-actions');
    if (!room.hosting()) {
      footer.append(action(held ? 'Вернуться к эфиру' : 'Синхронизировать',catchUp),
        action('Выйти',()=>leave(false)));
    }
    if (allowed) footer.append(action('Завершить комнату',()=>confirmRoom(state.code),'room-end'));
    content.replaceChildren(status,heading,list,card,footer);
    names.cleanup();
    if (scroll) list.scrollTop=scroll;
    if (focus && !roomConfirm.open) {
      const target = focus.isConnected ? focus : [...content.querySelectorAll('button')].find(b=>
        b.className === focus.className && b.textContent === focus.textContent && b.getAttribute('aria-label')===focus.getAttribute('aria-label'));
      target?.focus({preventScroll:true});
    }
  }
  function render() {
    content.replaceChildren();
    $('#social-title').textContent = manage && user ? 'Аккаунт soundwave' : 'Слушать вместе';
    say(problem);
    if (!user) {signIn();return;}
    if (!manage && room.active()) {showRoom(room.current());return;}
    userRow();
    if (manage) profile();
    else lobby();
  }
  function open(profile = false) {
    manage = profile;
    if (!dialog.open) dialog.showModal();
    if (pending) return;
    if (user && room.active() && !manage) {render();return;}
    content.replaceChildren(el('p','room-copy','Проверяем вход…'));
    perform(async () => {
      try {
        acceptUser((await request('me')).user);
        renderProfile();
      }
      catch (e) {
        if (window.soundwaveAccess) {
          const retry = el('button', 'secondary', 'Повторить');
          retry.type = 'button';
          retry.onclick = () => open(profile);
          content.replaceChildren(retry);
        } else {acceptUser(null);render();}
        throw e;
      }
      render();
    });
  }
  button.onclick = () => open();
  $('#soundwave-account').onclick = () => open(true);
  $('#social-close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    if (!dialog.open) {closeRoomConfirm(); content.replaceChildren(); names.cleanup();}
  });
  window.addEventListener('soundwave-room-invite', e => {
    const code = e.detail?.code;
    if (typeof code !== 'string' || !/^[A-Z0-9]{8}$/.test(code)) return;
    invite = code;
    open();
    if (room.active()) say('Чтобы принять приглашение, сначала выйдите из текущей комнаты.');
  });
  if (document.body.dataset.login === 'required') {
    startSoundwaveLogin({request, errors, inviteOnly, onUser:acceptUser});
  }
})();
