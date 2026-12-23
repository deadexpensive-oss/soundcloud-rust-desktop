import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = ['playback', 'wave'].map(name =>
  readFileSync(new URL('../src/' + name + '.js', import.meta.url), 'utf8')).join('\n');
const song = id => ({
  urn: 'soundcloud:tracks:' + id, title: 'Track ' + id, artist: 'Artist ' + id,
  url: 'https://soundcloud.com/artist/song-' + id, access: 'playable', playable: true,
});

function player(storage = new Map(), related = async () => ({ tracks: [] }), library, scope = 'a'.repeat(64)) {
  const opened = [];
  const audio = {
    reset() { this.paused = true; }, open(_, __, track) { opened.push(track.urn); },
    play() { this.paused = false; }, controls() {},
  };
  const app = runInNewContext(source + `
    showPlayingTrack = updatePlayButton = () => {};
    setWaveProfile(scope);
    ({
      playback, playbackOrder, playAt, stopPlayback, canRecommend, recommendationKey, setTrackHidden,
      addWaveSeed, collectWaveBatch, startWave, setWaveProfile, readWaveHistory, songKey,
      get wave() { return wave; },
      queue(tracks, index, mode = 'wave') {
        Object.assign(playback, { queue: tracks, index, fromRecommendations: mode === 'related' });
        if (mode === 'wave') wave = {
          controller: new AbortController(), queue: tracks, seeded: new Set(), sources: [], seedIndex: 0,
          seenUrns: new Set(), seenSongs: new Set(), recentSongs: new Set(), history: { songs: [] }
        };
      },
      hide(track) {
        const key = recommendationKey(track);
        setTrackHidden(key, true);
        return removeRecommendation(key);
      }
    })
  `, {
    window: { soundwaveAudio: audio },
    document: { addEventListener() {}, body: { classList: { remove() {} } } },
    view: { name: 'search' }, account: { connected: true },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    URLSearchParams, AbortController, performance,
    $: () => ({}), clearDiscordActivity() {}, clearTimeout() {}, setTimeout: () => 1,
    render() {}, updatePlaybackHighlight() {},
    normalizeTrack: t => t, isFullTrack: t => t.access === 'playable',
    scope, loadProfile() {},
    libraryPage: library || (async section => section === 'likes' ? { tracks: [song(1), song(2)] } : { playlists: [] }),
    api: async path => path.startsWith('/api/stream?') ? { url: 'stream' }
      : related(new URL(path, 'https://player.invalid/').searchParams.get('urn')),
  });
  return Object.assign(app, { audio, opened });
}

test('feedback is synchronous, durable and reversible, without persisting private links', () => {
  const storage = new Map();
  const p = player(storage);
  const track = { ...song(1), private: true, url: song(1).url + '?secret_token=private' };
  p.hide(track);
  assert.equal(p.canRecommend(song(1)), false);
  assert.equal(p.canRecommend({ ...song(2), title: track.title }), true);
  assert.equal(p.recommendationKey({ ...track, urn: null }), null);
  assert.doesNotMatch([...storage.values()].join(), /private|https|secret_token/);
  const reopened = player(storage);
  assert.equal(reopened.canRecommend({ ...track, title: 'Renamed' }), false);
  reopened.setTrackHidden(track.urn, false);
  assert.ok(reopened.canRecommend(track));
  assert.ok(player(storage).canRecommend(track));
});

test('removing earlier and later songs preserves the current stream and shuffled order', async () => {
  const p = player();
  const [a, b, c, d] = [1, 2, 3, 4].map(song);
  const tracks = [a, b, c, d];
  p.queue(tracks, 1);
  p.wave.seedIndex = 2;
  Object.assign(p.playback, { shuffle: true, shuffledQueue: tracks, shuffledOrder: [a, b, d, c] });
  await p.playAt(1);
  const controller = p.playback.controller;
  await p.hide(a);
  await p.hide(c);
  assert.equal(p.wave.seedIndex, 1);
  assert.equal(p.wave.queue, tracks);
  assert.equal(p.playback.controller, controller);
  assert.equal(tracks[p.playback.index], b);
  assert.deepEqual([...p.playbackOrder()], [b, d]);
  assert.deepEqual(p.opened, [b.urn]);
});

test('disliking a playing song respects shuffle, drops duplicates and overrides repeat-one', async () => {
  const p = player();
  const [a, b, c] = [1, 2, 3].map(song);
  const tracks = [a, b, c, song(1)];
  p.queue(tracks, 0);
  Object.assign(p.playback, { shuffle: true, repeat: 'one', shuffledQueue: tracks, shuffledOrder: [a, tracks[3], c, b] });
  await p.playAt(0);
  const controller = p.playback.controller;
  const changed = p.hide(a);
  assert.ok(controller.signal.aborted);
  assert.equal(tracks[p.playback.index], c);
  await changed;
  assert.deepEqual([...p.playbackOrder()], [c, b]);
  assert.deepEqual(p.opened, [a.urn, c.urn]);
  assert.equal(p.audio.paused, false);
});

test('paused recommendations stay paused and a manually chosen playlist is untouched', async () => {
  for (const mode of ['related', 'playlist']) {
    const p = player();
    p.queue([song(1), song(2)], 0, mode);
    await p.playAt(0, { autoplay: false });
    await p.hide(song(1));
    assert.ok(p.audio.paused);
    assert.equal(p.playback.queue[0].urn, song(mode === 'related' ? 2 : 1).urn);
  }
});

test('already hidden tracks are not wave seeds, candidates or later history fallbacks', async () => {
  const sources = [];
  const p = player(new Map(), async urn => {
    sources.push(urn);
    return { tracks: [song(1), song(3)] };
  });
  await p.hide(song(1));
  await p.startWave();
  assert.deepEqual(sources, [song(2).urn]);
  assert.deepEqual(p.opened, [song(3).urn]);
});

test('a late refill cannot reinsert a hidden track or start an old queue', async () => {
  for (const leave of [false, true]) {
    let reply;
    const p = player(new Map(), () => new Promise(resolve => { reply = resolve; }));
    p.queue([song(1)], 0);
    p.addWaveSeed(p.wave, song(9).urn);
    await p.playAt(0);
    const changed = p.hide(song(1));
    assert.equal(p.playback.index, -1);
    assert.ok(p.audio.paused);
    assert.equal(p.wave.queue.length, 0);
    if (leave) p.stopPlayback();
    reply({ tracks: [song(1), song(5)] });
    await changed;
    assert.deepEqual(p.opened, (leave ? [1] : [1, 5]).map(id => song(id).urn));
  }
});

test('a preference changed between two responses is checked again when the wave is committed', async () => {
  let p;
  p = player(new Map(), async urn => {
    if (urn === song(8).urn) return { tracks: [song(5), song(6)] };
    await p.hide(song(5));
    return { tracks: [] };
  });
  p.queue([], -1);
  for (const id of [8, 9]) p.addWaveSeed(p.wave, song(id).urn);
  await p.collectWaveBatch(p.wave);
  assert.deepEqual([...p.wave.queue].map(t => t.urn), [song(6).urn]);
});

test('history, seed rotation and hidden tracks are private to the connected SoundCloud account', async () => {
  const storage = new Map([
    ['soundwave-hidden-tracks', JSON.stringify([song(6).urn])],
    ['soundcloud-wave-history', JSON.stringify({ songs: ['unknown'] })],
  ]);
  const p = player(storage, async () => ({ tracks: [song(20), song(21)] }));
  assert.ok(p.canRecommend(song(6)));
  await p.hide(song(9));
  await p.startWave();
  assert.ok(p.readWaveHistory().songs.length);
  assert.ok(p.readWaveHistory().seeds.length);
  assert.ok(!p.readWaveHistory().songs.includes('unknown'));
  p.stopPlayback();
  p.setWaveProfile(null);
  p.setWaveProfile('b'.repeat(64));
  assert.ok(p.canRecommend(song(9)));
  assert.equal(p.readWaveHistory().songs.length, 0);
  assert.equal(p.readWaveHistory().seeds.length, 0);
  await p.hide(song(11));
  const other = player(storage, undefined, undefined, 'b'.repeat(64));
  assert.ok(!other.canRecommend(song(11)));
  const original = player(storage);
  assert.ok(!original.canRecommend(song(9)));
  assert.ok(original.canRecommend(song(11)));
  assert.equal(original.readWaveHistory().opener, p.songKey(song(Number(p.opened[0].split(':').at(-1)))));
});

test('unknown profile never reads or writes shared preferences, in-flight choices are kept', async () => {
  const storage = new Map();
  const p = player(storage, undefined, undefined, '');
  await p.hide(song(77));
  assert.ok(!p.canRecommend(song(77)));
  assert.equal(storage.size, 0);
  p.setWaveProfile('a'.repeat(64));
  assert.ok(!player(storage).canRecommend(song(77)));
  assert.doesNotMatch([...storage.keys()].join(), /undefined|null/);
});

test('a new wave rotates seed artists and avoids replaying versions of the same recording', async () => {
  const storage = new Map();
  const starts = [];
  const first = [];
  const likes = Array.from({length: 12}, (_, i) => song(i + 1));
  for (let i = 0; i < 4; i++) {
    const p = player(storage, async urn => {
      starts.push(urn);
      const base = Number(urn.split(':').at(-1)) * 100;
      return { tracks: [song(base), { ...song(base + 1), title: 'Track ' + base + ' (slowed + reverb)' },
        song(base + 2), song(base + 3), song(base + 4)] };
    }, async section => section === 'likes' ? { tracks: likes } : { playlists: [] });
    await p.startWave();
    assert.ok(p.opened.length);
    first.push(p.opened[0]);
    const keys = p.wave.queue.map(p.songKey);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(keys.length <= 14);
  }
  assert.equal(starts.length, 12);
  assert.equal(new Set(starts).size, 12);
  assert.equal(new Set(first).size, 4);
});

test('an unchanged recommendation pool still rotates the opening track', async () => {
  const p = player(new Map(), async () => ({ tracks: [song(20), song(21), song(22), song(23)] }));
  for (let i = 0; i < 8; i++) await p.startWave();
  assert.equal(p.opened.length, 8);
  for (let i = 1; i < p.opened.length; i++) assert.notEqual(p.opened[i], p.opened[i - 1]);
  assert.equal(new Set(p.opened.slice(0, 2)).size, 2);
});

test('older likes are sampled one page at a time even when a playlist request fails', async () => {
  const cursors = [];
  const p = player(new Map(), async () => ({ tracks: [song(20), song(21)] }),
    async (section, signal, urn, cursor) => {
      if (section !== 'likes') throw Object.assign(Error('no access'), { status: 403 });
      cursors.push(cursor?.value);
      if (!cursor) return { tracks: [], next: { key: 'offset', value: '30' } };
      return { tracks: [song(Number(cursor.value))], next: { key: 'offset', value: '60' } };
    });
  await p.startWave();
  await p.startWave();
  assert.deepEqual(cursors, [undefined, '30', undefined, '60']);
  assert.equal(p.opened.length, 2);
});

test('an empty library stays personal, with no global chart fallback or cross-account request', async () => {
  const sources = [];
  const p = player(new Map(), async urn => { sources.push(urn); return { tracks: [song(44)] }; },
    async () => ({ tracks: [], playlists: [] }));
  await p.startWave();
  assert.equal(sources.length, 0);
  assert.equal(p.opened.length, 0);
  assert.match(p.wave.message, /Добавьте лайки/);
});
