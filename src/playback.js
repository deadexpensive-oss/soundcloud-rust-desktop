'use strict';

const audio = window.soundwaveAudio;
const playback = {
  queue: [], index: -1, controller: null, ready: false, fromAccount: false, fromRecommendations: false,
  shuffle: false, repeat: 'off', shuffledQueue: null, shuffledOrder: [], playlist: null,
  attempt: null, wantsPlay: false, retryPosition: 0,
};
const repeatModes = ['off', 'all', 'one'];
const repeatLabels = {
  off: 'Повтор выключен',
  all: 'Повтор всей очереди',
  one: 'Повтор одного трека',
};
const playbackModesKey = 'soundcloud-playback-modes';
let displayedTrack;
let recordReveal;
let coverSlide;
const streamStallTime = 12000;
const streamStartTime = 16000;
const streamRequestTime = 24000;
const streamIdleTime = 3 * 60 * 1000;
const streamRetryLimit = 2;
const skippedTrackLimit = 4;
const startupPositionLimit = 0.25;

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
  // All in-place replacements and manual insertions update both arrays.
  if (playback.shuffledOrder.length === queue.length) return playback.shuffledOrder;
  const queueTracks = new Set(queue);
  const order = playback.shuffledOrder.filter(track => queueTracks.has(track));
  const ordered = new Set(order);
  const added = queue.filter(track => !ordered.has(track));
  if (added.length || order.length !== playback.shuffledOrder.length) {
    playback.shuffledOrder = [...order, ...shuffleItems(added)];
  }
  return playback.shuffledOrder;
}

// The playback cursor outlives the screen. Only track metadata is fetched:
// in order we read ahead near the end, in shuffle we need the whole set.
const queuedNext = new WeakSet();
function setPlaybackQueue(queue, source = null) {
  playback.playlist?.controller.abort();
  playback.queue = queue;
  playback.shuffledQueue = null;
  playback.shuffledOrder = [];
  playback.playlist = source?.next ? {
    ...source, queue, controller: new AbortController(), pending: null, retryAfter: 0,
    seen: new Set([source.next.key + ':' + source.next.value]),
  } : null;
}

function appendPlaylistPage(queue, tracks) {
  const start = queue.length;
  const order = playback.shuffle ? playbackOrder() : null;
  appendTracks(queue, tracks);
  if (!order || queue.length === start) return;
  // Insert into the entire unplayed tail, not after the first page. Leave
  // playback history and explicit "play next" entries in their original order.
  let first = order.indexOf(queue[playback.index]) + 1;
  while (first < order.length && queuedNext.has(order[first])) first++;
  for (let i = start; i < queue.length; ++i) {
    const at = first + Math.floor(Math.random() * (order.length - first + 1));
    order.push(queue[i]);
    [order[i], order[at]] = [order[at], order[i]];
  }
}

function loadPlaylistQueue() {
  const source = playback.playlist;
  if (!source?.next || source.pending || Date.now() < source.retryAfter) return source?.pending;
  const { signal } = source.controller;
  const { queue, urn, publicSet } = source;
  source.pending = (async () => {
    try {
      do {
        const cursor = source.next;
        const query = new URLSearchParams({ urn, [cursor.key]: cursor.value, queue: '1' });
        const path = publicSet ? '/api/explore?kind=set&' : '/api/library?section=playlist&';
        const data = await api(path + query, { signal });
        if (signal.aborted || playback.queue !== queue) return;
        source.retryAfter = 0;
        source.error = '';
        // If an upstream ignores the offset it can keep returning the same
        // page under new cursors. Compare before filtering unavailable tracks.
        const page = data.tracks.map(track => track?.urn || track?.url || '').join('\n');
        if (page && page === source.lastPage) {
          source.next = null;
          break;
        }
        source.lastPage = page;
        const added = data.tracks.map(normalizeTrack).filter(track =>
          track && isFullTrack(track) && !(publicSet && track.private));
        appendPlaylistPage(queue, added);
        source.next = nextCursor(data.next, source.seen);
      } while (source.next && (playback.shuffle || queue.length - playback.index <= 3));
    } catch (error) {
      if (!signal.aborted) {
        source.retryAfter = Date.now() + (error.status === 429 ? 60000 : 10000);
        source.error = error.message;
      }
    } finally {
      source.pending = null;
      if (!signal.aborted && playback.queue === queue) {
        if (!source.next) playback.playlist = null;
        updateQueueButtons();
      }
    }
  })();
  return source.pending;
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

function playbackStatus(message) {
  clearTimeout(playback.statusTimer);
  playback.statusTimer = null;
  const status = $('#playback-status');
  status.textContent = message;
  status.hidden = !message;
}

// Most starts and short HLS refills complete before a message would help.
// The watchdog, real errors and explicit retries remain independent of this.
function delayedPlaybackStatus(message, signal) {
  if (playback.statusTimer != null) return;
  playback.statusTimer = setTimeout(() => {
    playback.statusTimer = null;
    if (!signal.aborted && playback.wantsPlay && playback.attempt?.signal === signal) playbackStatus(message);
  }, 850);
}

function releaseAudio() {
  window.soundwaveMix?.reset();
  clearTimeout(playback.statusTimer);
  playback.statusTimer = null;
  clearTimeout(playback.attempt?.watchdog);
  playback.attempt = null;
  playback.retryPosition = 0;
  playback.wantsPlay = false;
  clearDiscordActivity();
  playback.controller?.abort();
  playback.controller = null;
  playback.ready = false;
  audio.reset();
  playerMotion.sync();
}

function clearCurrentTrack() {
  releaseAudio();
  playback.index = -1;
  window.SoundwaveRooms?.changed();
  $('#now-playing').hidden = true;
  displayedTrack = null;
  document.body.classList.remove('has-player');
}

function stopPlayback() {
  clearCurrentTrack();
  setPlaybackQueue([]);
  playback.fromAccount = false;
  playback.fromRecommendations = false;
  stopWave();
  updateQueueButtons();
  updatePlaybackHighlight();
}

// Mutate the shared wave queue in place. The visible page may already be a
// search or an artist profile, so use the queue's origin, not the current view.
async function removeRecommendation(key) {
  const session = wave;
  if (!session && !playback.fromRecommendations) return;
  const { queue, index, wantsPlay } = playback;
  const current = queue[index];
  const order = playbackOrder();
  const matches = track => recommendationKey(track) === key;
  const removingCurrent = current && matches(current);
  const next = removingCurrent && order.slice(order.indexOf(current) + 1).find(track => !matches(track));
  const size = queue.length;
  for (let i = size - 1; i >= 0; i--) {
    if (!matches(queue[i])) continue;
    queue.splice(i, 1);
    if (session && i < session.seedIndex) session.seedIndex--;
  }
  if (size === queue.length) return;
  if (!removingCurrent) {
    playback.index = queue.indexOf(current);
    updateQueueButtons();
    if (view.name === 'wave') render(true);
    return;
  }

  const successor = next || (playback.repeat === 'all' && playbackOrder()[0]);
  if (successor) return playAt(queue.indexOf(successor), { autoplay: wantsPlay });
  if (!session) return stopPlayback();

  // Stop immediately, even when the last song is waiting for a network refill.
  clearCurrentTrack();
  updateQueueButtons();
  updatePlaybackHighlight();
  if (view.name === 'wave') render(true);
  const previous = new Set(queue);
  if (canRefillWave(session)) await extendWave(session);
  if (wave !== session || playback.index >= 0) return;
  const fresh = playbackOrder().find(track => !previous.has(track));
  if (fresh) return playAt(queue.indexOf(fresh), { autoplay: wantsPlay });
  session.message ||= 'Больше нет рекомендаций. Попробуйте обновить волну.';
  if (view.name === 'wave') render(true);
}

function showSliderLevel(input, value, maximum) {
  const level = maximum > 0 ? Math.min(1, Math.max(0, value / maximum)) : 0;
  input.parentElement.style.setProperty('--slider-level', String(level));
}

// Positions are sampled here. The native compositor interpolates the seek
// indicator between updates without dispatching JS on each animation tick.
const playerMotion = (() => {
  let ready = false, playing = false;
  function sync() {
    const next = !!(playback.ready && !audio.paused && !audio.ended);
    if (!ready || next === playing) return;
    playing = next;
    document.body.classList.toggle('meters-active', playing);
  }
  function position(input, value, maximum) {
    showSliderLevel(input, value, maximum);
  }
  return {init(){ready=true;sync();}, sync, position};
})();

function setupVolume() {
  const slider = $('#volume');
  const mute = $('#mute');
  const readout = $('#volume-value');
  const volumeKey = 'soundcloud-volume';
  const restoreKey = 'soundwave-volume-before-mute';
  let lastAudible = slider.valueAsNumber;
  try {
    const saved = Number(localStorage.getItem(volumeKey) ?? NaN);
    if (Number.isInteger(saved) && saved >= 0 && saved <= 100) slider.valueAsNumber = saved;
    const restore = slider.valueAsNumber || Number(localStorage.getItem(restoreKey));
    if (Number.isInteger(restore) && restore > 0 && restore <= 100) lastAudible = restore;
  } catch {
    // Keep the controls usable when storage is disabled.
  }

  function applyVolume() {
    const percent = slider.valueAsNumber;
    const muted = percent === 0;
    audio.volume = percent / 100;
    showSliderLevel(slider, percent, 100);
    if (readout.textContent !== percent + '%') readout.textContent = percent + '%';
    if (slider.getAttribute('aria-valuetext') !== readout.textContent) slider.setAttribute('aria-valuetext', readout.textContent);
    if (mute.getAttribute('aria-pressed') !== String(muted)) mute.setAttribute('aria-pressed', String(muted));
    const title = muted ? 'Включить звук (' + lastAudible + '%)' : 'Отключить звук';
    if (mute.title !== title) mute.title = title;
    if (mute.classList.contains('low') !== (percent <= 50)) mute.classList.toggle('low', percent <= 50);
  }

  function saveVolume() {
    if (slider.valueAsNumber > 0) lastAudible = slider.valueAsNumber;
    try {
      localStorage.setItem(volumeKey, slider.value);
      if (!slider.valueAsNumber) localStorage.setItem(restoreKey, String(lastAudible));
    } catch {}
  }

  function setVolume(percent) {
    if (percent === slider.valueAsNumber) return;
    slider.valueAsNumber = percent;
    applyVolume();
    saveVolume();
  }

  applyVolume();
  slider.oninput = applyVolume;
  slider.onchange = saveVolume;
  mute.onclick = () => setVolume(slider.valueAsNumber ? 0 : lastAudible);

  let wheelDelta = 0;
  let wheelTime = 0;
  $('.volume').addEventListener('wheel', event => {
    if (event.ctrlKey || event.metaKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    // Accumulate small touchpad movements, but cap a large wheel tick at one step.
    if (event.timeStamp - wheelTime > 200 || wheelDelta * event.deltaY < 0) wheelDelta = 0;
    wheelTime = event.timeStamp;
    wheelDelta += event.deltaY;
    if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(wheelDelta) < 40) return;
    const step = Math.sign(wheelDelta);
    wheelDelta = 0;
    setVolume(Math.min(100, Math.max(0, slider.valueAsNumber - step)));
  }, { passive: false });
}

function playbackPosition() {
  if (document.hidden) return;
  const duration = Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration
    : (playback.queue[playback.index]?.duration || 0) / 1000;
  const position = audio.readyState > 0 ? audio.currentTime : playback.attempt?.resume || playback.retryPosition;
  const seek = $('#seek');
  if (seek.max !== String(duration)) seek.max = String(duration);
  seek.value = String(Math.min(position, duration));
  const disabled = !playback.ready || !Number.isFinite(audio.duration) || audio.duration <= 0;
  if (seek.disabled !== disabled) seek.disabled = disabled;
  playerMotion.position(seek, position, duration);
  window.soundwaveVape?.progress?.(position,duration,audio.seeking || audio.paused || !playback.ready);
  const elapsed = $('#elapsed'), total = $('#total-time');
  const text = durationText(position * 1000) || '0:00';
  const length = durationText(duration * 1000) || '0:00';
  if (elapsed.textContent !== text || total.textContent !== length) {
    if (elapsed.textContent !== text) elapsed.textContent = text;
    if (total.textContent !== length) total.textContent = length;
    seek.setAttribute('aria-valuetext', text + ' из ' + length);
  }
}

function updatePlayButton() {
  const button = $('#toggle-play');
  button.dataset.action = playback.wantsPlay ? 'pause' : 'play';
  button.setAttribute('aria-label', playback.wantsPlay ? 'Пауза' : 'Воспроизвести');
  updatePlaybackHighlight();
  updateRecordMotion();
}

function updateRecordMotion() {
  $('#now-playing').dataset.playing = String(playback.ready && !audio.paused && !audio.ended && !document.hidden);
  playerMotion.sync();
}

function updateQueueButtons() {
  const order = playbackOrder();
  window.soundwaveMix?.queueChanged(order);
  const position = order.indexOf(playback.queue[playback.index]);
  const wrap = playback.repeat === 'all' && order.length > 0;
  $('#previous').disabled = position <= 0 && !wrap;
  $('#next').disabled = !order[position + 1] && !wrap && !canRefillWave(wave) && !playback.playlist?.next;
  audio.controls(!$('#previous').disabled, !$('#next').disabled);
  window.soundwaveWavePanel?.syncTransport();
  if (playback.playlist?.next && (playback.shuffle || order.length - position <= 3)) loadPlaylistQueue();
}

function showPlayingTrack(track) {
  $('#playing-title').textContent = track.title;
  const artistButton = $('#playing-artist');
  artistButton.textContent = track.artist;
  artistButton.disabled = !track.artistInfo;
  artistButton.title = track.artistInfo ? 'Открыть профиль ' + track.artist : track.artist;
  artistButton.onclick = track.artistInfo ? () => discovery.openArtist(track.artistInfo) : null;
  const artwork = $('#playing-artwork');
  artwork.hidden = !track.artwork;
  if (track.artwork) setCoverImage(artwork, track.artwork, () => { artwork.hidden = true; });
  else {
    artwork.onload = artwork.onerror = null;
    artwork.removeAttribute('src');
  }
  const like = $('#playing-like');
  like.dataset.urn = track.urn || '';
  like.dataset.private = String(track.private);
  updateLikeButton(like);
  loadVisibleLikes(visibleTracks());
  const source = new URL(track.private ? track.artistUrl || 'https://soundcloud.com/' : track.url);
  source.search = '';
  source.hash = '';
  $('#track-source').href = source.hostname === 'soundcloud.com' ? source.href : 'https://soundcloud.com/';
  updateQueueButtons();
  $('#now-playing').hidden = false;
  document.body.classList.add('has-player');
  if (displayedTrack !== track) {
    displayedTrack = track;
    recordReveal?.cancel();
    coverSlide?.cancel();
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      recordReveal = $('#playing-record').animate([
        { transform: 'translateX(-22px)' }, { transform: 'translateX(0)' },
      ], { duration: 390, easing: 'ease-out' });
      coverSlide = $('#playing-cover').animate([
        { transform: 'translateX(4px)' }, { transform: 'translateX(0)' },
      ], { duration: 390, easing: 'ease-out' });
    }
  }
  updatePlayButton();
  playbackPosition();
  if (view.name === 'wave') render(true);
  else updatePlaybackHighlight();
}

function previousTrack() { return advancePlayback(-1); }
function nextTrack() { return advancePlayback(); }

function enqueueTrack(track) {
  enqueueTracks([track]);
}

function enqueueTracks(tracks) {
  if (!tracks.length) return;
  const shuffled = playback.shuffle ? playbackOrder() : null;
  const queued = tracks.map(track => ({ ...track }));
  queued.forEach(track => queuedNext.add(track));
  if (shuffled) {
    const position = shuffled.indexOf(playback.queue[playback.index]);
    shuffled.splice(position + 1, 0, ...queued);
  }
  playback.queue.splice(playback.index + 1, 0, ...queued);
  playback.fromAccount ||= tracks.some(track => track.private);
  if (playback.index < 0) {
    playback.index = 0;
    playbackStatus('');
    $('#toggle-play').disabled = false;
    showPlayingTrack(queued[0]);
  } else {
    updateQueueButtons();
    if (view.name === 'wave') render(true);
  }
}

async function advancePlayback(direction = 1, allowWrap = true, options) {
  const session = wave;
  const { queue, controller } = playback;
  const track = queue[playback.index];
  let order = playbackOrder();
  if (direction === 1 && playback.playlist?.next && !order[order.indexOf(track) + 1]) {
    await loadPlaylistQueue();
    if (playback.queue !== queue || playback.controller !== controller || queue[playback.index] !== track) return false;
    order = playbackOrder();
    if (!order[order.indexOf(track) + 1] && playback.playlist?.error) {
      playbackStatus(playback.playlist.error);
      return false;
    }
  }
  if (direction === 1 && !order[order.indexOf(track) + 1]
    && (!allowWrap || playback.repeat !== 'all' || !order.length) && canRefillWave(session)) {
    await extendWave(session);
    if (wave !== session || playback.queue !== queue || playback.controller !== controller
      || queue[playback.index] !== track) return false;
    order = playbackOrder();
  }
  const adjacent = order[order.indexOf(track) + direction];
  const next = adjacent || (allowWrap && playback.repeat === 'all'
    ? order[direction > 0 ? 0 : order.length - 1] : null);
  if (!next || (options?.failures && !playback.wantsPlay)) return false;
  if (next === track) await restartCurrentTrack();
  else await playAt(queue.indexOf(next), options);
  return true;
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
  const attempt = playback.attempt;
  if (!attempt || attempt.signal !== signal || signal.aborted) return;
  if (attempt.recovering || attempt.refreshOnResume
    || (attempt.pausedAt && Date.now() - attempt.pausedAt >= streamIdleTime)) {
    await playAt(playback.index, { resume: resumePosition(attempt) });
    return;
  }
  attempt.pausedAt = null;
  attempt.progressAt = performance.now();
  attempt.progressPosition = audio.currentTime;
  playback.wantsPlay = true;
  updatePlayButton();
  watchStream();
  audio.play();
}

function clearStreamWatch() {
  if (!playback.attempt) return;
  clearTimeout(playback.attempt.watchdog);
  playback.attempt.watchdog = null;
}

function pausePlayback() {
  playback.wantsPlay = false;
  if (playback.attempt) {
    playback.attempt.pausedAt ??= Date.now();
    playback.attempt.buffering = false;
    playbackStatus('');
  }
  clearStreamWatch();
  audio.pause();
  updatePlayButton();
}

function markPlaybackProgress(attempt) {
  if (audio.paused || audio.seeking || audio.error || audio.currentTime - attempt.progressPosition < 0.05) return;
  attempt.progressAt = performance.now();
  attempt.progressPosition = audio.currentTime;
  if (attempt.buffering) {
    attempt.buffering = false;
    playbackStatus('');
  }
}

function watchStream() {
  const attempt = playback.attempt;
  if (!attempt || attempt.watchdog !== null || !playback.ready || !playback.wantsPlay || audio.ended) return;
  const remaining = () => (!attempt.started && attempt.prepared ? 5000
    : attempt.started || attempt.retries ? streamStallTime : streamStartTime)
    - (performance.now() - attempt.progressAt);
  const check = () => {
    attempt.watchdog = null;
    if (playback.attempt !== attempt || !playback.wantsPlay || audio.ended) return;
    markPlaybackProgress(attempt);
    const delay = remaining();
    if (delay > 0) attempt.watchdog = setTimeout(check, delay);
    else if (!attempt.started && attempt.prepared) handleStreamError(attempt.signal);
    else recoverPlayback(attempt.signal, 'Поток SoundCloud перестал отвечать.', { maySkipStartup: true });
  };
  attempt.watchdog = setTimeout(check, Math.max(0, remaining()));
}

function resumePosition(attempt) {
  return attempt.resume || (audio.readyState > 0 ? audio.currentTime : attempt.position);
}

function handleStreamError(signal) {
  const attempt = playback.attempt;
  if (signal.aborted || attempt?.signal !== signal) return;
  if (!playback.wantsPlay) {
    attempt.refreshOnResume = true;
    return;
  }
  // A stale preloaded source isn't evidence of an unavailable track. Retry
  // the selected item with a fresh URL at original quality before normal recovery.
  if (attempt.prepared && !attempt.started) {
    playAt(playback.index);
    return;
  }
  recoverPlayback(signal, 'Не удалось воспроизвести поток SoundCloud.', { maySkipStartup: true });
}

async function recoverPlayback(signal, message, { retry = true, skip = false, maySkipStartup = false } = {}) {
  const attempt = playback.attempt;
  if (signal.aborted || attempt?.signal !== signal || attempt.recovering) return;
  attempt.recovering = true;
  const autoplay = playback.wantsPlay;
  const resume = resumePosition(attempt);
  if (retry && attempt.retries < streamRetryLimit) {
    await playAt(playback.index, {
      resume, retries: attempt.retries + 1, failures: attempt.failures,
      skippedStartup: attempt.skippedStartup, autoplay,
    });
    return;
  }
  const skipStartup = maySkipStartup && resume < startupPositionLimit && !attempt.skippedStartup;
  if ((skip || skipStartup) && autoplay && attempt.failures < skippedTrackLimit) {
    clearStreamWatch();
    audio.pause();
    playbackStatus('Переходим к следующему треку…');
    const advanced = await advancePlayback(1, false, {
      failures: attempt.failures + 1, skippedStartup: attempt.skippedStartup || skipStartup,
    });
    if (advanced || signal.aborted || playback.attempt !== attempt) return;
  }
  releaseAudio();
  playback.retryPosition = resume;
  window.SoundwaveRooms?.changed();
  $('#toggle-play').disabled = false;
  playbackStatus(retry ? message + ' Нажмите «Воспроизвести», чтобы повторить.' : message);
  playbackPosition();
  updatePlayButton();
}

function beginAttempt(index, { resume = 0, retries = 0, failures = 0, skippedStartup = false, autoplay = true } = {}) {
  playback.index = index;
  const controller = new AbortController();
  playback.controller = controller;
  const { signal } = controller;
  playback.wantsPlay = autoplay;
  playback.attempt = {
    signal, resume, position: resume, retries, failures, skippedStartup, played: 0, listened: 0,
    progressAt: performance.now(), progressPosition: resume, watchdog: null,
    recovering: false, started: false, buffering: false, pausedAt: autoplay ? null : Date.now(),
    refreshOnResume: false,
  };
  $('#toggle-play').disabled = false;
  return signal;
}

// Adopt the already playing decoder. A normal playAt here would destroy both
// sides of the transition and request another stream for the same track.
function playPreparedTrack(index, id, seconds, curve) {
  const track = playback.queue[index];
  clearStreamWatch();
  playback.controller?.abort();
  clearTimeout(discordSeekTimer);
  discordSeekTimer = undefined;
  const signal = beginAttempt(index);
  playback.attempt.prepared = true;
  playback.retryPosition = 0;
  if (seconds > 0) audio.commitMix(id, track, seconds, curve);
  else audio.takePrepared(id, track);
  playback.ready = true;
  playbackStatus('');
  delayedPlaybackStatus('Загружаем трек…', signal);
  showPlayingTrack(track);
  window.SoundwaveRooms?.changed?.();
  watchStream();
}

async function playAt(index, { resume = 0, retries = 0, failures = 0, skippedStartup = false, autoplay = true } = {}) {
  const track = playback.queue[index];
  if (!track || !isFullTrack(track)) return;
  window.SoundwaveRooms?.select(track);
  const prepared = !resume && !retries && !failures && autoplay && window.soundwaveMix?.take?.(track);
  if (prepared?.id) {
    playPreparedTrack(index, prepared.id, 0);
    return;
  }
  releaseAudio();
  const signal = beginAttempt(index, { resume, retries, failures, skippedStartup, autoplay });
  window.SoundwaveRooms?.changed();
  playbackStatus('');
  if (autoplay) delayedPlaybackStatus(retries ? 'Восстанавливаем соединение…' : 'Загружаем трек…', signal);
  try {
    const query = new URLSearchParams({ url: track.url });
    if (track.urn) query.set('urn', track.urn);
    if (retries) query.set('attempt', String(retries));
    if (prepared) signal.addEventListener('abort', () => prepared.controller.abort(), { once: true });
    const request = prepared?.request ?? api('/api/stream?' + query, { signal, priority: true, timeout: streamRequestTime });
    showPlayingTrack(track);
    const stream = await request;
    signal.throwIfAborted();
    // Only an unresolved link can expand into a playlist. A track identified
    // by its SoundCloud URN must not replace the queue on a malformed reply.
    if (!track.urn && Array.isArray(stream?.tracks)) {
      const tracks = uniqueTracks(stream.tracks.map(normalizeTrack)).filter(isFullTrack);
      if (!tracks.length) {
        await recoverPlayback(signal, 'В плейлисте нет доступных полных треков.', { retry: false, skip: true });
        return;
      }
      if (playback.shuffle) {
        const order = playbackOrder();
        order.splice(order.indexOf(track), 1, tracks[0], ...shuffleItems(tracks.slice(1)));
      }
      playback.queue.splice(playback.index, 1, ...tracks);
      await playAt(playback.index, { failures, skippedStartup, autoplay: playback.wantsPlay });
      return;
    }

    if (typeof stream?.url !== 'string' || !stream.url) {
      throw new Error('SoundCloud не вернул адрес потока трека.');
    }
    audio.open(stream.url, resume, track);
    playback.ready = true;
    $('#toggle-play').disabled = false;
    updatePlayButton();
    if (playback.wantsPlay) await tryPlay(signal);
    else playbackStatus('');
  } catch (error) {
    if (signal.aborted) return;
    if (prepared && !error.status && playback.wantsPlay) {
      await playAt(index);
      return;
    }
    const unavailable = [403, 422].includes(error.status);
    // A blocked API or disconnected proxy affects the whole queue. Keep this track selected.
    const retry = !unavailable && ![401, 409, 429, 451, 504].includes(error.status);
    await recoverPlayback(signal, error.message || 'SoundCloud не отдаёт этот трек.', {
      retry, skip: unavailable && !resume,
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  setupVolume();
  try {
    const modes = JSON.parse(localStorage.getItem(playbackModesKey) || 'null');
    playback.shuffle = modes?.shuffle === true;
    if (repeatModes.includes(modes?.repeat)) playback.repeat = modes.repeat;
  } catch {
    // Keep the default playback modes.
  }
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
    if (playback.wantsPlay) pausePlayback();
    else if (playback.ready) tryPlay(playback.controller.signal);
    else if (playback.attempt) {
      playback.wantsPlay = true;
      updatePlayButton();
    } else playAt(playback.index, { resume: playback.retryPosition });
  };
  audio.addEventListener('mediakey', event => {
    if (event.detail === 'play' && !playback.wantsPlay && playback.index >= 0) $('#toggle-play').click();
    if (event.detail === 'pause') pausePlayback();
    if (event.detail === 'next' && !$('#next').disabled) nextTrack();
    if (event.detail === 'previous' && !$('#previous').disabled) previousTrack();
  });
  document.addEventListener('visibilitychange', () => {
    updateRecordMotion();
    if (playback.index >= 0) playbackPosition();
  });
  audio.addEventListener('playing', () => {
    const attempt = playback.attempt;
    if (!attempt || !playback.ready) return;
    updatePlayButton();
    if (!attempt.started) {
      attempt.progressAt = performance.now();
      clearStreamWatch();
    }
    attempt.started = true;
    attempt.buffering = false;
    playbackStatus('');
    watchStream();
    if (!discordSeekTimer) refreshDiscordActivity();
    if (playback.repeat === 'off' && canRefillWave(wave)) {
      const order = playbackOrder();
      if (order.length - order.indexOf(playback.queue[playback.index]) <= 2) extendWave(wave);
    }
  });
  audio.addEventListener('waiting', () => {
    if (playback.attempt?.started && playback.wantsPlay) {
      playback.attempt.buffering = true;
      delayedPlaybackStatus('Буферизация…', playback.attempt.signal);
    }
    watchStream();
  });
  audio.addEventListener('loadedmetadata', () => {
    if (playback.attempt) playback.attempt.resume = 0;
    playbackPosition();
  });
  audio.addEventListener('seeking', () => {
    const attempt = playback.attempt;
    if (attempt && playback.wantsPlay) {
      attempt.progressAt = performance.now();
      attempt.progressPosition = audio.currentTime;
    }
  });
  audio.addEventListener('seeked', () => {
    if (playback.attempt) playback.attempt.progressPosition = audio.currentTime;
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
  audio.addEventListener('timeupdate', () => {
    const attempt = playback.attempt;
    if (attempt && !audio.error && audio.readyState > 0) {
      const progress = audio.currentTime - attempt.position;
      markPlaybackProgress(attempt);
      if (attempt.listened < 3 && progress > 0 && progress < 2 && !audio.paused && !audio.seeking) {
        attempt.listened += progress;
        if (attempt.listened >= 3 && typeof discovery !== 'undefined') discovery.listened(playback.queue[playback.index]);
      }
      if ((attempt.retries || attempt.failures) && progress > 0 && progress < 1 && !audio.paused && !audio.seeking) {
        attempt.played += progress;
        if (attempt.played >= 10) {
          attempt.retries = 0;
          attempt.failures = 0;
          attempt.skippedStartup = false;
        }
      }
      attempt.position = audio.currentTime;
    }
    playbackPosition();
  });
  audio.addEventListener('durationchange', playbackPosition);
  audio.addEventListener('error', () => {
    if (playback.attempt && audio.error) handleStreamError(playback.attempt.signal);
  });
  audio.addEventListener('ended', () => {
    playback.wantsPlay = false;
    playbackStatus('');
    clearStreamWatch();
    updatePlayButton();
    if (window.SoundwaveRooms?.following()) {
      window.soundwaveMix?.reset();
      clearDiscordActivity();
      return;
    }
    if (playback.repeat === 'one') {
      restartCurrentTrack();
      return;
    }
    clearDiscordActivity();
    advancePlayback();
  });
});
