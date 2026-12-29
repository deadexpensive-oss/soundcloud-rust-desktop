'use strict';

const discordSettingsKey = 'soundcloud-discord-settings';
const discordClientId = /^[1-9]\d{16,19}$/;
let discordSettings = null;
let defaultDiscordId = '';
let lastDiscordState = '';
let discordPending = Promise.resolve();
let discordSeekTimer;

function discordImageUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 313 || !/^https:\/\//i.test(raw) ||
      /[\\@?#\s\x00-\x1f\x7f]/.test(raw)) return '';
  try {
    const url = new URL(raw);
    const labels = url.hostname.split('.');
    const suffix = labels.at(-1);
    if (url.username || url.password || url.port || url.href.length > 313 ||
        url.hostname.length > 253 || labels.length < 2 || suffix.length < 2 || !/[a-z]/.test(suffix) ||
        /^(local|localhost|internal|lan|home|arpa|test|invalid|onion|example)$/.test(suffix) ||
        labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        !/\.(?:png|jpe?g|webp|gif|avif)$/i.test(url.pathname)) return '';
    return url.href;
  } catch { return ''; }
}

function discordAppearance(raw) {
  const text = value => typeof value === 'string' ? value.trim().slice(0,100).toWellFormed() : '';
  const image = discordImageUrl(raw?.image);
  return {
    art: ['cover','profile','artist','none'].includes(raw?.art) || (raw?.art === 'custom' && image)
      ? raw.art : 'cover',
    image,
    layout: ['artist','custom'].includes(raw?.layout) ? raw.layout : 'track',
    details: text(raw?.details), state: text(raw?.state),
    progress: raw?.progress !== false,
    keepPaused: raw?.keepPaused !== false,
  };
}

function discordCard(track, view, paused, avatar) {
  if (!track || track.private || (paused && !view.keepPaused)) return null;
  const clean = value => String(value || '').replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,128).toWellFormed();
  const title = clean(track.title) || 'soundwave';
  const artist = clean(track.artist) || 'SoundCloud';
  const expand = (template, fallback) => clean(template.replace(/\{(трек|артист)\}/gi, (_, tag) =>
    tag.toLowerCase() === 'трек' ? title : artist)) || fallback;
  const custom = view.layout === 'custom';
  const cover = view.art === 'profile' ? avatar : view.art === 'artist' ? track.artistInfo?.avatar : track.artwork;
  const result = {
    title: custom ? expand(view.details, title) : view.layout === 'artist' ? artist : title,
    artist: custom ? expand(view.state, artist) : view.layout === 'artist' ? title : artist,
    paused,
  };
  if (view.art === 'custom') result.custom_image = view.image;
  else if (view.art !== 'none') {
    // Only send canonical, unsigned SoundCloud artwork. Never take a custom
    // external link from track metadata or include account query strings.
    const url = (coverUrl(cover) || coverUrl(track.artwork) || '').split(/[?#]/)[0];
    // Older track caches used the uploader's avatar as a missing cover.
    const avatarOnly = view.art === 'cover' && url &&
      (url === coverUrl(track.artistInfo?.avatar)?.split(/[?#]/)[0] ||
       /^\/(?:avatars-|default_avatar)/i.test(new URL(url).pathname));
    if (url && url.length <= 313 && !avatarOnly) result.artwork = url;
    else result.app_logo = true;
  }
  return result;
}

try {
  const saved = JSON.parse(localStorage.getItem(discordSettingsKey) || 'null');
  if (saved) {
    discordSettings = { enabled: saved.enabled === true, id: discordClientId.test(saved.id) ? saved.id : '',
      view: discordAppearance(saved.view) };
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
  const view = discordSettings?.view || discordAppearance();
  const card = discordCard(track, view, audio.paused, account.avatar);
  if (!card) return sendDiscordActivity(null);
  const start = audio.paused || !view.progress ? null : Math.round(Date.now() / 1000 - audio.currentTime);
  const end = start !== null && Number.isFinite(audio.duration) && audio.duration > 0
    ? start + Math.max(1, Math.floor(audio.duration)) : null;
  sendDiscordActivity({ ...card, start, end });
}

function clearDiscordActivity() {
  clearTimeout(discordSeekTimer);
  discordSeekTimer = undefined;
  sendDiscordActivity(null);
}

// Rendering the draft must never publish it. Subscribe to native position
// events only while this tab is visible; no separate timer or RPC polling.
function setupDiscordEditor(enabled, dirty) {
  const editor = $('#rpc-editor'), art = $('#rpc-art'), url = $('#rpc-url');
  const layout = $('#rpc-layout'), details = $('#rpc-details'), state = $('#rpc-state');
  const progress = $('#rpc-time'), keepPaused = $('#rpc-paused');
  const image = $('#rpc-image'), status = $('#rpc-url-status'), check = $('#rpc-check');
  const pause = $('#rpc-preview-pause'), clock = $('#rpc-clock');
  const previewHosts = new Set(['i.imgur.com','i.postimg.cc','i.ibb.co','i.pinimg.com',
    'cdn.discordapp.com','raw.githubusercontent.com']);
  let active = false, paused = false, lastImage = '', approvedImage = '', current;

  const saved = () => discordSettings?.view || discordAppearance();
  const read = () => discordAppearance({
    art:art.value, image:url.value.trim(), layout:layout.value, details:details.value, state:state.value,
    progress:progress.checked, keepPaused:keepPaused.checked,
  });
  const invalid = () => enabled.checked && art.value === 'custom' && !discordImageUrl(url.value.trim());
  const changed = () => invalid() || JSON.stringify(read()) !== JSON.stringify(saved());
  function hint(text, error = false) {
    status.hidden = !text;
    status.textContent = text;
    status.classList.toggle('rpc-error', error);
    url.setAttribute('aria-invalid', String(error));
  }
  function validate() {
    if (!invalid()) return true;
    hint('Нужна публичная HTTPS-ссылка на файл картинки без параметров.', true);
    url.focus();
    return false;
  }
  function photo(src, external) {
    if (src === lastImage) return;
    lastImage = src;
    image.onload = image.onerror = null;
    image.hidden = true;
    image.removeAttribute('src');
    image.removeAttribute('crossorigin');
    if (!src) return;
    if (!external && src === '/soundwave-icon.svg') {
      image.src = src;
      image.hidden = false;
      return;
    }
    const failed = () => {
      if (lastImage !== src) return;
      if (!external) return photo('/soundwave-icon.svg', false);
      image.hidden = true;
      if (external) hint('Изображение не открылось. Проверь, доступна ли ссылка без входа на сайт.');
    };
    if (external) {
      image.crossOrigin = 'anonymous';
      image.onload = () => { if (lastImage === src) image.hidden = false; };
      image.onerror = failed;
      image.src = src;
    } else {
      image.hidden = false;
      setCoverImage(image, src, failed);
    }
  }
  function draw() {
    editor.hidden = !enabled.checked;
    if (!active || editor.hidden) return photo('', false);
    const custom = art.value === 'custom';
    $('#rpc-custom-art').hidden = !custom;
    $('#rpc-templates').hidden = layout.value !== 'custom';
    const view = read();
    const candidate = playback.queue[playback.index];
    current = candidate && !candidate.private ? candidate : null;
    const track = current || {title:'Моя волна', artist:'soundwave'};
    const card = discordCard(track, view, paused, account.avatar);
    const allowed = !!view.image && previewHosts.has(new URL(view.image).hostname);
    check.disabled = !allowed;
    if (custom && view.image && !allowed) {
      hint('Эту ссылку откроет только Discord. Для предпросмотра подойдут, например, i.imgur.com или i.postimg.cc.');
    }
    pause.setAttribute('aria-pressed', String(paused));
    $('#rpc-content').hidden = !card;
    $('#rpc-placeholder').hidden = !!card;
    if (!card) return photo('', false);
    $('#rpc-picture').hidden = art.value === 'none';
    const src = custom ? (allowed && view.image === approvedImage ? view.image : '')
      : card.app_logo ? '/soundwave-icon.svg' : card.artwork || '';
    photo(src, custom);
    $('#rpc-first').textContent = (paused ? '⏸ ' : '') + card.title;
    $('#rpc-second').textContent = (paused ? 'На паузе · ' : '') + card.artist;
    clock.hidden = !view.progress || paused;
    updateTime();
  }
  function updateTime() {
    if (!active || editor.hidden || clock.hidden || document.hidden) return;
    const candidate = playback.queue[playback.index];
    if ((candidate && !candidate.private ? candidate : null) !== current) return draw();
    const duration = current ? audio.duration || current.duration / 1000 : 76;
    const position = current ? audio.currentTime : 25;
    const bar = $('#rpc-progress');
    bar.max = Math.max(1, duration || 0);
    bar.value = Math.min(bar.max, position);
    $('#rpc-position').textContent = durationText(position * 1000) || '0:00';
    $('#rpc-duration').textContent = durationText(duration * 1000) || '0:00';
  }
  function fill(view) {
    art.value = view.art;
    url.value = view.image;
    layout.value = view.layout;
    details.value = view.details;
    state.value = view.state;
    progress.checked = view.progress;
    keepPaused.checked = view.keepPaused;
    paused = false;
    approvedImage = '';
    hint('');
    draw();
  }
  function select(show) {
    if (show === active) return;
    active = show;
    if (active) {
      audio.addEventListener('timeupdate', updateTime);
      audio.addEventListener('loadedmetadata', draw);
    } else {
      audio.removeEventListener('timeupdate', updateTime);
      audio.removeEventListener('loadedmetadata', draw);
      current = null;
      approvedImage = '';
    }
    draw();
  }
  for (const field of [enabled, art, url, layout, details, state, progress, keepPaused]) {
    field.addEventListener('input', () => {
      if (field === url || field === art) { approvedImage = ''; hint(''); }
      draw();
      dirty();
    });
  }
  pause.onclick = () => { paused = !paused; draw(); };
  check.onclick = () => {
    if (!validate()) return;
    approvedImage = read().image;
    lastImage = '';
    hint('');
    draw();
  };
  $('#rpc-reset').onclick = () => { fill(discordAppearance()); dirty(); };
  return { open: () => fill(saved()), read, changed, invalid, validate, select };
}
