import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = ['windows-audio.js', 'playback.js', 'mix.js']
  .map(file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')).join('\n');
const flush = () => new Promise(resolve => setImmediate(resolve));
const song = id => ({
  urn: 'soundcloud:tracks:' + id, url: 'https://soundcloud.com/test/' + id,
  title: 'Track ' + id, artist: 'Artist', playable: true, duration: 100000,
});
const preset = { enabled: true, defaults: { seconds: 5, curve: 'smooth' }, pairs: {} };

// Use the real queue, settings and IPC bridge. Simulate only the DOM, SoundCloud
// and the Windows decoder, including late events from a closed player.
async function harness({ config = preset, fetch, queue = [song(1), song(2), song(3)] } = {}) {
  const calls = [], ipc = [], elements = new Map(), storage = new Map();
  storage.set('soundwave-mix-v1', JSON.stringify(config));
  const $ = id => {
    if (!elements.has(id)) elements.set(id, {
      querySelectorAll: () => ['short', 'soft', 'long'].map(mix => ({ dataset: { mix }, setAttribute() {} })),
      setAttribute() {},
      replaceChildren(option) { this.value = option.value; this.options = [option]; },
      add(option) { this.options.push(option); },
    });
    return elements.get(id);
  };
  const doc = new EventTarget();
  const window = { ipc: { postMessage: message => ipc.push(JSON.parse(message)) } };
  const player = runInNewContext(source + '\n' + [
    'showPlayingTrack = playbackPosition = updatePlayButton = setupVolume = () => {};',
    '({ playback, playAt, pausePlayback, audio, enqueueTrack, updateQueueButtons });',
  ].join('\n'), {
    window, document: doc, $, EventTarget, Event, CustomEvent, performance,
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    URLSearchParams, AbortController, setTimeout: () => 1, clearTimeout() {},
    wave: null, canRefillWave: () => false, view: { name: 'search' },
    discordSeekTimer: null, clearDiscordActivity() {}, refreshDiscordActivity() {},
    isFullTrack: track => track.playable,
    api: async (path, opts) => {
      const urn = new URL(path, 'https://player.invalid/').searchParams.get('urn');
      calls.push(urn);
      if (fetch && calls.length === 2) return fetch(opts);
      return { url: 'stream-' + urn };
    },
  });
  doc.dispatchEvent(new Event('DOMContentLoaded'));
  player.playback.queue = queue;
  await player.playAt(0);
  const messages = type => ipc.filter(m => m.type === type);
  const id = messages('load')[0].id;
  const emit = (event, position = 0, info = {}) => player.audio.receive({
    id, event, position, duration: 100, ...info,
  });
  const tick = async pos => { emit('timeupdate', pos); await flush(); };
  emit('loadedmetadata');
  emit('playing');
  return { ...player, calls, $, emit, messages, tick, window, storage };
}

test('default, invalid config, rooms, unavailable tracks and repeat-one never preload', async () => {
  for (const reason of ['off', 'invalid', 'room', 'unavailable', 'repeat', 'pair-off']) {
    const config = reason === 'off' ? null : reason === 'invalid' ? { enabled: true }
      : reason === 'pair-off' ? { ...preset, pairs: { '1>2': { seconds: 0, curve: 'smooth' } } } : preset;
    const p = await harness({ config });
    if (reason === 'room') p.window.SoundwaveRooms = { active: () => true };
    if (reason === 'unavailable') p.playback.queue[1].playable = false;
    if (reason === 'repeat') p.playback.repeat = 'one';
    await p.tick(97);
    assert.equal(p.calls.length, 1, reason);
    assert.deepEqual(p.messages('mix_prepare'), []);
  }
});

test('preload once, await Windows, adopt once without a second load and ignore the old end', async () => {
  const p = await harness();
  await p.tick(89);
  assert.equal(p.calls.length, 1);
  await p.tick(90);
  await p.tick(94);
  assert.equal(p.messages('mix_prepare').length, 1);
  assert.equal(p.messages('mix_start').length, 0);
  await p.tick(95);
  await p.tick(96);
  assert.equal(p.messages('mix_start').length, 1);
  const { id, next_id } = p.messages('mix_start')[0];
  assert.equal(p.playback.index, 0);
  p.emit('mixplaying', 0, { next_id: 999 });
  assert.equal(p.audio.currentTime, 96);
  p.emit('mixplaying', 0, { next_id, length: 100 });
  assert.deepEqual(p.messages('mix_commit'), [
    { type: 'mix_commit', id, next_id, seconds: 4, curve: 'smooth', title: 'Track 2', artist: 'Artist' },
  ]);
  p.emit('ended', 100);
  p.emit('playing', .1, { id: next_id });
  await flush();
  assert.equal(p.playback.index, 1);
  assert.equal(p.playback.attempt.started, true);
  assert.equal(p.audio.currentTime, .1);
  assert.equal(p.messages('load').length, 1);
  assert.deepEqual(p.calls, [song(1).urn, song(2).urn]);
});

test('pause, seek, queue insertion, entering a room or manual next invalidate a muted player', async () => {
  for (const reason of ['pause', 'seek', 'queue', 'room', 'next']) {
    const p = await harness();
    await p.tick(96);
    const { next_id } = p.messages('mix_start')[0];
    if (reason === 'pause') p.pausePlayback();
    if (reason === 'seek') p.audio.currentTime = 50;
    if (reason === 'queue') p.enqueueTrack(song(7));
    if (reason === 'room') p.window.SoundwaveRooms = { active: () => true };
    if (reason === 'next') await p.playAt(2);
    p.emit('mixplaying', 0, { next_id, length: 100 });
    assert.equal(p.messages('mix_cancel').length, 1, reason);
    assert.equal(p.messages('mix_commit').length, 0, reason);
    assert.equal(p.playback.index, reason === 'next' ? 2 : 0);
    if (reason === 'next') assert.notEqual(p.messages('load')[1].id, next_id);
  }
});

test('a late stream response after cancellation cannot revive the mix', async () => {
  let resolve, signal;
  const p = await harness({ fetch: opts => {
    signal = opts.signal;
    return new Promise(finish => { resolve = finish; });
  } });
  await p.tick(94);
  p.pausePlayback();
  assert.ok(signal.aborted);
  resolve({ url: 'late' });
  await flush();
  assert.deepEqual(p.messages('mix_prepare'), []);
});

test('failed prefetch has no retry loop and ordinary playback still advances at the end', async () => {
  const p = await harness({ fetch: async () => { throw new Error('timeout'); } });
  await p.tick(92);
  await p.tick(97);
  assert.equal(p.calls.length, 2);
  assert.equal(p.playback.index, 0);
  p.emit('ended', 100);
  await flush();
  assert.equal(p.playback.index, 1);
  assert.equal(p.messages('load').length, 2);
  assert.equal(p.audio.paused, false);
});

test('per-pair settings apply to shuffled neighbors, skip private ids and save only on submit', async () => {
  const p = await harness({ config: null });
  p.playback.queue[1].private = true;
  p.playback.shuffle = true;
  p.playback.shuffledQueue = p.playback.queue;
  p.playback.shuffledOrder = [0, 2, 1].map(i => p.playback.queue[i]);
  const settings = p.window.soundwaveMix.settings(() => {});
  settings.open();
  const scope = p.$('#mix-scope');
  assert.deepEqual(scope.options.map(option => option.value), ['', '1>3']);
  const toggle = p.$('#mix-enabled');
  toggle.checked = true;
  toggle.onchange();
  scope.value = '1>3';
  scope.onchange();
  p.$('#mix-seconds').value = '8';
  p.$('#mix-seconds').oninput();
  p.$('#mix-curve').value = 'energy';
  p.$('#mix-curve').onchange();
  assert.ok(settings.changed());
  await p.tick(91);
  assert.equal(p.calls.length, 1);
  settings.save();
  assert.deepEqual(JSON.parse(p.storage.get('soundwave-mix-v1')).pairs, {
    '1>3': { seconds: 8, curve: 'energy' },
  });
  await p.tick(92);
  const { next_id } = p.messages('mix_start')[0];
  p.emit('mixplaying', 0, { next_id, length: 100 });
  assert.equal(p.playback.index, 2);
  assert.equal(p.messages('mix_commit')[0].curve, 'energy');
  assert.equal(p.messages('mix_commit')[0].seconds, 8);
});

test('bar lengths use only the outgoing BPM, preserve the curve and round-trip one decimal through playback', async () => {
  const queue = [
    { ...song(1), bpm: 128, keySignature: 'Am' },
    { ...song(2), bpm: 72, keySignature: 'C' },
  ];
  const p = await harness({ queue });
  const settings = p.window.soundwaveMix.settings(() => {});
  settings.open();
  assert.ok(p.$('#mix-music').hidden);
  const scope = p.$('#mix-scope');
  scope.value = '1>2';
  scope.onchange();
  assert.equal(p.$('#mix-music').hidden, false);
  assert.match(p.$('#mix-from').textContent, /128 BPM · Am/);
  assert.match(p.$('#mix-to').textContent, /72 BPM · C/);
  assert.equal(p.$('#mix-bars').hidden, false);
  assert.equal(p.$('#mix-seconds').step, '0.1');
  p.$('#mix-curve').value = 'energy';
  p.$('#mix-curve').onchange();
  for (const [bars, expected] of [[4, '7.5'], [2, '3.8'], [1, '1.9']]) {
    p.$('#mix-bars-' + bars).onclick();
    assert.equal(p.$('#mix-seconds').value, expected);
    assert.equal(p.$('#mix-curve').value, 'energy');
  }
  assert.equal(p.$('#mix-length').textContent, '1,9 с');
  settings.save();
  const config = JSON.parse(p.storage.get('soundwave-mix-v1'));
  assert.deepEqual(config.pairs, { '1>2': { seconds: 1.9, curve: 'energy' } });
  assert.deepEqual(config.defaults, preset.defaults);
  // The chosen duration still works if subsequent catalog results lack BPM.
  const reloaded = await harness({ config });
  await reloaded.tick(98);
  assert.equal(reloaded.messages('mix_start').length, 0);
  await reloaded.tick(98.1);
  const { next_id } = reloaded.messages('mix_start')[0];
  reloaded.emit('mixplaying', 0, { next_id, length: 100 });
  assert.equal(reloaded.messages('mix_commit')[0].seconds, 1.9);
});

test('no estimated tempo, no key placeholders, overlong bar choices disabled and manual settings remain available', async () => {
  const p = await harness({ queue: [
    { ...song(1), bpm: 60 }, { ...song(2), bpm: 0, keySignature: 'Gm' },
    { ...song(3), bpm: null }, { ...song(4), bpm: NaN }, { ...song(5), bpm: 80 }, song(6),
  ] });
  const settings = p.window.soundwaveMix.settings(() => {});
  settings.open();
  function choose(id) {
    p.$('#mix-scope').value = id;
    p.$('#mix-scope').onchange();
  }
  choose('1>2');
  assert.equal(p.$('#mix-bars-4').disabled, true);
  assert.equal(p.$('#mix-bars-4').onclick, null);
  assert.equal(p.$('#mix-bars-2').disabled, false);
  choose('2>3');
  assert.ok(p.$('#mix-bars').hidden);
  assert.match(p.$('#mix-from').textContent, /Gm/);
  assert.doesNotMatch(p.$('#mix-from').textContent, /BPM/);
  choose('3>4');
  assert.ok(p.$('#mix-music').hidden);
  assert.equal(p.$('#mix-seconds').step, '1');
  p.$('#mix-seconds').value = '6';
  p.$('#mix-seconds').oninput();
  choose('4>5');
  assert.ok(p.$('#mix-bars').hidden);
  assert.match(p.$('#mix-to').textContent, /80 BPM/);
  choose('5>6');
  p.$('#mix-bars-4').onclick();
  assert.equal(p.$('#mix-seconds').value, '12');
  settings.save();
  assert.deepEqual(JSON.parse(p.storage.get('soundwave-mix-v1')).pairs, {
    '3>4': { seconds: 6, curve: 'smooth' }, '5>6': { seconds: 12, curve: 'smooth' },
  });
});
