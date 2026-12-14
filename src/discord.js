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
  const id = discordSettings?.enabled === false ? '' : defaultDiscordId || discordSettings?.id || '';
  if (!id) track = null;
  if (!track && !lastDiscordState) return;
  const body = JSON.stringify({ application_id: id || null, track });
  if (body === lastDiscordState) return;
  lastDiscordState = body;
  discordPending = discordPending.then(() => playerFetch('/discord/presence', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  })).catch(() => {});
}

function refreshDiscordActivity() {
  const track = playback.queue[playback.index];
  if (!track || track.private || !playback.ready || audio.ended || audio.readyState < 1) {
    sendDiscordActivity(null);
    return;
  }
  const paused = audio.paused;
  const start = paused ? null : Math.round(Date.now() / 1000 - audio.currentTime);
  const end = start !== null && Number.isFinite(audio.duration) && audio.duration > 0
    ? start + Math.ceil(audio.duration) : null;
  sendDiscordActivity({ title: track.title, artist: track.artist, artwork: track.artwork, paused, start, end });
}

function clearDiscordActivity() {
  clearTimeout(discordSeekTimer);
  discordSeekTimer = undefined;
  sendDiscordActivity(null);
}
