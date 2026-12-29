'use strict';

// Two independent streams. Windows owns both decoders and the gain envelope.
// The UI only needs its existing position updates and a ready notification.
window.soundwaveMix = (() => {
  const key = 'soundwave-mix-v1';
  const presets = {
    short: { seconds: 2, curve: 'linear' },
    soft: { seconds: 5, curve: 'smooth' },
    long: { seconds: 10, curve: 'energy' },
  };
  const pairLimit = 200;
  const maxDuration = 12;
  const lead = 5;
  const warmLifetime = 4 * 60 * 1000;
  // Don't request a new URL on every tick of a long DJ set. Warm once after
  // startup and, if it expires, just once more near the end.
  const finalWindow = 22;
  const valid = value => Number.isFinite(value?.seconds) && Number.isInteger(value.seconds * 10)
    && (value.seconds === 0 || value.seconds >= .5)
    && value.seconds <= maxDuration && ['linear', 'smooth', 'energy'].includes(value.curve);
  const clean = value => ({ seconds: value.seconds, curve: value.curve });
  let config = { enabled: false, preload: true, defaults: presets.soft, pairs: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (valid(saved?.defaults) && Number.isInteger(saved.defaults.seconds) && saved.defaults.seconds > 0) {
      config.enabled = saved.enabled === true;
      config.preload = saved.preload !== false;
      config.defaults = clean(saved.defaults);
      for (const [id, value] of Object.entries(saved.pairs || {}).slice(-pairLimit)) {
        if (/^\d{1,20}>\d{1,20}$/.test(id) && valid(value)) config.pairs[id] = clean(value);
      }
    }
  } catch {}

  function pairId(a, b) {
    if (!a || !b || a.private || b.private || a.urn === b.urn) return '';
    const number = /^soundcloud:tracks:(\d{1,20})$/;
    const left = number.exec(a.urn)?.[1];
    const right = number.exec(b.urn)?.[1];
    return left && right ? left + '>' + right : '';
  }

  const decimal = n => String(n).replace('.', ',');
  const tempo = t => Number.isFinite(t.bpm) && t.bpm > 0 ? t.bpm : null;
  function musicLabel(track) {
    const bpm = tempo(track);
    const key = typeof track.keySignature === 'string' ? track.keySignature.trim().slice(0, 32) : '';
    return [bpm && decimal(bpm) + ' BPM', key].filter(Boolean).join(' · ');
  }

  function nextInOrder(order = playbackOrder()) {
    if (playback.repeat === 'one') return;
    const current = playback.queue[playback.index];
    const i = order.indexOf(current);
    if (i < 0) return;
    const next = order[i + 1] || (playback.repeat === 'all' && order[0]);
    if (next?.urn && next.urn !== current.urn && isFullTrack(next)) return next;
  }

  let pending;
  let fading = 0;
  let exhausted;
  function reset() {
    if (pending?.id || fading) audio.cancelMix();
    pending?.controller.abort();
    pending = null;
    exhausted = null;
    fading = 0;
  }

  function queueChanged(order) {
    exhausted = null;
    if (pending && (pending.attempt !== playback.attempt
      || pending.current !== playback.queue[playback.index] || pending.track !== nextInOrder(order))) reset();
  }

  function allowed() {
    return playback.ready && playback.wantsPlay && playback.attempt?.started
      && !playback.attempt.buffering && !playback.attempt.recovering && !audio.error
      && !audio.paused && !audio.ended && !audio.seeking && !window.SoundwaveRooms?.active?.();
  }

  // Hand ownership of the exact native decoder OR unfinished URL request to
  // the foreground. An unrelated click must never start the staged track.
  function take(track) {
    if (!pending || pending.failed || pending.track !== track || window.SoundwaveRooms?.active?.()) return;
    queueChanged();
    if (!pending || (!pending.id && !pending.request) || performance.now() - pending.created >= warmLifetime) return;
    const job = pending;
    pending = null;
    return job;
  }

  async function prepare(job) {
    const query = new URLSearchParams({ url: job.track.url, urn: job.track.urn });
    try {
      job.request = api('/api/stream?' + query, {
        signal: job.controller.signal, priority: true, speculative: true, timeout: 8000,
      });
      const stream = await job.request;
      if (job !== pending) return;
      // The decoder owns the URL from here. Keep no resolved promise with
      // a copy of the signed link in the UI for the rest of the track.
      job.request = null;
      if (typeof stream?.url !== 'string' || !stream.url) {
        job.failed = true;
        return;
      }
      queueChanged();
      if (job !== pending) return;
      if (!allowed()) return reset();
      job.id = audio.prepareMix(stream.url);
      tick();
    } catch {
      // No speculative retry loop. A foreground request may still succeed.
      job.failed = true;
    }
  }

  function tick() {
    if (!config.enabled && !config.preload) return;
    if (!allowed()) return reset();
    if (fading && audio.currentTime >= fading) fading = 0;
    const left = audio.duration - audio.currentTime;
    if (!Number.isFinite(left) || left < .25 || fading) return;
    if (pending && !pending.starting && !pending.failed && performance.now() - pending.created >= warmLifetime) {
      reset();
      playback.attempt.warmExpired = true;
    }
    if (!pending) {
      // Require actual progress, not the position of a seek. Repeated fast
      // skips should not produce a train of speculative SoundCloud requests.
      const attempt = playback.attempt;
      if (attempt.warmAfter > performance.now()) return;
      const warm = config.preload && attempt.listened >= .8 && (!attempt.warmExpired || left <= finalWindow);
      if (!warm && (!config.enabled || left > maxDuration + lead)) return;
      if (exhausted === playback.attempt) return;
      const current = playback.queue[playback.index];
      const track = nextInOrder();
      if (!track) {
        exhausted = playback.attempt;
        return;
      }
      const choice = config.pairs[pairId(current, track)] || config.defaults;
      // Leave space between consecutive fades on very short songs.
      const seconds = Math.min(config.enabled ? choice.seconds : 0, audio.duration / 3,
        track.duration > 0 ? track.duration / 3000 : maxDuration);
      if (!warm && (seconds < .5 || left > seconds + lead)) return;
      if (typeof libraryWaitSeconds === 'function' && libraryWaitSeconds()) return;
      pending = {
        current, track, seconds, curve: choice.curve, created: performance.now(),
        controller: new AbortController(), attempt: playback.attempt,
      };
      prepare(pending);
    } else if (pending.id && pending.seconds >= .5 && !pending.starting && left <= pending.seconds + .001) {
      queueChanged();
      if (!pending) return;
      pending.starting = true;
      audio.startMix(pending.id);
    }
  }

  audio.addEventListener('mixfailed', ({ detail }) => {
    if (pending?.id !== detail.id) return;
    pending.failed = true;
    pending.id = null;
  });

  audio.addEventListener('mixplaying', ({ detail }) => {
    if (!pending?.starting || detail.id !== pending.id) return;
    queueChanged();
    if (!pending || !allowed()) return reset();
    const { track, id, seconds, curve } = pending;
    const index = playback.queue.indexOf(track);
    const overlap = Math.min(audio.duration - audio.currentTime, seconds,
      detail.length > 0 ? detail.length / 3 : seconds);
    if (index < 0 || !Number.isFinite(overlap)) return reset();
    if (overlap < .15) return;
    pending = null;
    fading = overlap;
    playPreparedTrack(index, id, overlap, curve);
  });
  audio.addEventListener('waiting', () => {
    // Give the active stream priority after a stall. Repeated interruptions
    // on a poor connection should not repeatedly open another decoder.
    const attempt = playback.attempt;
    if (attempt?.started) {
      attempt.warmAfter = performance.now() + 10000;
      if (pending && !pending.failed) {
        attempt.warmStalls = (attempt.warmStalls || 0) + 1;
        if (attempt.warmStalls >= 2) attempt.warmExpired = true;
      }
    }
    reset();
  });
  for (const event of ['pause', 'seeking', 'error']) {
    audio.addEventListener(event, reset);
  }
  audio.addEventListener('timeupdate', tick);

  function settings(dirty) {
    const preload = $('#preload-enabled');
    const enabled = $('#mix-enabled');
    const scope = $('#mix-scope');
    const slider = $('#mix-seconds');
    const curve = $('#mix-curve');
    const buttons = [...$('#mix-presets').querySelectorAll('button')];
    const inherit = $('#mix-default');
    const music = new Map();
    let draft;

    function renderMusic(info, value) {
      $('#mix-music').hidden = !(info?.from || info?.to);
      $('#mix-from').textContent = info?.from ? 'Первый · ' + info.from : '';
      $('#mix-to').textContent = info?.to ? 'Второй · ' + info.to : '';
      $('#mix-bars').hidden = !info?.bpm;
      for (const count of [1, 2, 4]) {
        const button = $('#mix-bars-' + count);
        if (!info?.bpm) {
          button.onclick = null;
          button.disabled = true;
          continue;
        }
        // Assume 4/4 for duration only. Do not infer beat positions or alter tempo.
        const seconds = Math.round(count * 4 * 60 * 10 / info.bpm) / 10;
        button.disabled = seconds > maxDuration || seconds < .5;
        button.setAttribute('aria-pressed', String(!button.disabled && value.seconds === seconds));
        const length = seconds > maxDuration ? '> 12' : seconds < .5 ? '< 0,5' : decimal(seconds);
        button.textContent = count + (count === 1 ? ' такт' : ' такта') + ' · ' + length + ' с';
        button.onclick = button.disabled ? null : () => edit({ seconds, curve: value.curve });
      }
    }

    function render() {
      const id = scope.value;
      const value = draft.pairs[id] || draft.defaults;
      const info = music.get(id);
      $('#mix-fields').hidden = !draft.enabled;
      $('#mix-pair-info').textContent = id
        ? 'Для этой пары в таком же порядке. Выбери 0 с, чтобы убрать переход.'
        : 'Можно отдельно настроить соседние публичные треки из очереди.';
      inherit.hidden = !draft.pairs[id];
      renderMusic(info, value);
      slider.min = id ? '0' : '1';
      slider.step = info?.bpm || !Number.isInteger(value.seconds) ? '0.1' : '1';
      slider.value = String(value.seconds);
      curve.value = value.curve;
      curve.disabled = value.seconds === 0;
      $('#mix-length').textContent = decimal(value.seconds) + ' с';
      for (const button of buttons) {
        const preset = presets[button.dataset.mix];
        button.setAttribute('aria-pressed', String(
          value.seconds === preset.seconds && value.curve === preset.curve));
      }
      $('#mix-graph').hidden = !value.seconds;
      const incoming = [], outgoing = [];
      for (let i = 0; i <= 40; i++) {
        const t = i / 40;
        const level = value.curve === 'linear' ? t : value.curve === 'smooth'
          ? t * t * (3 - 2 * t) : Math.sin(t * Math.PI / 2);
        const y = Math.round(49 - 42 * level);
        incoming.push((10 + 7 * i) + ',' + y);
        outgoing.push((290 - 7 * i) + ',' + y);
      }
      $('#mix-in').setAttribute('points', incoming.join(' '));
      $('#mix-out').setAttribute('points', outgoing.join(' '));
    }

    function open() {
      draft = { ...config, pairs: { ...config.pairs } };
      preload.checked = draft.preload;
      enabled.checked = draft.enabled;
      scope.replaceChildren(new Option('Для всех треков', ''));
      const order = playbackOrder();
      const start = order.indexOf(playback.queue[playback.index]);
      music.clear();
      if (start >= 0 && playback.repeat !== 'one') {
        for (let i = start; i < order.length && i < start + 60; i++) {
          const a = order[i], b = order[i + 1] || (playback.repeat === 'all' && order[0]);
          const id = pairId(a, b);
          if (!id || music.has(id)) continue;
          music.set(id, { from: musicLabel(a), to: musicLabel(b), bpm: tempo(a) });
          scope.add(new Option(a.title.slice(0, 60) + ' → ' + b.title.slice(0, 60), id));
        }
      }
      render();
    }

    function edit(value) {
      const id = scope.value;
      if (id) {
        delete draft.pairs[id];
        if (value) draft.pairs[id] = value;
        const ids = Object.keys(draft.pairs);
        if (ids.length > pairLimit) delete draft.pairs[ids[0]];
      } else draft.defaults = value;
      render();
      dirty();
    }
    preload.onchange = () => { draft.preload = preload.checked; dirty(); };
    enabled.onchange = () => { draft.enabled = enabled.checked; render(); dirty(); };
    scope.onchange = render;
    inherit.onclick = () => edit(null);
    slider.oninput = curve.onchange = () => {
      let seconds = Number(slider.value);
      // Zero disables the transition. Skip the gap to the shortest supported
      // duration when moving by one tenth with the keyboard.
      if (seconds > 0 && seconds < .5) {
        const previous = draft.pairs[scope.value]?.seconds ?? draft.defaults.seconds;
        seconds = previous === 0 ? .5 : 0;
      }
      edit({ seconds, curve: curve.value });
    };
    for (const button of buttons) button.onclick = () => edit(presets[button.dataset.mix]);
    const changed = () => Boolean(draft && JSON.stringify(config) !== JSON.stringify(draft));
    function save() {
      if (!changed()) return;
      reset();
      config = { ...draft, pairs: { ...draft.pairs } };
      localStorage.setItem(key, JSON.stringify(config));
    }
    return { open, save, changed };
  }
  return { settings, reset, queueChanged, take };
})();
