'use strict';

(() => {
  const button = $('#rooms-open'), dialog = $('#social-dialog'), content = $('#social-content');
  const message = $('#social-message');
  const vape = window.soundwaveVape;
  const names = window.soundwaveNames;
  const messagesButton = $('#direct-open');
  let messages, messagesAssets, watching = false, watchTimer, watchFailures = 0;
  let cursor = '', profileCursor = '';
  const adminButton = $('#admin-open');
  let adminPanel, adminAssets, checkedAt = 0, checkingProfile = false;
  let purchase, checkTimer;
  const inviteOnly = dialog.dataset.inviteOnly === 'true';
  let user, pending = false, invite = '', manage = false;
  let synced = null, loading = null, held = false, leaving = false, problem = '';
  let lastChecked, lastPublic, retryLookup = false, guestSeek = false;
  const errors = {
    unconfigured: 'Для этой сборки ещё не подключён сервер soundwave.',
    service_unavailable: 'Нет связи с сервером soundwave. Проверьте подключение и повторите.',
    storage_error: 'Windows не удалось сохранить изменения входа.',
    invalid_username: 'Введи от 4 до 32 английских букв без цифр, пробелов и знаков.',
    invalid_email: 'Проверь адрес электронной почты.',
    email_required: 'Для регистрации нужна подтверждённая почта. Открой новую сборку soundwave.',
    mail_unavailable: 'Не удалось отправить письмо. Повтори попытку через минуту.',
    invalid_code: 'Код не подошёл. Проверь шесть цифр из письма.',
    code_expired: 'Этот код больше не действует. Запроси новый.',
    email_taken: 'У тебя уже есть аккаунт. Войди с этой почтой и паролем.',
    invalid_password: 'Используйте пароль длиной от 8 до 128 символов.',
    password_mismatch: 'Пароли не совпадают. Введи новый пароль ещё раз.',
    invite_required: 'Для регистрации нужен код открытой комнаты или код организатора.',
    invalid_invite: 'Код не подошёл. Проверьте его и убедитесь, что комната открыта и в ней есть место.',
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
    chat_unavailable: 'Чат временно недоступен. Попробуй позже.',
    message_changed: 'Сообщение уже было отправлено. Проверь переписку.',
    already_lifetime: 'У этого аккаунта уже есть бессрочный «вейп».',
    offer_changed: 'Условия изменились. Открой профиль ещё раз, чтобы обновить данные.',
    invalid_checkout: 'Не удалось проверить ссылку на оплату. Счёт не открыт.',
    browser_failed: 'Не удалось открыть Robokassa. Проверь браузер по умолчанию.',
    invalid_soundcloud_token: 'Войдите в SoundCloud заново.', soundcloud_unavailable: 'SoundCloud сейчас недоступен.',
    soundcloud_limited: 'SoundCloud временно ограничил привязку профиля.',
    soundcloud_mismatch: 'Профиль не совпадает с привязанным SoundCloud. Проверь выбранный аккаунт.',
    soundcloud_in_use: 'Этот профиль SoundCloud уже привязан к другому аккаунту.',
    room_not_found: 'Код неверный или комната уже закрыта.', room_full: 'В комнате уже 100 человек.',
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
    const privateRequest=route.startsWith('direct/') || route==='profile/name';
    const owner=privateRequest ? user?.id : null;
    const options = data === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    };
    const response = await playerFetch('/api/social/' + route, options);
    const result = await response.json();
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
        user = null;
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
  function acceptUser(value) {
    if (adminPanel && (user?.id !== value?.id || !value?.admin)) adminPanel.reset();
    if (user?.id !== value?.id) {
      clearTimeout(watchTimer);
      messages?.reset();
      cursor = profileCursor = '';
      unread(0);
    }
    user = value;
    checkedAt = Date.now();
    adminButton.hidden = !(user?.admin === true && user.soundcloud);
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
        !user || (force !== true && Date.now() - checkedAt < 60_000) || $('#admin-dialog').open) return;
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
    if (url !== '/direct.js' && url !== '/admin.js') throw new TypeError('Unknown panel');
    return url;
  }
  const panelPolicy=window.trustedTypes?.createPolicy('soundwave-panels',{createScriptURL:panelScript});
  function loadPanelAsset(kind, url) {
    return new Promise((resolve,reject) => {
      if (kind!=='script' && (kind!=='link' || (url!=='/direct.css' && url!=='/admin.css'))) {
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

  // One revision-only request while visible. Text, avatars and full inbox
  // rows load only on demand. A room has its own independent native worker.
  function unread(total) {
    const mark=$('#direct-unread');
    mark.hidden=!(total>0);
    mark.textContent=total>99?'99+':String(total||'');
    messagesButton.title=total?'Непрочитанных сообщений · '+total:'Сообщения';
    messagesButton.setAttribute('aria-label',total?'Сообщения, непрочитанных '+total:'Сообщения');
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
      const resumed=watchFailures>0;
      if (profileCursor && profileCursor!==result.profile) refreshAccess(true);
      cursor=result.cursor;
      profileCursor=result.profile;
      watchFailures=0;
      unread(result.unread);
      if (changed || resumed) messages?.refresh();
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
  async function openDirect(peer) {
    if (!user || !window.soundwaveAccess?.ready || messagesButton.disabled) return;
    const owner=user.id;
    messagesButton.disabled=true;
    try {
      messagesAssets ??= Promise.all([
        loadPanelAsset('link','/direct.css'),loadPanelAsset('script','/direct.js'),
      ]);
      await messagesAssets;
      if (user?.id!==owner || !window.soundwaveAccess?.ready) return;
      messages ??= window.createDirectView({request,errors,displayName,unread,names});
      messages.open(peer);
    } catch {
      messagesAssets=null;
      playbackStatus('Не удалось открыть сообщения. Попробуй ещё раз.');
    } finally {messagesButton.disabled=false;}
  }
  messagesButton.onclick=()=>openDirect();
  window.addEventListener('soundwave-ready',watchMessages);
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) clearTimeout(watchTimer);
    else watchMessages();
  });
  adminButton.onclick = async () => {
    if (!user?.admin || !window.soundwaveAccess?.ready || adminButton.disabled) return;
    adminButton.disabled = true;
    try {
      adminAssets ??= Promise.all([
        loadPanelAsset('link','/admin.css'),loadPanelAsset('script','/admin.js'),
      ]);
      await adminAssets;
      if (!user?.admin || !window.soundwaveAccess?.ready || !$('#discord-dialog').open) return;
      adminPanel ??= window.createSoundwaveAdmin(request,errors);
      adminPanel.open();
    } catch {
      adminAssets = null;
      $('#discord-message').textContent = 'Не удалось открыть панель. Попробуй ещё раз.';
      $('#discord-message').hidden = false;
    } finally { adminButton.disabled = false; }
  };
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
    row.append(el('b','room-initial',Array.from(user.username)[0].toLocaleUpperCase()), text,
      action(manage ? 'К комнатам' : 'Профиль', () => {manage = !manage; render();}, 'room-manage'));
    content.append(row);
  }
  function profile() {
    if (window.soundwaveAccess?.ready) subscription();
    const panel = el('section','room-box');
    panel.append(el('strong','','SoundCloud'));
    if (user.soundcloud) {
      panel.append(el('p','room-copy','Привязан профиль ' + user.soundcloud.username +
        '. После отвязки потребуется снова подключить SoundCloud. Лайки и плейлисты сохранятся в SoundCloud.'),
        action('Отвязать профиль', async () => {
          user = (await request('unlink', {})).user;
          if (window.soundwaveAccess) window.soundwaveAccess.reset();
          else render();
        }));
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
    user = null;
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
  function lobby() {
    if (!account.connected) {
      content.append(el('p','room-copy','Для прослушивания войдите в свой SoundCloud.'), connect());
      return;
    }
    const create = el('section','room-box');
    create.append(el('strong','','Своя комната'),el('p','room-copy','Вы управляете музыкой. Друзья подключаются по коду и слышат только публичные треки.'),
      action('Создать комнату', () => attend('rooms', {}), 'accent'));
    const join = submit('Войти', data => {
      const code = listeningRoomCode(data.get('code'));
      if (!code) {say('Вставьте ссылку на комнату или код из 8 латинских букв и цифр.');return;}
      return attend('rooms/join', {code});
    }, invite ? 'accent' : 'secondary');
    join.classList.add('room-join');
    join.prepend(invitationField());
    content.append(create, el('strong','',invite ? 'Приглашение в комнату' : 'Подключиться по коду'),join);
    if (!user.soundcloud) content.append(action('Привязать SoundCloud', () => {manage = true;render();}, 'room-manage'));
  }
  function showRoom(state) {
    if (manage || !dialog.open) return;
    const focus = document.activeElement?.textContent;
    content.replaceChildren();
    userRow();
    const card = el('section','room-box room-live');
    const host = state.members.find(m => m.id === state.hostId);
    const hostLine = el('small','',room.hosting() ? 'Вы ведущий' : 'Ведущий · ');
    if (!room.hosting()) hostLine.append(displayName(host?.username || 'soundwave',host?.vape === true,host?.nameStyle));
    card.append(hostLine);
    const code = el('strong','room-code', state.code);
    const controls = el('div','room-pair');
    const copy = async link => {
      try {
        await navigator.clipboard.writeText(link ? 'soundwave://room/' + state.code : state.code);
        say(link ? 'Ссылка скопирована.' : 'Код скопирован.');
      } catch { const sel = getSelection();sel.selectAllChildren(code);say('Скопируйте выделенный код.'); }
    };
    controls.append(action('Копировать код', () => copy(false)), action('Ссылка', () => copy(true)));
    card.append(code,controls);
    const status = el('div','room-song');
    status.append(el('strong','',state.track?.title || 'Ждём трек'),
      el('small','', !state.track ? (room.hosting() ? 'Закройте это окно и включите публичный трек.' : 'Музыку выбирает ведущий.')
        : (held ? 'Пауза у вас' : state.playing ? 'Играет' : 'Пауза') + ' · ' + state.track.artist));
    const list = el('div','room-members');
    for (const person of state.members) {
      const name = displayName(person.username, person.vape === true,person.nameStyle);
      if (person.id === state.hostId) name.append('· ведущий');
      if (person.id === user.id || !window.soundwaveAccess?.ready) list.append(name);
      else {
        const write = el('button','member-link');
        write.type='button';
        write.title='Написать '+person.username;
        write.setAttribute('aria-label',write.title);
        write.onclick=()=>{ dialog.close(); openDirect(person); };
        write.append(name);
        list.append(write);
      }
    }
    content.append(card,status,el('strong','','В комнате · ' + state.members.length),list);
    if (!room.hosting()) content.append(action(held ? 'Вернуться к эфиру' : 'Синхронизировать', catchUp));
    content.append(action(room.hosting() ? 'Закрыть комнату' : 'Покинуть комнату', () => leave(false)));
    [...content.querySelectorAll('button')].find(b => b.textContent === focus)?.focus({preventScroll:true});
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
        } else {user = null;render();}
        throw e;
      }
      render();
    });
  }
  button.onclick = () => open();
  $('#soundwave-account').onclick = () => open(true);
  $('#social-close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    if (!dialog.open) {content.replaceChildren(); names.cleanup();}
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
