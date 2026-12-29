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
async function harness({ config = preset, fetch, queue = [song(1), song(2), song(3)], timers = {} } = {}) {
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
    URLSearchParams, AbortController, setTimeout: () => 1, clearTimeout() {}, ...timers,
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

test('a seek alone does not trigger ordinary preloading and disabled transitions never overlap', async () => {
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

async function progress(p) {
  for (const pos of [.25, .5, .75, 1, 1.25, 1.5]) await p.tick(pos);
}

test('ordinary next, media key and natural end adopt exactly one prepared player and ignore stale events', async () => {
  for (const action of ['button', 'media', 'ended']) {
    const p = await harness({config:null});
    p.updateQueueButtons();
    await progress(p);
    await p.tick(94);
    await p.tick(99);
    assert.equal(p.messages('mix_prepare').length, 1);
    assert.equal(p.messages('mix_start').length, 0);
    const {id, next_id} = p.messages('mix_prepare')[0];
    if (action === 'button') await p.$('#next').onclick();
    else if (action === 'media') p.emit('mediakey', 0, {key:'next'});
    else p.emit('ended', 100);
    await flush();
    assert.deepEqual(p.messages('mix_take'), [{type:'mix_take', id, next_id, title:'Track 2', artist:'Artist'}], action);
    assert.equal(p.messages('load').length, 1);
    assert.equal(p.messages('clear').length, 1);
    assert.equal(p.messages('mix_cancel').length, 0);
    assert.deepEqual(p.calls, [song(1).urn, song(2).urn]);
    p.emit('error');
    p.emit('ended', 100);
    p.emit('playing', .1, {id:next_id});
    assert.equal(p.playback.attempt.started, true);
    assert.equal(p.playback.index, 1);
    assert.equal(p.$('#playback-status').hidden, true);
  }
});

test('a skip can adopt an unfinished request, the following skip cancels it and never plays stale audio', async () => {
  for (const twice of [false, true]) {
    let finish, signal;
    const p = await harness({config:null, fetch:opts => {
      signal=opts.signal;
      return new Promise(resolve => {finish=resolve;});
    }});
    await progress(p);
    const skip = p.$('#next').onclick();
    assert.equal(signal.aborted, false);
    assert.equal(p.calls.length, 2);
    if (twice) await p.$('#next').onclick();
    assert.equal(signal.aborted, twice);
    finish({url:'pending-2'});
    await skip;
    assert.equal(p.messages('mix_prepare').length, 0);
    assert.equal(p.messages('load').length, 2);
    assert.equal(p.messages('load')[1].url, twice ? 'stream-' + song(3).urn : 'pending-2');
    assert.equal(p.playback.index, twice ? 2 : 1);
    assert.equal(p.calls.length, twice ? 3 : 2);
  }
});

test('discard failed decoder, retry a failed handoff in place and never lower quality on the first foreground load', async () => {
  for (const when of ['before', 'after']) {
    const p = await harness({config:null});
    await progress(p);
    const {next_id} = p.messages('mix_prepare')[0];
    if (when === 'before') p.emit('mixfailed', 0, {next_id});
    await p.tick(23);
    assert.equal(p.calls.length, 2);
    await p.$('#next').onclick();
    if (when === 'after') p.emit('error', 0, {id:next_id});
    await flush();
    assert.equal(p.playback.index, 1);
    assert.equal(p.playback.attempt.retries, 0);
    assert.equal(p.messages('load').length, 2);
    assert.deepEqual(p.calls, [song(1).urn, song(2).urn, song(2).urn]);
  }
});

test('preloading follows shuffled neighbors and a manual insertion invalidates the old player', async () => {
  const p = await harness({config:null});
  p.playback.shuffle = true;
  p.playback.shuffledQueue = p.playback.queue;
  p.playback.shuffledOrder = [0,2,1].map(i=>p.playback.queue[i]);
  await progress(p);
  assert.equal(p.calls.at(-1),song(3).urn);
  p.enqueueTrack(song(7));
  assert.equal(p.messages('mix_cancel').length,1);
  await p.tick(2);
  await p.$('#next').onclick();
  assert.equal(p.messages('mix_take')[0].title, 'Track 7');
  assert.deepEqual(p.playback.shuffledOrder.map(t=>t.title), ['Track 1','Track 7','Track 3','Track 2']);
  assert.deepEqual(p.calls,[song(1).urn,song(3).urn,song(7).urn]);
});

test('ordinary staging respects repeat, availability, room participation and the audio setting', async () => {
  for (const reason of ['off','room','repeat','unavailable','last']) {
    const p=await harness({config:null});
    if (reason==='off') {
      const settings = p.window.soundwaveMix.settings(()=>{});
      settings.open();
      const preload=p.$('#preload-enabled');
      assert.equal(preload.checked,true);
      preload.checked=false;
      preload.onchange();
      settings.save();
      assert.equal(JSON.parse(p.storage.get('soundwave-mix-v1')).preload,false);
    }
    if (reason==='room') p.window.SoundwaveRooms={active:()=>true};
    if (reason==='repeat') p.playback.repeat='one';
    if (reason==='unavailable') p.playback.queue[1].playable=false;
    if (reason==='last') p.playback.index=2;
    await progress(p);
    assert.equal(p.calls.length,1,reason);
    if (reason==='last') {
      p.playback.repeat='all';
      p.updateQueueButtons();
      await p.tick(2);
      assert.equal(p.calls[1],song(1).urn);
    }
  }
});

test('long play drops a stale source without refresh loops, then warms once near the end', async () => {
  let now=1000;
  const p=await harness({config:null,timers:{performance:{now:()=>now}}});
  await progress(p);
  now+=241000;
  for (const pos of [3,20,40,60]) await p.tick(pos);
  assert.equal(p.messages('mix_cancel').length,1);
  assert.equal(p.calls.length,2);
  await p.tick(81);
  await p.tick(89);
  assert.equal(p.calls.length,3);
  await p.$('#next').onclick();
  assert.equal(p.messages('mix_take')[0].next_id,p.messages('mix_prepare')[1].next_id);
});

test('a slow current stream gets priority and repeated stalls do not keep opening a second decoder', async () => {
  let now = 0;
  const p = await harness({config:null,timers:{performance:{now:()=>now}}});
  await progress(p);
  assert.equal(p.calls.length, 2);
  p.emit('waiting', 3);
  p.emit('playing', 3);
  now += 9800;
  await p.tick(13);
  assert.equal(p.calls.length, 2);
  now += 500;
  await p.tick(14);
  assert.equal(p.calls.length, 3);
  p.emit('waiting', 15);
  p.emit('playing', 15);
  now += 23000;
  await p.tick(36);
  assert.equal(p.calls.length, 3);
  await p.tick(82);
  assert.equal(p.calls.length, 4);
});

test('short stalls do not flash loading text and a sustained stall clears on actual playback', async () => {
  const timers = new Map();
  const p = await harness({config:null,timers:{
    setTimeout(fn,ms){timers.set(fn,ms);return fn;}, clearTimeout(fn){timers.delete(fn);},
  }});
  const message = p.$('#playback-status');
  const delay = () => [...timers].find(([,ms]) => ms === 850)?.[0];
  assert.equal(delay(), undefined);
  p.emit('waiting', 1);
  assert.ok(delay());
  assert.equal(message.hidden, true);
  p.emit('playing', 1);
  assert.equal(delay(), undefined);
  p.emit('waiting', 2);
  delay()();
  assert.equal(message.textContent, 'Буферизация…');
  p.emit('playing', 2);
  assert.equal(message.hidden, true);
});

test('preloaded neighbor is shared with the crossfade rather than requested twice', async () => {
  const p = await harness();
  await progress(p);
  await p.tick(96);
  assert.equal(p.messages('mix_prepare').length,1);
  const {next_id}=p.messages('mix_start')[0];
  p.emit('mixplaying', 0, {next_id, length:100});
  assert.equal(p.messages('mix_commit').length,1);
  assert.equal(p.calls.length,2);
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
