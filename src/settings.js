'use strict';

const holidayThemeKey = 'soundwave-holiday-theme';
const snowFrameInterval = 50;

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
    snow.hidden = document.hidden || $('#update-dialog').open || !document.body.classList.contains('holiday-theme');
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
  document.addEventListener('visibilitychange', updateSnowVisibility);
  $('#update-dialog').addEventListener('toggle', updateSnowVisibility);
  reducedMotion.addEventListener('change', updateSnowVisibility);
  window.addEventListener('resize', () => {
    fallDistance = window.innerHeight + 36;
    if (!snow.hidden) drawSnow();
  });
  theme.onchange = () => applyTheme(theme.checked);
  dialog.addEventListener('close', () => applyTheme(holidayEnabled));

  playerFetch('/discord/presence').then(response => response.json()).then(data => {
    if (discordClientId.test(data.application_id)) {
      defaultDiscordId = data.application_id;
      input.hidden = input.disabled = $('#discord-id-label').hidden = $('#discord-portal').hidden = true;
      refreshDiscordActivity();
    }
  }).catch(() => {});

  $('#discord-settings').onclick = () => {
    input.value = discordSettings?.id || '';
    enabled.checked = discordSettings?.enabled ?? true;
    theme.checked = holidayEnabled;
    message.hidden = true;
    dialog.showModal();
  };
  $('#discord-cancel').onclick = () => dialog.close();
  dialog.querySelector('form').onsubmit = event => {
    event.preventDefault();
    const previousId = discordSettings?.id || '';
    const id = defaultDiscordId ? previousId : input.value.trim();
    const discordChanged = id !== previousId || enabled.checked !== (discordSettings?.enabled ?? true);
    const valid = defaultDiscordId || (id
      ? discordClientId.test(id) && BigInt(id) <= 18446744073709551615n
      : !enabled.checked);
    if (discordChanged && !valid) {
      message.textContent = 'Укажите Application ID из Discord Developer Portal.';
      message.hidden = false;
      input.focus();
      return;
    }
    const themeChanged = theme.checked !== holidayEnabled;
    if (discordChanged) discordSettings = { enabled: enabled.checked, id };
    holidayEnabled = theme.checked;
    try {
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
  };
});
