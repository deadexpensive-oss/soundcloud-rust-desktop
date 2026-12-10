'use strict';

const discordSettingsKey = 'soundcloud-discord-settings';
const discordClientId = /^[1-9]\d{16,19}$/;
let discordSettings = null;
let defaultDiscordId = '';
let lastDiscordState = '';
let discordPending = Promise.resolve();
let discordSeekTimer;

try {
  const saved = JSON.parse(localStorage.getItem(discordSettingsKey) || 'null');
  if (saved) {
    discordSettings = { enabled: saved.enabled === true, id: discordClientId.test(saved.id) ? saved.id : '' };
  }
} catch {
  // Use defaults when local storage is unavailable.
}

function sendDiscordActivity(track) {
  const id = discordSettings?.enabled ? discordSettings.id || defaultDiscordId : '';
  if (!id) track = null;
  if (!track && !lastDiscordState) return;
  const body = JSON.stringify({ application_id: id || null, track });
  if (body === lastDiscordState) return;
  lastDiscordState = body;
  discordPending = discordPending.then(() => fetch('/discord/presence', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  })).catch(() => {});
}

function refreshDiscordActivity() {
  const track = playback.queue[playback.index];
  if (!track || track.private || !playback.ready || audio.paused || audio.ended || audio.readyState < 2) {
    sendDiscordActivity(null);
    return;
  }
  const start = Math.round(Date.now() / 1000 - audio.currentTime);
  const end = Number.isFinite(audio.duration) && audio.duration > 0
    ? start + Math.ceil(audio.duration) : null;
  sendDiscordActivity({ title: track.title, artist: track.artist, start, end });
}

function clearDiscordActivity() {
  clearTimeout(discordSeekTimer);
  discordSeekTimer = undefined;
  sendDiscordActivity(null);
}

document.addEventListener('DOMContentLoaded', () => {
  const dialog = $('#discord-dialog');
  const input = $('#discord-id');
  const enabled = $('#discord-enabled');
  const message = $('#discord-message');
  fetch('/discord/presence').then(response => response.json()).then(data => {
    if (discordClientId.test(data.application_id)) {
      defaultDiscordId = data.application_id;
      input.placeholder = defaultDiscordId;
      refreshDiscordActivity();
    }
  }).catch(() => {});

  $('#discord-settings').onclick = () => {
    input.value = discordSettings?.id || '';
    enabled.checked = discordSettings?.enabled ?? true;
    message.hidden = true;
    dialog.showModal();
  };
  $('#discord-cancel').onclick = () => dialog.close();
  dialog.querySelector('form').onsubmit = event => {
    event.preventDefault();
    const id = input.value.trim();
    const valid = id ? discordClientId.test(id) && BigInt(id) <= 18446744073709551615n : !enabled.checked || defaultDiscordId;
    if (!valid) {
      message.textContent = 'Укажите Application ID из Discord Developer Portal.';
      message.hidden = false;
      input.focus();
      return;
    }
    discordSettings = { enabled: enabled.checked, id };
    try {
      localStorage.setItem(discordSettingsKey, JSON.stringify(discordSettings));
    } catch {
      message.textContent = 'Настройка действует до закрытия плеера.';
      message.hidden = false;
      refreshDiscordActivity();
      return;
    }
    refreshDiscordActivity();
    dialog.close();
  };
});
