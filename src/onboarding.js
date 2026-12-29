'use strict';

// The native catalog selects the OAuth session for the authenticated soundwave
// user. This screen stays up until the server binding and SoundCloud /me agree.
function startSoundwaveLogin({ request, errors, inviteOnly, onUser }) {
  const root = $('#welcome');
  const form = $('#welcome-form');
  const submit = $('#welcome-submit');
  const email = $('#welcome-email');
  const code = $('#welcome-code');
  const edit = $('#welcome-edit');
  const resend = $('#welcome-resend');
  const name = $('#welcome-name');
  const password = $('#welcome-password');
  const confirmPassword = $('#welcome-confirm');
  const forgot = $('#welcome-forgot');
  const reveal = $('#welcome-reveal');
  const change = $('#welcome-switch');
  const invite = $('#welcome-invite');
  const connect = $('#welcome-connect');
  const action = $('#welcome-action');
  const retry = $('#welcome-retry');
  const network = $('#welcome-network');
  const identity = $('#welcome-identity');
  const copy = $('#welcome-copy');
  const url = $('#welcome-url');
  const cancel = $('#welcome-cancel');
  const signOut = $('#welcome-logout');
  const steps = root.querySelectorAll('.welcome-steps li');
  const returning = 'soundwave-returning-listener';
  let user = null, busy = false, mode = 'register', timer, linkUrl = '', consent = false;
  let proof = null, resendTimer, retryAt = 0, focusField = email;
  let ready = false, closing = false, profileFailed = false;
  let canResume = null;
  const text = (selector, value = '') => {
    const node = $(selector);
    node.textContent = value;
    node.hidden = !value;
  };
  function report(error) {
    const message = errors[error.code] || (error instanceof TypeError ? errors.service_unavailable : error.message)
      || 'Не удалось подключиться. Попробуй ещё раз.';
    const after = error.data?.retryAfter;
    const left = error.data?.attemptsLeft;
    if (error.code === 'invalid_code' && Number.isInteger(left) && left > 0) {
      text('#welcome-error', message + ' Осталось попыток — ' + left + '.');
      return;
    }
    text('#welcome-error', message + (Number.isInteger(after) && after > 0 && after <= 86400
      ? ' Повтори через ' + (after < 60 ? after + ' с.' : Math.ceil(after / 60) + ' мин.') : ''));
  }
  function heading(title, description) {
    const second = !!user;
    steps[second ? 0 : 1].removeAttribute('aria-current');
    steps[second ? 1 : 0].setAttribute('aria-current', 'step');
    text('#welcome-title', title);
    text('#welcome-text', description);
    text('#welcome-privacy');
    text('#welcome-success');
    action.hidden = true;
    action.onclick = null;
    retry.hidden = true;
    retry.textContent = 'Повторить с текущими настройками';
    retry.onclick = () => run(check);
    profileFailed = false;
    $('#welcome-wait').hidden = true;
    signOut.hidden = !second;
    identity.hidden = !second;
    network.hidden = false;
    form.hidden = true;
    connect.hidden = false;
    if (user) {
      identity.querySelector('strong').textContent = user.username;
      const badge = identity.querySelector('.vape-badge');
      if (badge) badge.hidden = user.vape?.lifetime !== true && !(user.vape?.until > user.vape?.serverTime);
      identity.querySelector('.welcome-initial').textContent = Array.from(user.username)[0]?.toUpperCase() || '♪';
    }
  }
  function button(label, fn) {
    action.hidden = false;
    action.textContent = label;
    action.onclick = () => run(fn);
  }
  function hidePassword() {
    password.type = confirmPassword.type = 'password';
    reveal.setAttribute('aria-pressed', 'false');
    reveal.setAttribute('aria-label', 'Показать пароль');
  }
  function clearProof() {
    clearTimeout(resendTimer);
    retryAt = 0;
    proof = null;
    code.value = '';
  }
  function updateResend() {
    clearTimeout(resendTimer);
    const delay = Math.max(0, retryAt - Date.now());
    resend.disabled = busy || !proof || delay > 0;
    resend.textContent = delay ? 'Повтор через ' + Math.ceil(delay/1000) + ' с' : 'Отправить ещё раз';
    if (proof && delay) resendTimer = setTimeout(updateResend, Math.min(1000, delay));
  }
  function credentials(nextMode, pendingProof = null) {
    clearProof();
    mode = nextMode;
    const signup = mode === 'register', recovery = mode === 'recovery';
    const mailFlow = signup || recovery;
    proof = pendingProof;
    consent = false;
    user = null;
    const first = mailFlow && !proof;
    $('.welcome-steps').hidden = recovery;
    if (proof) {
      if (recovery) {
        heading('Новый пароль', 'Если аккаунт существует, код придёт на ' + proof.email + '. Код действует 10 минут.');
      } else {
        heading('Подтверди почту', 'Отправили 6 цифр на ' + proof.email + '. Код действует 10 минут.');
      }
      retryAt = Date.now() + proof.retryAfter * 1000;
    } else if (recovery) {
      heading('Восстановить пароль', 'Укажи почту, с которой ты регистрировался в soundwave.');
    } else if (first) {
      heading('Создать аккаунт', 'Пришлём код на твою почту. Затем выберешь ник и подключишь SoundCloud.');
    } else {
      heading('Войти в soundwave', 'Если ты регистрировался без почты, введи свой прежний ник.');
    }
    text('#welcome-error');
    connect.hidden = true;
    form.hidden = false;
    password.value = confirmPassword.value = '';
    if (!proof) invite.value = '';
    hidePassword();
    email.type = mailFlow ? 'email' : 'text';
    email.autocomplete = mailFlow ? 'email' : 'username';
    email.placeholder = mailFlow ? 'name@example.com' : 'Почта или старый ник';
    if (mailFlow && !email.value.includes('@')) email.value = '';
    text('#welcome-email-label', mailFlow ? 'Электронная почта' : 'Почта или старый ник');
    email.disabled = $('#welcome-email-field').hidden = !!proof;
    name.disabled = $('#welcome-name-field').hidden = !(proof && signup);
    code.disabled = $('#welcome-code-field').hidden = !proof;
    password.disabled = $('.welcome-password-row').hidden = $('.welcome-secret').hidden = first;
    confirmPassword.disabled = $('#welcome-confirm-field').hidden = !(proof && recovery);
    forgot.hidden = mailFlow;
    text('#welcome-password-label', recovery ? 'Новый пароль' : 'Пароль');
    password.autocomplete = mailFlow ? 'new-password' : 'current-password';
    password.placeholder = mailFlow ? 'От 8 символов' : 'Пароль soundwave';
    invite.disabled = $('#welcome-invite-field').hidden = !(signup && first && inviteOnly);
    invite.required = !invite.disabled;
    submit.textContent = first ? 'Получить код' : recovery ? 'Сменить пароль' : signup ? 'Создать аккаунт' : 'Войти';
    $('.welcome-switch').hidden = signup && !!proof;
    change.textContent = recovery ? 'Вернуться ко входу' : signup ? 'Войти' : 'Зарегистрироваться';
    $('.welcome-switch span').textContent = recovery ? '' : signup ? 'Уже есть аккаунт?' : 'Нет аккаунта?';
    focusField = proof ? code : !mailFlow && email.value ? password : email;
    updateResend();
    if (!busy) focusField.focus({preventScroll:true});
  }
  async function sendCode() {
    const address = proof?.email || email.value.trim();
    if (!address.includes('@')) throw Object.assign(new Error(), {code:'invalid_email'});
    const fields = {email:address};
    if (mode === 'register' && inviteOnly) fields.invite = proof?.invite || listeningRoomCode(invite.value) || invite.value.trim();
    const trigger = proof ? resend : submit;
    trigger.textContent = 'Отправляем…';
    try {
      const data = await request(mode === 'recovery' ? 'password-code' : 'registration-code', fields);
      if (typeof data.challenge !== 'string' || !/^[\w-]{32}$/.test(data.challenge)) {
        throw Object.assign(new Error(), {code:'mail_unavailable'});
      }
      credentials(mode, {...fields, challenge:data.challenge, retryAfter:60});
      invite.value = '';
    } catch (error) {
      if (proof && Number.isInteger(error.data?.retryAfter)) {
        retryAt = Date.now() + Math.min(3600,error.data.retryAfter) * 1000;
      }
      throw error;
    } finally {
      if (!proof) submit.textContent = 'Получить код';
    }
  }
  function forgetLink() {
    clearTimeout(timer);
    if (canResume) document.removeEventListener('visibilitychange', canResume);
    canResume = null;
    linkUrl = url.value = '';
    url.hidden = true;
    copy.textContent = 'Скопировать ссылку';
  }
  function reset() {
    if (closing) return;
    closing = true;
    clearProof();
    forgetLink();
    document.body.dataset.login = 'required';
    root.hidden = false;
    heading('Проверяем вход…');
    view.task?.abort();
    stopPlayback();
    // Drop cached pages, queued links, recommendations and pending operations.
    // The Rust worker independently enforces the active account and binding.
    window.location.reload();
  }
  async function run(fn) {
    if (busy || ready || closing) return;
    busy = true;
    clearTimeout(timer);
    if (canResume) document.removeEventListener('visibilitychange', canResume);
    canResume = null;
    text('#welcome-error');
    text('#welcome-success');
    root.setAttribute('aria-busy','true');
    for (const input of [email,code,name,password,confirmPassword,invite]) input.readOnly = true;
    for (const control of [submit,change,forgot,action,retry,network,signOut,cancel,edit,resend]) control.disabled = true;
    try {
      await fn();
    } catch (error) {
      if (closing || ready) return;
      if (!user && error.code === 'login_locked') {
        heading('Проверяем сохранённый вход', 'Закрой другие копии плеера и повтори попытку.');
        button('Повторить', restore);
        retry.textContent = 'Войти заново';
        retry.onclick = () => credentials('login');
        retry.hidden = false;
      } else if (error.code === 'unauthorized') {
        forgetLink();
        credentials('login');
      } else if (user && $('#welcome-wait').hidden && action.hidden) {
        heading('Подключение SoundCloud', 'Проверь подключение. Повторно создавать аккаунт не нужно.');
        button('Повторить', check);
      } else if (!user && form.hidden) {
        heading('Не удалось проверить вход', 'Для входа нужен доступ к серверу soundwave.');
        button('Повторить', restore);
        if (fn === restore && ['service_unavailable','service_timeout','service_proxy'].includes(error.code)) {
          await offerAccountRoute();
        }
      }
      report(error);
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
      for (const input of [email,code,name,password,confirmPassword,invite]) input.readOnly = false;
      for (const control of [submit,change,forgot,action,retry,network,signOut,cancel,edit]) control.disabled = false;
      updateResend();
      if (!form.hidden && !closing) focusField.focus({preventScroll:true});
    }
  }
  function enter(profile) {
    if (!profile.waveScope || user?.soundcloud?.waveScope !== profile.waveScope) {
      throw Object.assign(new Error(), {code:'soundcloud_mismatch'});
    }
    ready = true;
    forgetLink();
    onUser(user);
    Object.assign(account, {checked:true, connected:true, pending:false, exchanging:false,
      username:profile.username || '', avatar:coverUrl(profile.avatar_url) || '', error:''});
    setWaveProfile(profile.waveScope);
    renderProfile();
    root.hidden = true;
    document.body.dataset.login = 'ready';
    window.scrollTo(0,0);
    showOverview();
    window.dispatchEvent(new Event('soundwave-ready'));
  }
  async function bind(profile) {
    heading('Привязываем SoundCloud…');
    try {
      const data = await request('link', {});
      if (data.user?.id !== user.id || data.user?.soundcloud?.waveScope !== profile.waveScope) {
        throw Object.assign(new Error(), {code:'soundcloud_mismatch'});
      }
      user = data.user;
      enter(profile);
    } catch (error) {
      if (error.code === 'unauthorized') throw error;
      consent = false;
      if (error.code === 'soundcloud_in_use') {
        heading('Другой профиль SoundCloud', 'Войди с другим профилем SoundCloud или смени аккаунт soundwave.');
        button('Сменить SoundCloud', replaceProfile);
      } else if (['invalid_soundcloud_token','soundcloud_required'].includes(error.code)) {
        heading('Проверка привязки', 'Проверь этот профиль ещё раз или обнови вход в SoundCloud. Аккаунт soundwave сохранён.');
        button('Обновить вход', replaceProfile);
        retry.hidden = false;
      } else {
        heading('Проверим привязку', 'Повтори проверку, чтобы продолжить с этим профилем.');
        button('Проверить ещё раз', restore);
      }
      report(error);
    }
  }
  function privacy() {
    text('#welcome-privacy', 'После твоего подтверждения сервер soundwave один раз проверит временный токен SoundCloud. Сохранятся только имя и ID профиля.');
  }
  function showConnect(error = '') {
    const linked = user.soundcloud;
    heading('Подключить SoundCloud', linked
      ? 'Войди в привязанный профиль «' + linked.username + '». SoundCloud откроется в браузере.'
      : 'Подтверди вход в браузере. Лайки и плейлисты появятся здесь автоматически.');
    if (!linked) privacy();
    button('Войти в SoundCloud', launch);
    text('#welcome-error', error);
  }
  function waiting(state) {
    heading(state.exchanging ? 'Завершаем вход…' : 'Подтверди вход в браузере',
      state.exchanging ? 'Получили ответ SoundCloud. Проверяем профиль.' :
        'После подтверждения вернись в soundwave. Если браузер не открылся, скопируй ссылку.');
    $('#welcome-wait').hidden = false;
    linkUrl = state.authorization_url || '';
    copy.hidden = !linkUrl || !!state.exchanging;
    if (copy.hidden) {url.value = '';url.hidden = true;}
    timer = setTimeout(() => run(check), 750);
  }
  async function launch() {
    forgetLink();
    consent = true;
    heading('Открываем SoundCloud…');
    const state = await api('/api/login', {method:'POST',priority:true});
    waiting(state);
  }
  async function replaceProfile() {
    heading('Отключаем профиль…');
    await api('/api/disconnect',{method:'POST', priority:true});
    showConnect();
  }
  async function profileProblem(error, alternate, autoRetry) {
    const blocked = error.status === 451;
    const limited = error.status === 429;
    const seconds = error.retryAfter;
    if (limited && autoRetry && !alternate && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 300) {
      // Exactly one deferred read, only while this login is still on screen.
      // Reconfirm any pending link explicitly instead of posting it on a timer.
      consent = false;
      heading('Лимит запросов SoundCloud',
        'Вход в soundwave сохранён. Повторим проверку профиля через ' + seconds + ' с.');
      const owner = user?.id;
      timer = setTimeout(() => {
        const resume = () => {
          if (document.hidden || owner !== user?.id || ready || closing) return;
          return run(() => check(null, false));
        };
        if (!document.hidden) return resume();
        canResume = resume;
        document.addEventListener('visibilitychange', resume);
      }, seconds * 1000 + 300);
      return;
    }
    let offer;
    if (blocked || error.status === 504) {
      try {
        const {selected, relay, windowsProxy} = await api('/api/network', {priority:true});
        if (selected.mode === 'direct' && windowsProxy && !alternate) offer = 'system';
        else if (relay && selected.mode === 'zapret') offer = 'zapretauto';
        else if (relay && !['relay','relaybackup','zapretauto'].includes(selected.mode)) offer = 'relay';
        if (relay && selected.mode === 'relay' && !blocked && !alternate) offer = 'relaybackup';
      } catch { /* Keep the normal retry and settings available. */ }
    }
    if (offer === 'system') {
      heading('Подключение через Windows', 'Плеер сейчас подключается напрямую. В Windows настроен другой маршрут, который может использовать твой VPN.');
      text('#welcome-privacy', 'Проверим профиль через Windows. Если он совпадёт, сохраним «Авто · Windows». Встроенный прокси останется выключенным.');
      button('Проверить и включить авто', () => check('system'));
      retry.hidden = false;
    } else if (offer === 'relaybackup') {
      heading('Сервер каталога не ответил', 'Можно проверить профиль через подключение Windows.');
      text('#welcome-privacy', 'Если профиль доступен, включим резерв Windows в «Обычном» режиме. Плеер будет использовать его при обрывах связи.');
      button('Проверить и включить резерв', () => check('relaybackup'));
      retry.hidden = false;
    } else if (offer === 'zapretauto') {
      heading('Подключение с Zapret', alternate
        ? 'Сервер каталога не ответил. Режим Zapret сохранён без изменений.'
        : blocked ? 'SoundCloud ограничил прямое подключение по региону (403). Zapret не меняет внешний IP.'
          : 'Прямое соединение с каталогом недоступно.');
      text('#welcome-privacy', 'Проверим профиль через soundwave. Если он совпадёт, включим резерв каталога в режиме Zapret. Сервер видит IP и объём трафика. Резерв по HTTPS проверяет сеанс soundwave. Музыка идёт напрямую.');
      button('Проверить и включить резерв', () => check('zapretauto'));
      retry.hidden = false;
    } else if (offer === 'relay') {
      heading('Подключение SoundCloud', alternate === 'system'
        ? 'Windows тоже не смогла подключиться. Настройки остались прежними.'
        : alternate
        ? 'Не удалось проверить профиль через soundwave. Настройки остались прежними.'
        : blocked ? 'SoundCloud ограничил доступ из этой сети. Можно подключить каталог через soundwave.'
          : 'Текущее подключение недоступно. Можно проверить профиль через soundwave.');
      text('#welcome-privacy', 'Сервер видит IP и объём трафика. Резерв по HTTPS проверяет сеанс soundwave. Запросы зашифрованы до SoundCloud. Музыка идёт напрямую. После проверки сохраним режим «Обычный».');
      button(alternate === 'relay' ? 'Повторить через soundwave' : 'Подключиться через soundwave', () => check('relay'));
      retry.hidden = false;
    } else {
      heading(limited ? 'Лимит запросов SoundCloud' : 'Подключение SoundCloud',
        limited ? (seconds ? error.message + ' Вход в soundwave сохранён.'
          : 'Подожди немного и повтори проверку профиля. Вход в soundwave сохранён.')
          : 'Проверь подключение или повтори попытку. Вход в soundwave сохранён.');
      if (!limited) report(error);
      button('Повторить', check);
    }
    profileFailed = true;
  }
  async function check(alternate = null, autoRetry = true) {
    let state;
    try {
      state = await api('/api/status',{priority:true});
    } catch (error) {
      forgetLink();
      heading('Проверка входа');
      button('Повторить', check);
      throw error;
    }
    catalogConfigured = state.configured;
    if (!state.configured) {
      heading('SoundCloud не настроен', 'У этой сборки нет подключения к API SoundCloud.');
      button('Проверить ещё раз', check);
      return;
    }
    if (state.pending) return waiting(state);
    forgetLink();
    if (state.vaultUnavailable) {
      heading('Проверка входа в SoundCloud', 'Windows не удалось прочитать сохранённый вход. Данные не удалены.');
      button('Повторить', check);
      retry.textContent = 'Войти в SoundCloud заново';
      retry.onclick = () => run(launch);
      retry.hidden = false;
      return;
    }
    if (!state.connected) return showConnect(state.error);
    const windows = alternate === 'relaybackup' || alternate === 'system';
    heading(windows ? 'Проверяем через Windows…' : alternate ? 'Проверяем через soundwave…' : 'Проверяем профиль…');
    let profile;
    try {
      profile = alternate
        ? await api(windows ? '/api/profile/windows' : '/api/profile/relay', {method:'POST',priority:true})
        : await api('/api/profile', {priority:true});
      if (!/^[a-f0-9]{64}$/.test(profile.waveScope)) throw Error('Не удалось определить профиль SoundCloud.');
    } catch (error) {
      if (error.status === 401) {
        heading('Войди в SoundCloud заново', 'Срок действия входа истёк.');
        button('Подключить SoundCloud', replaceProfile);
        return;
      }
      return profileProblem(error, alternate, autoRetry);
    }
    if (user.soundcloud && profile.waveScope !== user.soundcloud.waveScope) {
      heading('Профили не совпадают', 'К этому аккаунту привязан «' + user.soundcloud.username +
        '». В браузере выбран «' + profile.username + '».');
      button('Сменить SoundCloud', replaceProfile);
      return;
    }
    if (alternate) {
      try {
        const result = await api('/api/network', {method:'POST',priority:true,
          headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:alternate})});
        if (result.selected?.mode !== alternate) throw Error('Не удалось сохранить подключение.');
        routeArtwork = alternate !== 'system';
        preferredCoverHost = '';
      } catch (error) {
        heading('Не удалось сохранить подключение', 'Проверь настройки подключения и повтори попытку.');
        button('Попробовать ещё раз', () => check(alternate));
        profileFailed = true;
        return report(error);
      }
    }
    if (user.soundcloud) return enter(profile);
    if (consent) return bind(profile);
    heading('Привязать SoundCloud', 'Подключить профиль «' + profile.username + '» к твоему аккаунту?');
    privacy();
    button('Привязать профиль', () => bind(profile));
  }
  async function accept(data) {
    if (!data.user?.id || !data.user?.username) throw Error('Не удалось проверить аккаунт soundwave.');
    clearProof();
    user = data.user;
    try { localStorage.setItem(returning, '1'); } catch {}
    form.reset();
    heading('Проверяем вход…');
    await check();
  }
  // A saved SoundCloud-only route may not reach the account service.
  // Never resend credentials. Validate only /health before saving the
  // explicitly requested change, then resume the normal session read.
  async function offerAccountRoute() {
    let settings;
    try { settings = await api('/api/network', {priority:true}); } catch { return; }
    const selected = settings?.selected;
    if (!selected || closing || ready) return;
    const custom = ['http','socks5'].includes(selected.mode) && selected.port && !selected.account;
    const windows = settings.windowsProxy && ['relay','direct'].includes(selected.mode);
    if (!custom && !windows) return;
    const next = custom ? {...selected, account:true}
      : {mode:selected.mode === 'relay' ? 'relaybackup' : 'system'};
    const same = (a,b) => a?.mode === b.mode && a.port === b.port && a.account === b.account;
    text('#welcome-privacy', custom
      ? 'Сейчас твой прокси используется только для SoundCloud. Если проверка пройдёт, подключим через него и аккаунт, чаты и комнаты.'
      : 'Проверим подключение через Windows. Если сервер ответит, сохраним этот режим.');
    button(custom ? 'Проверить и подключить аккаунт через прокси' : 'Проверить и включить Windows', async () => {
      const options = {method:'POST', priority:true, headers:{'Content-Type':'application/json'}, body:JSON.stringify(next)};
      const check = await api('/api/network/account', options);
      if (closing || ready) return;
      if (check.account?.result !== 'ok') throw Error(check.account?.message || 'Сервер аккаунтов не ответил.');
      const current = await api('/api/network', {priority:true});
      if (closing || ready || !same(current.selected, selected)) return;
      const saved = await api('/api/network', options);
      if (!same(saved.selected, next)) throw Error('Не удалось сохранить подключение.');
      routeArtwork = next.mode !== 'system';
      preferredCoverHost = '';
      await restore();
    });
    retry.hidden = false;
    retry.onclick = () => run(restore);
  }
  async function restore() {
    heading('Проверяем вход…');
    const data = await request('me');
    if (data.user) return accept(data);
    let first = true;
    try { first = !localStorage.getItem(returning); } catch {}
    credentials(first ? 'register' : 'login');
  }

  form.onsubmit = event => {
    event.preventDefault();
    run(async () => {
      const signup = mode === 'register', recovery = mode === 'recovery';
      if ((signup || recovery) && !proof) return sendCode();
      const login = email.value.trim();
      const username = name.value;
      if ((signup || recovery) && !/^\d{6}$/.test(code.value)) {
        focusField = code;
        throw Object.assign(new Error(), {code:'invalid_code'});
      }
      if (signup && !/^[A-Za-z]{4,32}$/.test(username)) {
        focusField = name;
        throw Object.assign(new Error(), {code:'invalid_username'});
      }
      focusField = password;
      if (Array.from(password.value).length < 8 || Array.from(password.value).length > 128) {
        throw Object.assign(new Error(), {code:'invalid_password'});
      }
      if (recovery && confirmPassword.value !== password.value) {
        focusField = confirmPassword;
        throw Object.assign(new Error(), {code:'password_mismatch'});
      }
      const identity = recovery ? {...proof, code:code.value} : signup ? {...proof, username, code:code.value}
        : login.includes('@') ? {email:login} : {username:login};
      delete identity.retryAfter;
      const data = {...identity, password:password.value};
      hidePassword();
      submit.textContent = recovery ? 'Сохраняем…' : signup ? 'Создаём аккаунт…' : 'Входим…';
      try {
        if (recovery) {
          const result = await request('reset-password', data);
          if (result?.ok !== true) throw Object.assign(new Error(), {code:'service_unavailable'});
          email.value = proof.email;
          credentials('login');
          text('#welcome-text', 'Введи новый пароль, чтобы продолжить.');
          text('#welcome-success', 'Пароль изменён. Все прежние сеансы soundwave завершены.');
          return;
        }
        await accept(await request(mode, data));
      }
      catch (error) {
        if (error.code === 'invalid_code' || error.code === 'code_expired') {
          code.value = '';
          focusField = code;
        } else if (error.code === 'username_taken' || error.code === 'invalid_username') focusField = name;
        else {
          password.value = confirmPassword.value = '';
          if (error.code === 'email_taken') credentials('login');
          if (error.code === 'invalid_email') focusField = email;
        }
        throw error;
      }
      finally { submit.textContent = mode === 'recovery' ? 'Сменить пароль' : mode === 'register' ? 'Создать аккаунт' : 'Войти'; }
    });
  };
  reveal.onclick = () => {
    if (password.type === 'text') return hidePassword();
    password.type = confirmPassword.type = 'text';
    reveal.setAttribute('aria-pressed','true');
    reveal.setAttribute('aria-label','Скрыть пароль');
  };
  change.onclick = () => credentials(mode === 'login' ? 'register' : 'login');
  forgot.onclick = () => credentials('recovery');
  edit.onclick = () => credentials(mode);
  resend.onclick = () => { if (proof && Date.now() >= retryAt) return run(sendCode); };
  copy.onclick = async () => {
    if (!linkUrl) return;
    try {
      await navigator.clipboard.writeText(linkUrl);
      copy.textContent = 'Ссылка скопирована';
    } catch {
      if (!linkUrl) return;
      url.value = linkUrl;
      url.hidden = false;
      url.select();
    }
  };
  cancel.onclick = () => run(async () => {
    consent = false;
    forgetLink();
    heading('Отменяем вход…');
    await api('/api/cancel-login', {method:'POST',priority:true});
    await check();
  });
  signOut.onclick = () => run(async () => {
    consent = false;
    if (!$('#welcome-wait').hidden) {
      forgetLink();
      heading('Отменяем вход…');
      await api('/api/cancel-login', {method:'POST',priority:true});
    }
    await request('logout', {});
    credentials('login');
  });
  network.onclick = () => $('#discord-settings').click();
  function networkChanged() {
    // Saving a route may unblock a saved login. Never resubmit a password,
    // verification code or account-linking request on a settings change.
    if (!user && form.hidden && !ready && !closing) return run(restore);
    if (!user && !form.hidden) {
      text('#welcome-error');
      text('#welcome-success','Подключение сохранено. Продолжи вход.');
      return;
    }
    if (profileFailed && user && !ready && !closing) {
      consent = false;
      return run(check);
    }
  }
  let checking;
  function recheck() {
    // A resource can return 401 without invalidating the entire session.
    if (!checking && ready && !closing) {
      checking = api('/api/status', {priority:true}).then(state => {
        if (!state.connected) reset();
      }).catch(error => {
        if (error.status === 401) reset();
      }).finally(() => { checking = null; });
    }
  }
  async function unlinkSoundCloud() {
    if (!ready || closing || !user?.soundcloud) return;
    await request('unlink', {});
    reset();
  }
  window.soundwaveAccess = {reset, recheck, networkChanged, unlinkSoundCloud, get signedIn() { return !!user; },
    get canCheckProfile() { return !!user && !closing && (ready || profileFailed); },
    get username() { return ready ? user?.username : ''; },
    get ready() { return ready && !closing; }};
  run(restore);
}
