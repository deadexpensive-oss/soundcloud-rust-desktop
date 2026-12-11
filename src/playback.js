'use strict';

const audio = document.querySelector('#audio-output');
const systemMedia = navigator.mediaSession;
const playback = {
  queue: [], index: -1, controller: null, hls: null, ready: false, fromAccount: false,
  shuffle: false, repeat: 'off', shuffledQueue: null, shuffledOrder: [],
};
const repeatModes = ['off', 'all', 'one'];
const repeatLabels = {
  off: 'Повтор выключен',
  all: 'Повтор всей очереди',
  one: 'Повтор одного трека',
};
const playbackModesKey = 'soundcloud-playback-modes';
let hlsLibrary;

function shuffleItems(items) {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
  }
  return shuffled;
}

function playbackOrder() {
  const { queue } = playback;
  if (!playback.shuffle) return queue;
  if (playback.shuffledQueue !== queue) {
    const current = queue[playback.index];
    playback.shuffledQueue = queue;
    playback.shuffledOrder = current ? [current] : [];
  }
  const queueTracks = new Set(queue);
  const order = playback.shuffledOrder.filter(track => queueTracks.has(track));
  const ordered = new Set(order);
  const added = queue.filter(track => !ordered.has(track));
  if (added.length || order.length !== playback.shuffledOrder.length) {
    playback.shuffledOrder = [...order, ...shuffleItems(added)];
  }
  return playback.shuffledOrder;
}

function renderPlaybackModes() {
  const shuffle = $('#shuffle');
  shuffle.setAttribute('aria-pressed', String(playback.shuffle));
  shuffle.title = playback.shuffle ? 'Перемешивание включено' : 'Перемешать очередь';
  const repeat = $('#repeat');
  repeat.setAttribute('aria-pressed', String(playback.repeat !== 'off'));
  repeat.setAttribute('aria-label', repeatLabels[playback.repeat]);
  repeat.title = repeatLabels[playback.repeat];
  $('#repeat-one').hidden = playback.repeat !== 'one';
  updateQueueButtons();
}

function savePlaybackModes() {
  try {
    localStorage.setItem(playbackModesKey, JSON.stringify({
      shuffle: playback.shuffle, repeat: playback.repeat,
    }));
  } catch {
    // Keep the selected modes for this session.
  }
}

function hlsDecoder() {
  if (!hlsLibrary) {
    hlsLibrary = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/hls.light.min.js';
      script.onload = () => resolve(window.Hls);
      script.onerror = () => {
        script.remove();
        reject(new Error('Не удалось запустить аудиоплеер.'));
      };
      document.head.append(script);
    }).catch(error => {
      hlsLibrary = null;
      throw error;
    });
  }
  return hlsLibrary;
}

function playbackStatus(message) {
  const status = $('#playback-status');
  status.textContent = message;
  status.hidden = !message;
}

function releaseAudio() {
  clearDiscordActivity();
  playback.controller?.abort();
  playback.hls?.destroy();
  playback.controller = null;
  playback.hls = null;
  playback.ready = false;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
}

function stopPlayback() {
  releaseAudio();
  playback.queue = [];
  playback.index = -1;
  playback.fromAccount = false;
  playback.shuffledQueue = null;
  playback.shuffledOrder = [];
  if (systemMedia) {
    systemMedia.metadata = null;
    systemMedia.playbackState = 'none';
  }
  $('#now-playing').hidden = true;
  document.body.classList.remove('has-player');
  stopWave();
  updateQueueButtons();
}

function showSliderLevel(input, value, maximum) {
  const level = maximum > 0 ? Math.min(1, Math.max(0, value / maximum)) : 0;
  input.parentElement.style.setProperty('--slider-level', String(level));
}

function playbackPosition() {
  const duration = Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration
    : (playback.queue[playback.index]?.duration || 0) / 1000;
  const seek = $('#seek');
  seek.max = String(duration);
  seek.value = String(Math.min(audio.currentTime, duration));
  seek.disabled = !playback.ready || !Number.isFinite(audio.duration) || audio.duration <= 0;
  showSliderLevel(seek, audio.currentTime, duration);
  $('#elapsed').textContent = durationText(audio.currentTime * 1000) || '0:00';
  $('#total-time').textContent = durationText(duration * 1000) || '0:00';
  seek.setAttribute('aria-valuetext', $('#elapsed').textContent + ' из ' + $('#total-time').textContent);
}

function updatePlayButton() {
  const button = $('#toggle-play');
  button.textContent = audio.paused ? '\uE768' : '\uE769';
  button.setAttribute('aria-label', audio.paused ? 'Воспроизвести' : 'Пауза');
  if (systemMedia) {
    systemMedia.playbackState = playback.index < 0 ? 'none' : audio.paused ? 'paused' : 'playing';
  }
}

function updateQueueButtons() {
  const order = playbackOrder();
  const position = order.indexOf(playback.queue[playback.index]);
  const wrap = playback.repeat === 'all' && order.length > 0;
  $('#previous').disabled = position <= 0 && !wrap;
  $('#next').disabled = !order[position + 1] && !wrap && !canRefillWave(wave);
  if (systemMedia) {
    systemMedia.setActionHandler('previoustrack', $('#previous').disabled ? null : previousTrack);
    systemMedia.setActionHandler('nexttrack', $('#next').disabled ? null : nextTrack);
  }
}

function showPlayingTrack(track) {
  $('#playing-title').textContent = track.title;
  $('#playing-artist').textContent = track.artist;
  if (systemMedia) {
    systemMedia.metadata = new MediaMetadata(track.private
      ? { title: 'soundwave' } : { title: track.title, artist: track.artist });
  }
  const artwork = $('#playing-artwork');
  artwork.hidden = !track.artwork;
  if (track.artwork) artwork.src = track.artwork;
  else artwork.removeAttribute('src');
  const source = new URL(track.private ? track.artistUrl || 'https://soundcloud.com/' : track.url);
  source.search = '';
  source.hash = '';
  $('#track-source').href = source.hostname === 'soundcloud.com' ? source.href : 'https://soundcloud.com/';
  updateQueueButtons();
  $('#now-playing').hidden = false;
  document.body.classList.add('has-player');
  updatePlayButton();
  playbackPosition();
  if (view.name === 'wave') render(true);
  else updatePlaybackHighlight();
}

function previousTrack() { return advancePlayback(-1); }
function nextTrack() { return advancePlayback(); }

function enqueueTrack(track) {
  const shuffled = playback.shuffle ? playbackOrder() : null;
  const queued = { ...track };
  if (shuffled) {
    const position = shuffled.indexOf(playback.queue[playback.index]);
    shuffled.splice(position + 1, 0, queued);
  }
  playback.queue.splice(playback.index + 1, 0, queued);
  playback.fromAccount ||= track.private;
  if (playback.index < 0) {
    playback.index = 0;
    playbackStatus('');
    $('#toggle-play').disabled = false;
    showPlayingTrack(queued);
  } else {
    updateQueueButtons();
    if (view.name === 'wave') render(true);
  }
}

async function advancePlayback(direction = 1, allowWrap = true) {
  const session = wave;
  const { queue, controller } = playback;
  const current = playback.index;
  const track = queue[current];
  let order = playbackOrder();
  if (direction === 1 && !order[order.indexOf(track) + 1]
    && (playback.repeat !== 'all' || !order.length) && canRefillWave(session)) {
    await extendWave(session);
    if (wave !== session || playback.queue !== queue || playback.controller !== controller
      || playback.index !== current) return;
    order = playbackOrder();
  }
  const adjacent = order[order.indexOf(track) + direction];
  const next = adjacent || (allowWrap && playback.repeat === 'all'
    ? order[direction > 0 ? 0 : order.length - 1] : null);
  if (!next) return;
  if (next === track) await restartCurrentTrack();
  else await playAt(queue.indexOf(next));
}

async function restartCurrentTrack() {
  if (playback.ready && playback.controller && audio.readyState > 0) {
    audio.currentTime = 0;
    await tryPlay(playback.controller.signal);
  } else {
    await playAt(playback.index);
  }
}

async function tryPlay(signal) {
  try {
    await audio.play();
  } catch (error) {
    if (signal.aborted || error.name === 'AbortError') return;
    if (error.name === 'NotAllowedError') playbackStatus('Нажмите «Воспроизвести», чтобы включить звук.');
    else playbackStatus('Не удалось начать воспроизведение. Нажмите «Воспроизвести» ещё раз.');
  }
}

function playbackFailed(signal, message, canRetry = true) {
  if (signal.aborted) return;
  releaseAudio();
  $('#toggle-play').disabled = !canRetry;
  playbackStatus(canRetry ? message + ' Для повтора нажмите «Воспроизвести».' : message);
  playbackPosition();
}

async function playAt(index) {
  const track = playback.queue[index];
  if (!track || !isFullTrack(track)) return;
  releaseAudio();
  playback.index = index;
  const controller = new AbortController();
  playback.controller = controller;
  const { signal } = controller;
  $('#toggle-play').disabled = true;
  playbackStatus('Загружаем поток SoundCloud…');
  showPlayingTrack(track);
  try {
    const query = new URLSearchParams({ url: track.url });
    if (track.urn) query.set('urn', track.urn);
    const stream = await api('/api/stream?' + query, { signal });
    signal.throwIfAborted();
    if (Array.isArray(stream.tracks)) {
      const tracks = uniqueTracks(stream.tracks.map(normalizeTrack)).filter(isFullTrack);
      if (!tracks.length) {
        playbackFailed(signal, 'В плейлисте нет доступных полных треков.', false);
        return;
      }
      if (playback.shuffle) {
        const order = playbackOrder();
        order.splice(order.indexOf(track), 1, tracks[0], ...shuffleItems(tracks.slice(1)));
      }
      playback.queue.splice(index, 1, ...tracks);
      await playAt(index);
      return;
    }

    if (!audio.canPlayType('application/vnd.apple.mpegurl')) {
      const Hls = await hlsDecoder();
      signal.throwIfAborted();
      if (!Hls?.isSupported()) throw new Error('В этой версии WebView2 недоступно воспроизведение AAC.');
      const hls = new Hls({ enableWorker: false, maxBufferLength: 18, maxMaxBufferLength: 36, backBufferLength: 18 });
      playback.hls = hls;
      hls.on(Hls.Events.ERROR, (_, event) => {
        if (event.fatal) playbackFailed(signal, 'Поток SoundCloud прервался.');
      });
      hls.loadSource(stream.url);
      hls.attachMedia(audio);
    } else {
      audio.src = stream.url;
    }

    playback.ready = true;
    $('#toggle-play').disabled = false;
    updatePlayButton();
    playbackStatus('');
    await tryPlay(signal);
  } catch (error) {
    if (signal.aborted) return;
    playbackFailed(signal, error.message || 'Не удалось получить аудиопоток.', error.status !== 422);
    if (wave && error.status === 422) await advancePlayback(1, false);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const volume = $('#volume');
  try {
    const saved = localStorage.getItem('soundcloud-volume');
    if (saved !== null && Number.isFinite(Number(saved))) volume.value = saved;
    const modes = JSON.parse(localStorage.getItem(playbackModesKey) || 'null');
    playback.shuffle = modes?.shuffle === true;
    if (repeatModes.includes(modes?.repeat)) playback.repeat = modes.repeat;
  } catch {
    // Playback still works with the default volume.
  }
  audio.volume = Number(volume.value) / 100;
  showSliderLevel(volume, audio.volume, 1);
  volume.oninput = () => {
    audio.volume = Number(volume.value) / 100;
    showSliderLevel(volume, audio.volume, 1);
    try { localStorage.setItem('soundcloud-volume', volume.value); } catch {}
  };
  $('#seek').oninput = event => {
    if (playback.ready && Number.isFinite(audio.duration)) {
      audio.currentTime = Number(event.target.value);
      playbackPosition();
    }
  };
  $('#shuffle').onclick = () => {
    playback.shuffle = !playback.shuffle;
    playback.shuffledQueue = null;
    playback.shuffledOrder = [];
    savePlaybackModes();
    renderPlaybackModes();
    if (view.name === 'wave') render(true);
  };
  $('#repeat').onclick = () => {
    playback.repeat = repeatModes[(repeatModes.indexOf(playback.repeat) + 1) % repeatModes.length];
    savePlaybackModes();
    renderPlaybackModes();
  };
  renderPlaybackModes();
  $('#previous').onclick = previousTrack;
  $('#next').onclick = nextTrack;
  $('#toggle-play').onclick = () => {
    if (!playback.ready) playAt(playback.index);
    else if (audio.paused) tryPlay(playback.controller.signal);
    else audio.pause();
  };
  if (systemMedia) {
    systemMedia.setActionHandler('play', () => {
      if (audio.paused && playback.index >= 0) $('#toggle-play').click();
    });
    systemMedia.setActionHandler('pause', () => audio.pause());
  }
  $('#playing-artwork').onerror = event => { event.target.hidden = true; };
  audio.addEventListener('play', () => {
    updatePlayButton();
    playbackStatus('');
    if (playback.repeat === 'off' && canRefillWave(wave)) {
      const order = playbackOrder();
      if (order.length - order.indexOf(playback.queue[playback.index]) <= 2) extendWave(wave);
    }
  });
  audio.addEventListener('playing', () => {
    if (!discordSeekTimer) refreshDiscordActivity();
  });
  audio.addEventListener('seeked', () => {
    clearTimeout(discordSeekTimer);
    discordSeekTimer = setTimeout(() => {
      discordSeekTimer = undefined;
      refreshDiscordActivity();
    }, 300);
  });
  audio.addEventListener('pause', () => {
    updatePlayButton();
    clearTimeout(discordSeekTimer);
    discordSeekTimer = undefined;
    refreshDiscordActivity();
  });
  audio.addEventListener('timeupdate', playbackPosition);
  audio.addEventListener('durationchange', playbackPosition);
  audio.addEventListener('error', () => {
    if (playback.ready && audio.error) playbackFailed(playback.controller.signal, 'Не удалось воспроизвести поток SoundCloud.');
  });
  audio.addEventListener('ended', () => {
    updatePlayButton();
    if (playback.repeat === 'one') {
      restartCurrentTrack();
      return;
    }
    clearDiscordActivity();
    advancePlayback();
  });
});
