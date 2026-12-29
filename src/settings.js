'use strict';

const holidayThemeKey = 'soundwave-holiday-theme';
const snowFrameInterval = 50;

function setupNetworkSettings(dialog, dirty) {
  const routes = [...dialog.querySelectorAll('[data-route]')];
  const mode = $('#network-mode');
  const port = $('#network-port');
  const direct = $('#network-target');
  const backup = $('#network-backup');
  const zapretBackup = $('#network-zapret');
  const zapretTest = $('#network-zapret-test');
  const windowsTest = $('#network-windows-test');
  const accountProxy = $('#network-via-proxy');
  const accountTest = $('#network-account-test');
  const check = $('#network-check');
  const profileCheck = $('#network-profile-check');
  const result = $('#network-result');
  const service = $('#network-account');
  const detail = $('#network-detail');
  const submit = $('#settings-save');
  const ports = { http: '10809', socks5: '10808' };
  let saved, gateway, relay, route, verified;
  let revision = 0;
  let checking = false;
  let retryOnClose = false;
  let probe, accountRepair;

  function report(text, state = '', account = null) {
    profileCheck.hidden = true;
    zapretTest.hidden = true;
    windowsTest.hidden = true;
    accountTest.hidden = true;
    accountRepair = null;
    windowsTest.textContent = 'Проверить через Windows';
    retryOnClose = false;
    service.hidden = !account;
    service.dataset.result = account?.result || '';
    service.textContent = account ? 'Аккаунт soundwave · ' + account.message : '';
    if (account) text = 'Каталог SoundCloud · ' + text;
    result.textContent = text;
    result.dataset.result = state;
    if (text) $('#network-status').scrollIntoView({block: 'nearest'});
  }

  function selection() {
    if (route === 'zapret' && relay && zapretBackup.checked) return {mode: 'zapretauto'};
    if (route === 'normal' && relay) return {mode: backup.checked ? 'relaybackup' : 'relay'};
    if (route === 'normal') return {mode: gateway ? 'gateway' : 'system'};
    if (route === 'direct') return {mode: direct.value};
    if (route !== 'custom') return {mode: route};
    const value = Number(port.value);
    if (!/^[0-9]{1,5}$/.test(port.value) || value < 1 || value > 65535) return null;
    return {mode: mode.value, port: value, ...(accountProxy.checked ? {account:true} : {})};
  }

  function changed() {
    if (!saved) return false;
    const value = selection();
    return !value || value.mode !== saved.mode || value.port !== saved.port || value.account !== saved.account;
  }

  function update(scroll = false) {
    revision++;
    probe = null;
    verified = null;
    report('');
    port.removeAttribute('aria-invalid');
    const custom = route === 'custom';
    const automatic = route === 'normal';
    const hasServer = Boolean(relay || gateway);
    const chooseDirect = route === 'direct';
    $('#network-fields').hidden = !custom;
    $('#network-account-row').hidden = !custom;
    $('#network-direct').hidden = !chooseDirect;
    $('#network-backup-row').hidden = !automatic || !relay;
    $('#network-zapret-row').hidden = route !== 'zapret' || !relay;
    port.disabled = !custom;
    const usingServer = hasServer && automatic;
    $('[data-route="direct"] small').textContent = direct.value === 'system'
      ? 'Авто · через подключение Windows'
      : 'Только напрямую, без системного прокси';
    $('[data-route="normal"] small').textContent = hasServer
      ? 'Каталог через встроенный прокси, музыка напрямую'
      : 'Используются настройки подключения Windows';
    $('[data-route="zapret"] small').textContent = relay && zapretBackup.checked
      ? 'Прямое подключение с резервом для каталога'
      : 'Прямое соединение с уже запущенным Zapret';
    const hint = custom
      ? 'Укажи порт прокси на этом ПК. MTProto для Telegram не подходит. '
        + (accountProxy.checked ? 'Вход в soundwave, сообщения и комнаты тоже пойдут через прокси.'
          : 'Прокси используется для SoundCloud. К аккаунту soundwave подключимся напрямую.')
      : usingServer && relay ? 'Запросы к каталогу зашифрованы до SoundCloud. Сервер видит IP и объём трафика. Резерв по HTTPS проверяет сеанс soundwave. Музыка идёт напрямую.'
        + (backup.checked ? ' При сбое плеер сможет на минуту перейти на подключение Windows.' : '')
      : usingServer ? 'При сохранении ' + gateway + ' будет получать запросы к каталогу и временный токен SoundCloud. Аудио идёт напрямую.'
      : route === 'zapret' ? 'Запусти Zapret отдельно. ' + (relay && zapretBackup.checked
        ? 'При региональном отказе или обрыве связи каталог пойдёт через soundwave. Сервер видит IP и объём трафика. Резерв по HTTPS проверяет сеанс soundwave. Музыка и обложки идут напрямую.'
        : 'Каталог и музыка загружаются напрямую. Zapret не меняет внешний IP.')
      : chooseDirect ? (direct.value === 'system'
        ? 'Запусти VPN или Zapret, если они нужны в твоей сети. Плеер использует настройки Windows. Вводить порт не нужно.'
        : 'Плеер пропускает системный прокси. Если VPN работает через него, выбери «Авто · Windows».')
      : '';
    $('#network-hint').textContent = hint;
    $('#network-hint').hidden = !hint;
    detail.hidden = !hint && !chooseDirect;
    for (const button of routes) {
      const current = button.dataset.route === route;
      button.setAttribute('aria-checked', String(current));
      button.tabIndex = current ? 0 : -1;
      if (current) {
        $('.connection-node strong').textContent = button.querySelector('strong').textContent;
        $('.connection-node img').src = button.querySelector('img').src;
      }
    }
    if (scroll && !detail.hidden) detail.scrollIntoView({block: 'nearest'});
    dirty();
  }

  async function request(path, data) {
    const options = data ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    } : {};
    if (path === '/check' || path === '/account') options.signal = AbortSignal.timeout(8500);
    const response = await playerFetch('/api/network' + path, options);
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Проверь параметры подключения.');
    return value;
  }

  async function open() {
    const current = ++revision;
    probe = null;
    saved = verified = null;
    ports.http = '10809';
    ports.socks5 = '10808';
    detail.hidden = port.disabled = check.disabled = true;
    for (const button of routes) button.disabled = true;
    report('');
    try {
      const {selected, gateway: base, relay: available, windowsProxy} = await request('');
      if (current !== revision) return;
      saved = selected;
      gateway = base && new URL(base).hostname;
      relay = available;
      route = saved.port ? 'custom'
        : saved.mode === 'zapretauto' ? 'zapret'
        : saved.mode === 'system' ? 'direct'
        : ['gateway', 'relay', 'relaybackup'].includes(saved.mode) ? 'normal' : saved.mode;
      backup.checked = saved.mode === 'relaybackup';
      // Keep a previously saved direct-only selection direct until the user opts in.
      zapretBackup.checked = Boolean(relay && saved.mode !== 'zapret');
      // A newly selected custom proxy can cover both services. Keep a
      // stored split route or a deliberate direct choice exactly as saved.
      accountProxy.checked = saved.account === true || (!saved.port &&
        (saved.mode === 'system' || saved.mode === 'relaybackup'));
      // "Off" means no soundwave proxy. Follow Windows unless the listener
      // deliberately saved a route that ignores the system proxy.
      direct.value = saved.mode === 'direct' ? 'direct' : 'system';
      mode.value = saved.port ? saved.mode : 'http';
      if (saved.port) ports[saved.mode] = String(saved.port);
      port.value = ports[mode.value];
      for (const button of routes) {
        button.hidden = button.dataset.route === 'normal' && !(relay || gateway);
        button.disabled = button.hidden || button.dataset.route === 'stream';
      }
      check.disabled = checking;
      update();
      if (saved.mode === 'direct' && windowsProxy) {
        result.textContent = 'Сейчас плеер подключается напрямую. Если твой VPN использует системный прокси, проверь подключение через Windows.';
        windowsTest.hidden = false;
      }
    } catch {
      if (current === revision) report('Не удалось прочитать настройки сети.', 'error');
    }
  }

  for (const button of routes) {
    button.onclick = () => {
      route = button.dataset.route;
      update(true);
    };
    button.onkeydown = event => {
      const choices = routes.filter(item => !item.disabled);
      const index = choices.indexOf(button);
      const last = choices.length - 1;
      const direction = {ArrowUp: -1, ArrowDown: 1, ArrowLeft: -1, ArrowRight: 1};
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
        : Object.hasOwn(direction, event.key)
          ? (index + direction[event.key] + choices.length) % choices.length : null;
      if (next === null) return;
      event.preventDefault();
      choices[next].focus();
      choices[next].click();
    };
  }
  direct.onchange = () => update(true);
  backup.onchange = () => update(true);
  zapretBackup.onchange = () => update(true);
  accountProxy.onchange = () => update(true);
  mode.onchange = () => { port.value = ports[mode.value]; update(); };
  port.oninput = () => { ports[mode.value] = port.value; update(); };
  dialog.addEventListener('close', () => { if (!dialog.open) revision++; });

  function validate() {
    const next = selection();
    if (next) return next;
    port.setAttribute('aria-invalid', 'true');
    port.focus();
    throw new Error('Порт должен быть от 1 до 65535.');
  }

  async function verify(next, profile = false, reuse = null) {
    if (checking || !dialog.open) return false;
    const current = revision;
    const account = profile && probe?.revision === current ? probe.account : null;
    if (profile && (!account || !globalThis.soundwaveAccess?.canCheckProfile ||
        next.mode === 'gateway' || profileCheck.hidden)) return false;
    probe = null;
    // A failed manual recheck must invalidate a previous success immediately.
    verified = null;
    checking = check.disabled = true;
    const saving = submit.disabled;
    submit.disabled = true;
    report(profile ? 'Проверяем твой профиль…' : reuse ? 'Проверяем аккаунт…' : 'Проверяем подключение…', '', account);
    try {
      if (profile) {
        const response = await playerFetch('/api/profile/check', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify(next), signal:AbortSignal.timeout(15000)
        });
        const data = await response.json();
        if (current !== revision || !dialog.open || !globalThis.soundwaveAccess?.canCheckProfile) return false;
        if (!response.ok || data.ok !== true) {
          const limited = response.status === 429;
          const delay = limited && Number.isSafeInteger(data.retryAfter) && data.retryAfter > 0 && data.retryAfter <= 86400
            ? ' Повтори через ' + (data.retryAfter < 60 ? data.retryAfter + ' с.' : Math.ceil(data.retryAfter / 60) + ' мин.') : '';
          report((data.error || 'Проверить профиль не удалось.') + delay, limited ? 'limited' : 'error', account);
          return false;
        }
        report((!data.backup ? 'Профиль доступен.' : next.mode === 'zapretauto'
          ? 'Профиль доступен через резерв soundwave.' : 'Профиль доступен через резерв Windows.')
          + (changed() ? ' Сохрани режим, чтобы применить его.' : ''), 'ok', account);
        verified = performance.now();
        retryOnClose = !changed();
        return true;
      }
      const data = reuse ? {...reuse, account:(await request('/account', next)).account} : await request('/check', next);
      if (current !== revision || !dialog.open) return false;
      const usable = state => state === 'ok' || state === 'limited';
      const accountOk = data.account ? usable(data.account.result) : !reuse;
      if (reuse && !data.account) throw Error('Не удалось проверить сервер аккаунтов.');
      const firstStep = globalThis.soundwaveAccess?.signedIn === false;
      const canVerifyProfile = data.account?.result === 'ok' && next.mode !== 'gateway' && globalThis.soundwaveAccess?.canCheckProfile;
      const forLogin = firstStep && data.account?.result === 'ok' && !usable(data.result);
      let guidance = '';
      if (firstStep && data.account?.result === 'ok' && data.result === 'limited') {
        guidance = changed() ? ' Сохрани режим и войди в soundwave. Библиотеку проверим после входа.'
          : ' Закрой настройки и войди в soundwave. Библиотеку проверим после входа.';
      }
      else if (forLogin) guidance = ' Для входа в soundwave это подключение подходит.';
      else if (accountOk && data.result === 'limited') {
        guidance = canVerifyProfile ? ' Проверь доступ к своему профилю.' :
          changed() ? ' Сохрани режим и проверь доступ.' : ' Проверь доступ в плеере.';
      }
      if (!guidance && data.result === 'ok' && changed()) guidance = ' Нажми «Сохранить», чтобы применить подключение.';
      else if (!guidance && data.result === 'error' && next.mode === 'system') {
        guidance = ' Если включал VPN или Zapret, проверь, что он работает, и нажми «Проверить» ещё раз.';
      }
      report(data.message + guidance, data.result, data.account);
      const offer = !accountOk && data.account?.offer;
      if (next.port && offer === (next.account ? 'direct' : 'proxy')) {
        accountRepair = {current, next, data, at:performance.now()};
        accountTest.textContent = next.account ? 'Проверить аккаунт напрямую' : 'Проверить аккаунт через свой прокси';
        accountTest.hidden = false;
        accountTest.scrollIntoView({block:'nearest'});
      }
      const offerBackup = next.mode === 'relay' && (offer === 'windows' ||
        (data.result === 'error' && data.offerBackup === true));
      const fromZapret = relay && route === 'zapret' && offer === 'windows';
      windowsTest.textContent = fromZapret ? 'Проверить «Обычный» с резервом Windows'
        : offerBackup ? 'Проверить с резервом Windows' : 'Проверить через Windows';
      windowsTest.hidden = !offerBackup && !fromZapret && !(next.mode === 'direct' && (!accountOk || data.result === 'error'));
      zapretTest.hidden = !(relay && next.mode === 'zapret' && data.result === 'error');
      if (canVerifyProfile) {
        probe = {revision: current, account: data.account};
        profileCheck.hidden = false;
        profileCheck.scrollIntoView({block:'nearest'});
      }
      if (!accountOk || (!usable(data.result) && !forLogin)) return false;
      verified = performance.now();
      retryOnClose = !changed() && data.result === 'ok' && (!data.account || data.account.result === 'ok');
      return true;
    } catch (error) {
      if (current === revision) report(error.name === 'TimeoutError'
        ? 'Сервер не ответил вовремя. Повтори проверку.' : error.message, 'error', account);
      return false;
    } finally {
      checking = false;
      check.disabled = !saved;
      submit.disabled = saving;
    }
  }
  check.onclick = () => {
    try { verify(validate()); }
    catch (error) { report(error.message, 'error'); }
  };
  zapretTest.onclick = () => {
    if (zapretTest.hidden || checking || route !== 'zapret' || !relay) return;
    zapretBackup.checked = true;
    update();
    verify(selection());
  };
  accountTest.onclick = () => {
    if (accountTest.hidden || checking || !accountRepair || route !== 'custom' || !dialog.open) return;
    const {current, next, data, at} = accountRepair;
    const selected = selection();
    if (current !== revision || !selected || selected.mode !== next.mode || selected.port !== next.port ||
        selected.account !== next.account) return;
    accountProxy.checked = !next.account;
    update();
    // Only the account path changes. Reuse a fresh anonymous catalog check
    // for the exact same proxy, including a rate-limited response.
    const reuse = performance.now() - at <= 30000 && ['ok','limited'].includes(data.result) ? data : null;
    verify(selection(), false, reuse);
  };
  windowsTest.onclick = () => {
    if (windowsTest.hidden || checking) return;
    if (route === 'zapret' && relay) { route = 'normal'; backup.checked = true; }
    else if (route === 'normal' && relay && !backup.checked) backup.checked = true;
    else if (route === 'direct' && direct.value === 'direct') direct.value = 'system';
    else return;
    update();
    verify(selection());
  };
  profileCheck.onclick = () => {
    try { verify(validate(), true); }
    catch (error) { report(error.message, 'error'); }
  };

  async function save() {
    if (checking) return null;
    if (!changed()) return false;
    const next = validate();
    const needsTest = next.port || ['relay','relaybackup','gateway','zapret','zapretauto'].includes(next.mode);
    if (needsTest && (!verified || performance.now() - verified > 30000)) {
      if (!await verify(next)) return null;
    }
    if (!dialog.open || checking) return null;
    saved = (await request('', next)).selected;
    retryOnClose = false;
    routeArtwork = saved.mode !== 'system';
    preferredCoverHost = '';
    return true;
  }
  function takeRetry() {
    const retry = retryOnClose && !changed() && performance.now() - verified < 30000;
    retryOnClose = false;
    return retry;
  }
  return { open, save, changed, takeRetry };
}

function addSnowflakes(overlay) {
  const flakes = [];
  for (let index = 0; index < 12; index++) {
    const flake = document.createElement('span');
    flake.className = 'holiday-flake';
    flake.textContent = '\u2744';
    flake.style.setProperty('--snow-x', `${(4 + index * 17) % 96}%`);
    flake.style.setProperty('--snow-size', `${8 + (index * 3) % 7}px`);
    flake.style.setProperty('--snow-opacity', String(.26 + (index % 4) * .075));
    overlay.append(flake);
    flakes.push({
      node: flake, duration: 13000 + (index * 7) % 12 * 1000,
      offset: (index * .618 + .15) % 1, drift: index % 2 === 0 ? 14 : -14,
    });
  }
  return flakes;
}

// Open this account's device list only while the tab is visible. Refresh
// from the normal social watch instead of keeping a second polling timer.
function setupSessionPanel(request,errors) {
  const dialog=$('#discord-dialog'), tab=$('[data-panel="sessions"]');
  const rows=$('#session-rows'), status=$('#session-status'), refresh=$('#sessions-refresh');
  const endAll=$('#session-end-all'), confirm=$('#session-confirm');
  const password=$('#session-password'), submit=$('#session-end'), cancel=$('#session-cancel');
  const error=$('#session-error');
  let owner, revision=0, selected=false, last=0, targets=[], busy=false;
  const date=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
  const element=(tag,cls,text)=>{
    const entry=document.createElement(tag);
    entry.className=cls;
    if (text!==undefined) entry.textContent=text;
    return entry;
  };
  function message(text='') {
    status.textContent=text;
    status.hidden=!text;
  }
  function resetConfirm() {
    targets=[];
    password.value='';
    error.textContent='';
    error.hidden=true;
    if (confirm.open) confirm.close();
  }
  function reset() {
    revision++;
    selected=busy=false;
    resetConfirm();
    rows.replaceChildren();
    endAll.hidden=refresh.hidden=true;
    endAll.onclick=null;
    message();
  }
  function ask(entries,all=false) {
    if (!selected || busy || !entries.length || confirm.open) return;
    targets=entries.map(entry=>entry.id);
    $('#session-heading').textContent=all?'Завершить другие сеансы?':'Завершить сеанс № '+entries[0].tag+'?';
    $('#session-hint').textContent=all
      ? 'На других устройствах из списка потребуется войти заново. Этот сеанс останется активным.'
      : 'Для входа на этом устройстве снова понадобится пароль. Ты останешься в аккаунте на этом компьютере.';
    submit.disabled=cancel.disabled=password.disabled=false;
    confirm.showModal();
    password.focus();
  }
  function render({serverTime,sessions}) {
    if (!Number.isSafeInteger(serverTime) || !Array.isArray(sessions) || sessions.length>10 ||
        sessions.filter(s=>s.current===true).length!==1 ||
        sessions.some(s=>!s.current && !/^[a-f0-9]{24}$/.test(s.id))) throw Error();
    const others=sessions.filter(s=>!s.current);
    const nodes=[];
    for (const s of sessions) {
      const online=Number.isSafeInteger(s.lastSeen) && serverTime-s.lastSeen<=60_000;
      const tile=element('article','session-device');
      const details=element('div','session-info');
      const title=element('div','session-title');
      const label=s.current?'Этот компьютер':s.platform==='windows'?'Windows':'soundwave';
      title.append(element('strong','',label),element('span','session-tag','№ '+s.tag));
      if (online) title.append(element('span','session-live','В сети'));
      const client=[s.current && s.platform==='windows'?'Windows':'',s.version?'v'+s.version:''].filter(Boolean);
      const signed='Вход '+date.format(s.signedInAt);
      details.append(title,element('small','',[...client,signed].join(' · ')));
      if (!online) details.append(element('small','',s.lastSeen?'Активность '+date.format(s.lastSeen):'Последняя активность неизвестна'));
      tile.append(details);
      if (!s.current) {
        const end=element('button','session-action','Завершить');
        end.type='button';
        end.setAttribute('aria-label','Завершить сеанс № '+s.tag);
        end.onclick=()=>ask([s]);
        tile.append(end);
      }
      nodes.push(tile);
    }
    if (!others.length) nodes.push(element('p','session-empty','Других активных сеансов нет.'));
    rows.replaceChildren(...nodes);
    endAll.hidden=others.length<2;
    endAll.onclick=()=>ask(others,true);
  }
  function explain(err) {
    if (err.code==='invalid_credentials') return 'Неверный пароль soundwave.';
    if (err.code==='sessions_changed') return 'Список сеансов изменился. Обнови его и повтори.';
    if (err.status===404) return 'Управление сеансами на сервере пока недоступно.';
    return errors[err.code]||'Не удалось обновить сеансы. Проверь подключение.';
  }
  async function load(quiet=false) {
    if (!owner || !selected || busy || confirm.open || !window.soundwaveAccess?.ready) return;
    busy=refresh.disabled=true;
    const current=++revision;
    last=performance.now();
    if (!quiet) message('Проверяем сеансы…');
    try {
      const response=await request('sessions/list',{});
      if (current!==revision || !dialog.open) return;
      render(response);
      message();
    } catch (err) {
      if (current===revision) message(explain(err));
    } finally {
      if (current===revision) busy=refresh.disabled=false;
    }
  }
  cancel.onclick=resetConfirm;
  confirm.addEventListener('cancel',event=>{if (busy) event.preventDefault();});
  confirm.addEventListener('close',()=>{if (!confirm.open) resetConfirm();});
  confirm.querySelector('form').onsubmit=async event=>{
    event.preventDefault();
    if (!confirm.open || busy || !targets.length || !password.value || !selected) return;
    const current=++revision;
    busy=refresh.disabled=submit.disabled=cancel.disabled=password.disabled=true;
    error.hidden=true;
    try {
      const result=request('sessions/revoke',{ids:targets,password:password.value});
      password.value='';
      const data=await result;
      if (current!==revision) return;
      render(data);
      message(targets.length===1?'Сеанс завершён.':'Другие сеансы завершены.');
      resetConfirm();
      last=performance.now();
    } catch (err) {
      if (current!==revision) return;
      if (err.code==='sessions_changed') {
        resetConfirm();
        message(explain(err));
      } else {
        error.textContent=explain(err);
        error.hidden=false;
      }
    } finally {
      if (current===revision) {
        busy=refresh.disabled=submit.disabled=cancel.disabled=password.disabled=false;
        if (confirm.open) password.focus();
      }
    }
  };
  refresh.onclick=()=>load();
  dialog.addEventListener('close',()=>{if (!dialog.open) reset();});
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) password.value='';
    else if (selected) load(true);
  });
  return {
    account(id) {
      if (owner!==id) reset();
      owner=id;
      tab.hidden=!owner;
    },
    select(on) {
      reset();
      if (on && owner) {
        selected=true;
        refresh.hidden=false;
        load();
      }
    },
    tick() {
      if (selected && !document.hidden && performance.now()-last>=30_000) load(true);
    },
  };
}

document.addEventListener('DOMContentLoaded', () => {
  const dialog = $('#discord-dialog');
  const input = $('#discord-id');
  const enabled = $('#discord-enabled');
  const message = $('#discord-message');
  const unlink = $('#soundcloud-unlink');
  const confirmUnlink = $('#confirm-unlink');
  const theme = $('#holiday-enabled');
  const tray = $('#tray-enabled');
  const trayKey = 'soundwave-close-to-tray';
  let trayEnabled = true;
  try { trayEnabled = localStorage.getItem(trayKey) !== 'off'; } catch {}
  function applyTray() {
    const token = $('meta[name="soundwave-token"]').content;
    window.ipc?.postMessage(JSON.stringify({ tray: trayEnabled, token }));
  }
  if (!trayEnabled) applyTray();
  const snow = $('#holiday-snow');
  const submit = $('#settings-save');
  const level = $('#settings-volume');
  const volume = $('#volume');
  const network = setupNetworkSettings(dialog, dirty);
  const mix = window.soundwaveMix?.settings(dirty);
  const rpc = setupDiscordEditor(enabled, dirty);
  const palette = window.soundwaveVape;
  palette.connect(dirty);
  const names = window.soundwaveNames;
  names.connect(dirty);
  const panels = [...dialog.querySelectorAll('[data-panel]')];
  let page = 'network';
  let initialVolume;
  let importRevision = 0;

  async function selectImport(active) {
    const revision = ++importRevision;
    if (!active) {
      window.soundwavePlaylistImport?.pause();
      return;
    }
    const status = $('#import-loading');
    status.textContent = 'Открываем список…';
    status.hidden = false;
    $('#import-content').hidden = true;
    try {
      await window.loadPlaylistImport();
      if (revision !== importRevision || !dialog.open) return;
      window.soundwavePlaylistImport.open();
      status.hidden = true;
      $('#import-content').hidden = false;
    } catch {
      if (revision === importRevision) status.textContent = 'Не удалось открыть перенос. Выбери раздел ещё раз.';
    }
  }

  function showPanel(name) {
    page = name;
    for (const button of panels) {
      if (button.dataset.panel === page) {
        button.setAttribute('aria-current', 'page');
        $('#discord-heading').textContent = button.getAttribute('aria-label') || button.textContent;
      } else button.removeAttribute('aria-current');
    }
    for (const panel of dialog.querySelectorAll('[data-settings]')) {
      panel.hidden = panel.dataset.settings !== page;
    }
    $('#network-check').hidden = name !== 'network';
    unlink.open = false;
    unlink.hidden = page !== 'integrations' || !(window.soundwaveAccess?.ready ||
      (document.body.dataset.login === 'standalone' && account.connected));
    window.soundwaveSessions?.select(page==='sessions');
    rpc.select(page === 'integrations');
    selectImport(page==='import');
    $('.settings-scroll').scrollTop = 0;
  }
  for (const button of panels) button.onclick = () => showPanel(button.dataset.panel);
  function canLeaveSettings() {
    if (submit.disabled || confirmUnlink.disabled) return false;
    if (!submit.hidden) {
      message.textContent = 'Сохрани изменения или закрой настройки, чтобы отменить их.';
      message.hidden = false;
      return false;
    }
    return true;
  }
  $('#settings-profile').onclick = () => {
    if (!canLeaveSettings()) return;
    dialog.close();
    if (window.soundwaveAccess?.ready) $('#soundwave-account').click();
    else showAccount();
  };
  $('#import-open').onclick = () => {
    if (!canLeaveSettings()) return;
    dialog.close();
    $('#playlist-filter').value = '';
    $('#playlist-scope').value = 'own';
    showAccount(playlistGridSection, null);
  };
  $('#playlist-import').addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target.tagName === 'INPUT') event.preventDefault();
  });
  confirmUnlink.onclick = async () => {
    if (!dialog.open || unlink.hidden || !unlink.open || !canLeaveSettings()) return;
    confirmUnlink.disabled = true;
    message.hidden = true;
    try {
      if (window.soundwaveAccess?.ready) {
        await window.soundwaveAccess.unlinkSoundCloud();
      } else if (document.body.dataset.login === 'standalone' && account.connected && !account.busy) {
        await disconnectLocalAccount();
        dialog.close();
        showAccount();
      }
    } catch (error) {
      message.textContent = error.message || 'Не удалось отвязать SoundCloud. Проверь подключение и повтори попытку.';
      message.hidden = false;
    } finally {
      confirmUnlink.disabled = false;
    }
  };
  $('#vape-manage').onclick = () => $('#settings-profile').click();
  function dirty() {
    message.hidden = true;
    $('#settings-level').textContent = level.value + '%';
    submit.hidden = !(network.changed() || mix?.changed() || palette.changed() || names.changed() || theme.checked !== holidayEnabled ||
      tray.checked !== trayEnabled || enabled.checked !== (discordSettings?.enabled ?? true) || rpc.changed() || level.value !== initialVolume ||
      (!defaultDiscordId && input.value.trim() !== (discordSettings?.id || '')));
  }
  for (const field of [input, theme, tray, level]) field.addEventListener('input', dirty);
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let holidayEnabled = false;
  let flakes = [];
  let snowTimer;
  let fallDistance = window.innerHeight + 36;
  try { holidayEnabled = localStorage.getItem(holidayThemeKey) === 'on'; } catch {}

  function drawSnow() {
    const time = reducedMotion.matches ? 0 : performance.now();
    for (const {node, duration, offset, drift} of flakes) {
      const progress = (offset + time / duration) % 1;
      node.style.transform = `translate(${Math.round(drift * progress)}px, ${Math.round(fallDistance * progress)}px)`;
    }
  }

  function updateSnowVisibility() {
    snow.hidden = document.body.dataset.login === 'required' || document.hidden || $('#update-dialog').open || !document.body.classList.contains('holiday-theme');
    if (snow.hidden || reducedMotion.matches) {
      clearInterval(snowTimer);
      snowTimer = undefined;
    }
    if (snow.hidden || globalThis.__native) return;
    drawSnow();
    if (snowTimer === undefined && !reducedMotion.matches) {
      snowTimer = setInterval(drawSnow, snowFrameInterval);
    }
  }

  function applyTheme(active) {
    if (active && !globalThis.__native && !flakes.length) flakes = addSnowflakes(snow);
    if (!active && flakes.length) {
      snow.replaceChildren();
      flakes = [];
    }
    document.body.classList.toggle('holiday-theme', active);
    updateSnowVisibility();
  }

  applyTheme(holidayEnabled);
  window.addEventListener('soundwave-ready', updateSnowVisibility, {once:true});
  document.addEventListener('visibilitychange', updateSnowVisibility);
  $('#update-dialog').addEventListener('toggle', updateSnowVisibility);
  reducedMotion.addEventListener('change', updateSnowVisibility);
  window.addEventListener('resize', () => {
    fallDistance = window.innerHeight + 36;
    if (!snow.hidden) drawSnow();
  });
  theme.onchange = () => applyTheme(theme.checked);
  function resumeNetworkReads(changed) {
    if (document.body.dataset.login === 'required') {
      if (changed || window.soundwaveAccess?.signedIn || $('#welcome-form')?.hidden) {
        window.soundwaveAccess?.networkChanged?.();
      }
      return;
    }
    if (libraryWaitSeconds() || (!changed && (view.loading || discovery.active))) return;
    if (view.name === 'discover' && account.connected && (changed || overview?.connectionError)) showOverview();
    else if (view.name === 'account' && account.connected && (changed || account.error || paging.error)) showAccount();
    else if (view.name === 'search' && view.message) runSearch(view.search);
    else if (view.name === 'collections' && view.message) showCollection(view.genre, true);
    else if (view.name === 'wave' && account.connected) resumeWaveAfterNetworkChange();
  }
  // VPN clients may restore connectivity after the failed library read.
  // React only to that event, with no background polling or form resubmission.
  let lastReconnect = -Infinity;
  window.addEventListener('online', () => {
    if (document.hidden || dialog.open || $('dialog[open]') || view.loading || paging.pending ||
        discovery.active || !account.connected || document.body.dataset.login === 'required' ||
        libraryWaitSeconds() || performance.now() - lastReconnect < 15000) return;
    if (!(view.name === 'discover' && overview?.connectionError ||
          view.name === 'account' && account.connectionError && !account.busy)) return;
    lastReconnect = performance.now();
    resumeNetworkReads(false);
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      rpc.select(false);
      importRevision++;
      window.soundwavePlaylistImport?.close();
      if (network.takeRetry()) resumeNetworkReads(false);
    }
    applyTheme(holidayEnabled);
    palette.cancel();
    names.cancel();
  });

  playerFetch('/discord/presence').then(response => response.json()).then(data => {
    if (discordClientId.test(data.application_id)) {
      defaultDiscordId = data.application_id;
      input.hidden = input.disabled = $('#discord-id-label').hidden = $('#discord-portal').hidden = true;
      refreshDiscordActivity();
    }
  }).catch(() => {});

  $('#discord-settings').onclick = () => {
    for (const icon of dialog.querySelectorAll('img[data-src]')) {
      icon.src = icon.dataset.src;
      icon.removeAttribute('data-src');
    }
    renderProfile();
    input.value = discordSettings?.id || '';
    enabled.checked = discordSettings?.enabled ?? true;
    rpc.open();
    theme.checked = holidayEnabled;
    tray.checked = trayEnabled;
    level.value = initialVolume = volume.value;
    mix?.open();
    message.hidden = true;
    showPanel(document.body.dataset.login === 'required' ? 'network' : page);
    network.open();
    dirty();
    dialog.showModal();
    $('#discord-heading').focus({preventScroll: true});
    const active = $('.settings-menu [aria-current]');
    if (active) active.scrollIntoView({block: 'nearest'});
  };
  $('#discord-cancel').onclick = () => dialog.close();
  $('#library-network').onclick = () => {
    page = 'network';
    $('#discord-settings').click();
  };
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const previousId = discordSettings?.id || '';
    const id = defaultDiscordId ? previousId : input.value.trim();
    const discordChanged = id !== previousId || enabled.checked !== (discordSettings?.enabled ?? true) || rpc.changed();
    if (discordChanged && rpc.invalid()) {
      showPanel('integrations');
      rpc.validate();
      return;
    }
    const valid = defaultDiscordId || (id
      ? discordClientId.test(id) && BigInt(id) <= 18446744073709551615n
      : !enabled.checked);
    if (discordChanged && !valid) {
      showPanel('integrations');
      message.textContent = 'Укажите Application ID из Discord Developer Portal.';
      message.hidden = false;
      input.focus();
      return;
    }
    if (submit.disabled || submit.hidden) return;
    submit.disabled = true;
    let networkChanged;
    try {
      if (network.changed() && page !== 'network') showPanel('network');
      networkChanged = await network.save();
      if (networkChanged === null) return;
      if (names.changed()) {
        $('#name-options').inert = $('#icon-options').inert = true;
        await names.save();
      }
    } catch (error) {
      message.textContent = error.message || 'Не удалось сохранить оформление. Проверь подключение.';
      message.hidden = false;
      return;
    } finally {
      $('#name-options').inert = $('#icon-options').inert = false;
      submit.disabled = false;
    }
    if (!dialog.open) return;
    if (level.value !== initialVolume) {
      volume.value = level.value;
      volume.dispatchEvent(new Event('input'));
      volume.dispatchEvent(new Event('change'));
    }
    const themeChanged = theme.checked !== holidayEnabled;
    const trayChanged = trayEnabled !== tray.checked;
    if (trayChanged) {
      trayEnabled = tray.checked;
      applyTray();
    }
    if (discordChanged) discordSettings = { enabled: enabled.checked, id, view:rpc.read() };
    holidayEnabled = theme.checked;
    try {
      palette.save();
      mix?.save();
      if (trayChanged) localStorage.setItem(trayKey, trayEnabled ? 'on' : 'off');
      if (discordChanged) localStorage.setItem(discordSettingsKey, JSON.stringify(discordSettings));
      if (themeChanged) localStorage.setItem(holidayThemeKey, holidayEnabled ? 'on' : 'off');
    } catch {
      message.textContent = 'Настройки действуют до закрытия плеера.';
      message.hidden = false;
      refreshDiscordActivity();
      return;
    }
    if (discordChanged) refreshDiscordActivity();
    dialog.close();
    if (networkChanged) {
      window.soundwaveMix?.reset();
      resumeNetworkReads(true);
    }
  };
});
