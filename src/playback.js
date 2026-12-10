'use strict';

const audio = document.querySelector('#audio-output');
const playback = {
  queue: [], index: -1, controller: null, hls: null, ready: false, fromAccount: false,
};
let hlsLibrary;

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
  $('#now-playing').hidden = true;
  document.body.classList.remove('has-player');
  stopWave();
}

function playbackPosition() {
  const duration = Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration
    : (playback.queue[playback.index]?.duration || 0) / 1000;
  const seek = $('#seek');
  seek.max = String(duration);
  seek.value = String(Math.min(audio.currentTime, duration));
  seek.disabled = !playback.ready || !Number.isFinite(audio.duration) || audio.duration <= 0;
  $('#elapsed').textContent = durationText(audio.currentTime * 1000) || '0:00';
  $('#total-time').textContent = durationText(duration * 1000) || '0:00';
  seek.setAttribute('aria-valuetext', $('#elapsed').textContent + ' из ' + $('#total-time').textContent);
}

function updatePlayButton() {
  const button = $('#toggle-play');
  button.textContent = audio.paused ? '▶' : '⏸';
  button.setAttribute('aria-label', audio.paused ? 'Воспроизвести' : 'Пауза');
}

function updateQueueButtons() {
  $('#previous').disabled = playback.index <= 0;
  const hasNext = playback.index + 1 < playback.queue.length;
  $('#next').disabled = !hasNext && !canRefillWave(wave);
}

function showPlayingTrack(track) {
  $('#playing-title').textContent = track.title;
  $('#playing-artist').textContent = track.artist;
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

async function advancePlayback() {
  const session = wave;
  const { queue, controller } = playback;
  const current = playback.index;
  const next = current + 1;
  if (next >= queue.length && canRefillWave(session)) await extendWave(session);
  if (wave === session && playback.queue === queue && playback.controller === controller
    && playback.index === current && next < queue.length) await playAt(next);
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
    if (wave && error.status === 422) await advancePlayback();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const volume = $('#volume');
  try {
    const saved = localStorage.getItem('soundcloud-volume');
    if (saved !== null && Number.isFinite(Number(saved))) volume.value = saved;
  } catch {
    // Playback still works with the default volume.
  }
  audio.volume = Number(volume.value) / 100;
  volume.oninput = () => {
    audio.volume = Number(volume.value) / 100;
    try { localStorage.setItem('soundcloud-volume', volume.value); } catch {}
  };
  $('#seek').oninput = event => {
    if (playback.ready && Number.isFinite(audio.duration)) audio.currentTime = Number(event.target.value);
  };
  $('#previous').onclick = () => playAt(playback.index - 1);
  $('#next').onclick = advancePlayback;
  $('#toggle-play').onclick = () => {
    if (!playback.ready) playAt(playback.index);
    else if (audio.paused) tryPlay(playback.controller.signal);
    else audio.pause();
  };
  $('#playing-artwork').onerror = event => { event.target.hidden = true; };
  audio.addEventListener('play', () => {
    updatePlayButton();
    playbackStatus('');
    if (canRefillWave(wave) && playback.queue.length - playback.index <= 2) extendWave(wave);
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
    clearDiscordActivity();
    updatePlayButton();
    advancePlayback();
  });
});
