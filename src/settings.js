'use strict';

const holidayThemeKey = 'soundwave-holiday-theme';
const snowFrameInterval = 50;

function setupNetworkSettings(dialog, dirty) {
  const routes = [...dialog.querySelectorAll('[data-route]')];
  const mode = $('#network-mode');
  const port = $('#network-port');
  const direct = $('#network-target');
  const backup = $('#network-backup');
  const check = $('#network-check');
  const result = $('#network-result');
  const detail = $('#network-detail');
  const submit = $('#settings-save');
  const ports = { http: '10809', socks5: '10808' };
  let saved, gateway, relay, route, verified;
  let revision = 0;
  let checking = false;

  function report(text, state = '') {
    result.textContent = text;
    result.dataset.result = state;
    if (text) result.scrollIntoView({block: 'nearest'});
  }

  function selection() {
    if (route === 'normal' && relay) return {mode: backup.checked ? 'relaybackup' : 'relay'};
    if (route === 'normal') return {mode: gateway ? 'gateway' : 'system'};
    if (route === 'direct' && (relay || gateway)) return {mode: direct.value};
    if (route !== 'custom') return {mode: route};
    const value = Number(port.value);
    if (!/^[0-9]{1,5}$/.test(port.value) || value < 1 || value > 65535) return null;
    return {mode: mode.value, port: value};
  }

  function changed() {
    if (!saved) return false;
    const value = selection();
    return !value || value.mode !== saved.mode || value.port !== saved.port;
  }

  function update(scroll = false) {
    revision++;
    verified = null;
    report('');
    port.removeAttribute('aria-invalid');
    const custom = route === 'custom';
    const automatic = route === 'normal';
    const hasServer = Boolean(relay || gateway);
    const chooseDirect = route === 'direct' && hasServer;
    $('#network-fields').hidden = !custom;
    $('#network-direct').hidden = !chooseDirect;
    $('#network-backup-row').hidden = !automatic || !relay;
    port.disabled = !custom;
    const usingServer = hasServer && automatic;
    $('[data-route="direct"] small').textContent = hasServer && direct.value === 'system'
      ? 'Используются настройки подключения Windows'
      : 'Музыка и каталог загружаются напрямую';
    $('[data-route="normal"] small').textContent = hasServer
      ? 'Каталог через встроенный прокси, музыка напрямую'
      : 'Используются настройки подключения Windows';
    const hint = custom
      ? 'Укажи порт запущенного прокси на этом ПК. MTProto для Telegram не подходит.'
      : usingServer && relay ? 'Запросы к каталогу зашифрованы до SoundCloud. Сервер soundwave видит IP и объём трафика. Музыка идёт напрямую.'
        + (backup.checked ? ' При сбое плеер сможет на минуту перейти на подключение Windows.' : '')
      : usingServer ? 'При сохранении ' + gateway + ' будет получать запросы к каталогу и временный токен SoundCloud. Аудио идёт напрямую.'
      : route === 'zapret' ? 'Запусти Zapret отдельно. Плеер проверит подключение к SoundCloud. Настройки Windows и Telegram останутся без изменений.'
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
    if (path === '/check') options.signal = AbortSignal.timeout(8500);
    const response = await playerFetch('/api/network' + path, options);
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Проверь параметры подключения.');
    return value;
  }

  async function open() {
    const current = ++revision;
    saved = verified = null;
    ports.http = '10809';
    ports.socks5 = '10808';
    detail.hidden = port.disabled = check.disabled = true;
    for (const button of routes) button.disabled = true;
    report('');
    try {
      const {selected, gateway: base, relay: available} = await request('');
      if (current !== revision) return;
      saved = selected;
      gateway = base && new URL(base).hostname;
      relay = available;
      route = saved.port ? 'custom'
        : saved.mode === 'system' && (relay || gateway) ? 'direct'
        : ['system', 'gateway', 'relay', 'relaybackup'].includes(saved.mode) ? 'normal' : saved.mode;
      backup.checked = saved.mode === 'relaybackup';
      direct.value = saved.mode === 'system' ? 'system' : 'direct';
      mode.value = saved.port ? saved.mode : 'http';
      if (saved.port) ports[saved.mode] = String(saved.port);
      port.value = ports[mode.value];
      for (const button of routes) button.disabled = button.dataset.route === 'stream';
      check.disabled = checking;
      update();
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

  async function verify(next) {
    const current = revision;
    checking = check.disabled = true;
    const saving = submit.disabled;
    submit.disabled = true;
    report('Проверяем соединение с SoundCloud…');
    try {
      const data = await request('/check', next);
      if (current !== revision || !dialog.open) return false;
      report(data.message, data.result);
      if (data.result !== 'ok' && data.result !== 'limited') return false;
      verified = performance.now();
      return true;
    } catch (error) {
      if (current === revision) report(error.name === 'TimeoutError'
        ? 'Сервер не ответил вовремя. Повтори проверку.' : error.message, 'error');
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

  async function save() {
    if (!changed()) return false;
    const next = validate();
    const needsTest = next.port || ['relay','relaybackup','gateway','zapret'].includes(next.mode);
    if (needsTest && (!verified || performance.now() - verified > 30000)) {
      if (!await verify(next)) return null;
    }
    if (!dialog.open || checking) return null;
    saved = (await request('', next)).selected;
    routeArtwork = saved.mode !== 'system';
    preferredCoverHost = '';
    return true;
  }
  return { open, save, changed };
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

document.addEventListener('DOMContentLoaded', () => {
  const dialog = $('#discord-dialog');
  const input = $('#discord-id');
  const enabled = $('#discord-enabled');
  const message = $('#discord-message');
  const theme = $('#holiday-enabled');
  const snow = $('#holiday-snow');
  const submit = $('#settings-save');
  const level = $('#settings-volume');
  const volume = $('#volume');
  const network = setupNetworkSettings(dialog, dirty);
  const mix = window.soundwaveMix?.settings(dirty);
  const palette = window.soundwaveVape;
  palette.connect(dirty);
  const names = window.soundwaveNames;
  names.connect(dirty);
  const panels = [...dialog.querySelectorAll('[data-panel]')];
  let page = 'network';
  let initialVolume;

  function showPanel(name) {
    page = name;
    for (const button of panels) {
      if (button.dataset.panel === page) {
        button.setAttribute('aria-current', 'page');
        $('#discord-heading').textContent = button.textContent;
      } else button.removeAttribute('aria-current');
    }
    for (const panel of dialog.querySelectorAll('[data-settings]')) {
      panel.hidden = panel.dataset.settings !== page;
    }
    $('#network-check').hidden = name !== 'network';
    $('.settings-scroll').scrollTop = 0;
  }
  for (const button of panels) button.onclick = () => showPanel(button.dataset.panel);
  $('#settings-profile').onclick = () => {
    if (submit.disabled) return;
    if (!submit.hidden) {
      message.textContent = 'Сохрани изменения или закрой настройки, чтобы отменить их.';
      message.hidden = false;
      return;
    }
    dialog.close();
    if (window.soundwaveAccess?.ready) $('#soundwave-account').click();
    else showAccount();
  };
  $('#vape-manage').onclick = () => $('#settings-profile').click();
  function dirty() {
    message.hidden = true;
    $('#settings-level').textContent = level.value + '%';
    submit.hidden = !(network.changed() || mix?.changed() || palette.changed() || names.changed() || theme.checked !== holidayEnabled ||
      enabled.checked !== (discordSettings?.enabled ?? true) || level.value !== initialVolume ||
      (!defaultDiscordId && input.value.trim() !== (discordSettings?.id || '')));
  }
  for (const field of [input, enabled, theme, level]) field.addEventListener('input', dirty);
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
    if (snow.hidden) return;
    drawSnow();
    if (snowTimer === undefined && !reducedMotion.matches) {
      snowTimer = setInterval(drawSnow, snowFrameInterval);
    }
  }

  function applyTheme(active) {
    if (active && !flakes.length) flakes = addSnowflakes(snow);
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
  dialog.addEventListener('close', () => {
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
    theme.checked = holidayEnabled;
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
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const previousId = discordSettings?.id || '';
    const id = defaultDiscordId ? previousId : input.value.trim();
    const discordChanged = id !== previousId || enabled.checked !== (discordSettings?.enabled ?? true);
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
    if (discordChanged) discordSettings = { enabled: enabled.checked, id };
    holidayEnabled = theme.checked;
    try {
      palette.save();
      mix?.save();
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
    if (networkChanged && document.body.dataset.login !== 'required') {
      if (view.name === 'discover' && account.connected) showOverview();
      else if (view.name === 'account' && account.connected) showAccount();
      else if (view.name === 'search' && view.message) runSearch(view.search);
      else if (view.name === 'collections' && view.message) showCollection(view.genre, true);
    }
  };
});
