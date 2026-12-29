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
const emptyLibrary = async () => ({ tracks: [], playlists: [] });

function player(storage = new Map(), related = async () => ({ tracks: [] }), library, scope = 'a'.repeat(64)) {
  const opened = [];
  const searches = [];
  const audio = {
    reset() { this.paused = true; }, open(_, __, track) { opened.push(track.urn); },
    play() { this.paused = false; }, controls() {},
  };
  const app = runInNewContext(source + `
    showPlayingTrack = updatePlayButton = () => {};
    setWaveProfile(scope);
    ({
      playback, playbackOrder, playAt, advancePlayback, stopPlayback, canRecommend, recommendationKey, setTrackHidden,
      addWaveSeed, collectWaveBatch, startWave, prepareWave, discardPreparedWave, setWaveProfile, readWaveHistory, songKey,
      updateWaveSettings, waveFit, newWave, orderWaveBatch,
      get settings() {return waveSettings;},
      get prepared() {return preparedWave;},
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
    normalizeTrack: t => t, isFullTrack: t => t.playable && t.access === 'playable',
    scope, loadProfile() {},
    libraryPage: library || (async section => section === 'likes' ? { tracks: [song(1), song(2)] } : { playlists: [] }),
    api: async (path, options) => {
      const { pathname, searchParams } = new URL(path, 'https://player.invalid/');
      if (pathname === '/api/stream') return { url: 'stream' };
      if (pathname === '/api/catalog') {
        searches.push({ ...Object.fromEntries(searchParams), ...options });
        return app.search(searchParams.get('q'));
      }
      assert.equal(pathname, '/api/related');
      return related(searchParams.get('urn'));
    },
  });
  return Object.assign(app, { audio, opened, searches, search: async () => ({ tracks: [] }) });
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

test('a first listen mixes local and international songs beyond the top results and refills from them', async () => {
  const sources = [];
  const p = player(new Map(), async urn => {
    sources.push(urn);
    return { tracks: [81, 82, 83, 84, 85, 86].map(song) };
  }, emptyLibrary);
  const local = /\p{Script=Cyrillic}/u;
  p.search = async q => ({
    tracks: Array.from({ length: 12 }, (_, i) => ({
      ...song((local.test(q) ? 10 : 30) + i),
      title: (local.test(q) ? 'Песня ' : 'Canción ') + i,
      plays: (i < 6 ? 1_000_000 : 100) - i,
    })),
  });
  await p.startWave();
  assert.equal(p.searches.length, 2);
  assert.equal(p.searches.filter(({ q }) => local.test(q)).length, 1);
  assert.ok(p.searches.every(s => s.kind === 'tracks' && s.background && s.signal === p.wave.controller.signal));
  assert.deepEqual(sources, []);
  const queue = p.wave.queue;
  assert.equal(queue.length, 12);
  assert.equal(queue.filter(track => track.plays < 1000).length, 8);
  for (let i = 1; i < queue.length; i++) assert.notEqual(local.test(queue[i].title), local.test(queue[i-1].title));
  assert.equal(p.playback.queue, queue);
  assert.equal(p.playback.index, 0);
  assert.deepEqual(p.opened, [queue[0].urn]);
  assert.equal(p.audio.paused, false);
  assert.equal(p.readWaveHistory().opener, p.songKey(queue[0]));
  await p.playAt(queue.length - 1);
  assert.ok(await p.advancePlayback());
  assert.deepEqual(sources, Array.from(queue.slice(0, 3), t => t.urn));
  assert.equal(p.playback.index, 12);
  assert.equal(p.opened.at(-1), queue[12].urn);
  assert.equal(p.searches.length, 2);
});

test('catalog warm-up shares two sequential reads with a quick click and filters both responses at commit', async () => {
  const saved = new Map();
  const p = player(saved, undefined, async section => {
    if (section === 'liked-playlists') throw Object.assign(Error('no access'), { status: 403 });
    return emptyLibrary();
  });
  let release;
  p.search = async () => {
    if (p.searches.length === 1) return new Promise(resolve => { release = resolve; });
    await p.hide(song(2));
    return { tracks: [song(1), { ...song(3), title: 'Track 1 (slowed)' }, song(4)] };
  };
  const pending = p.prepareWave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.searches.length, 1);
  assert.equal(p.prepareWave(), pending);
  const start = p.startWave();
  assert.deepEqual(p.opened, []);
  assert.equal(saved.size, 0);
  release({ tracks: [
    song(1), song(2), null, { ...song(5), access: 'preview' }, { ...song(6), playable: false },
    { ...song(7), private: true }, { ...song(8), urn: null }, { ...song(9), access: 'blocked' },
  ] });
  await start;
  assert.equal(p.searches.length, 2);
  assert.deepEqual(Array.from(p.wave.queue, t => t.urn).sort(), [song(1).urn, song(4).urn]);
  assert.deepEqual(p.opened, [p.wave.queue[0].urn]);
});

test('an empty library can finish warm-up silently and adopt the queue after feedback', async () => {
  const saved = new Map();
  const p = player(saved, undefined, emptyLibrary);
  p.search = async () => ({ tracks: [song(1), song(2), song(3), song(4)] });
  await p.prepareWave({ playlists: [] });
  assert.equal(p.searches.length, 2);
  assert.equal(saved.size, 0);
  assert.deepEqual(p.opened, []);
  const [first, second] = p.prepared.queue;
  await p.hide(first);
  await p.startWave();
  assert.equal(p.searches.length, 2);
  assert.deepEqual(p.opened, [second.urn]);
  assert.deepEqual(Array.from(p.readWaveHistory().songs), [p.songKey(second)]);
});

test('hiding the whole prepared selection leaves a retry message and does not replay a hidden track', async () => {
  const p = player(new Map(), undefined, section =>
    section === 'likes' ? { tracks: [song(8), { ...song(7), access: 'preview' }] } : emptyLibrary());
  await p.hide(song(8));
  p.search = async () => ({ tracks: [song(8), song(9)] });
  await p.prepareWave();
  assert.deepEqual(Array.from(p.prepared.queue, t => t.urn), [song(9).urn]);
  await p.hide(song(9));
  await p.startWave();
  assert.deepEqual(p.opened, []);
  assert.equal(p.searches.length, 2);
  assert.match(p.wave.message, /Обновите волну/);
  p.search = async () => ({ tracks: [song(9), song(10)] });
  await p.startWave();
  assert.deepEqual(p.opened, [song(10).urn]);
});

test('recent listening takes priority over catalog searches when there are no likes or playlists', async () => {
  const sources = [];
  const p = player(new Map(), async urn => {
    sources.push(urn);
    return { tracks: [song(4)] };
  }, emptyLibrary);
  await p.prepareWave({ playlists: [], recent: [song(3)] });
  await p.startWave();
  assert.deepEqual(sources, [song(3).urn]);
  assert.deepEqual(p.searches, []);
  assert.deepEqual(p.opened, [song(4).urn]);
});

test('a listener change cancels pending catalog work before the second search', async () => {
  const saved = new Map();
  const p = player(saved, undefined, emptyLibrary);
  let release;
  p.search = () => new Promise(resolve => { release = resolve; });
  const pending = p.prepareWave();
  await new Promise(resolve => setImmediate(resolve));
  p.setWaveProfile('c'.repeat(64));
  release({ tracks: [song(20)] });
  await pending;
  assert.ok(p.searches[0].signal.aborted);
  assert.equal(p.searches.length, 1);
  assert.equal(p.prepared, null);
  assert.equal(saved.size, 0);
  assert.deepEqual(p.opened, []);
});

test('catalog startup stops on authentication, quota or connection errors without a retry', async () => {
  for (const status of [401, 429, 504]) {
    for (const duringSearch of [false, true]) {
      const fail = async () => { throw Object.assign(Error('stop'), { status, connection: status === 504 }); };
      const p = player(new Map(), undefined, section =>
        !duringSearch && section === 'likes' ? fail() : emptyLibrary());
      p.search = fail;
      p.prepareWave();
      await p.startWave();
      assert.equal(p.searches.length, duringSearch ? 1 : 0);
      assert.deepEqual(p.opened, []);
      assert.equal(p.wave.message, 'stop');
    }
  }
});

test('unavailable catalog results never start a preview or request unrelated tracks', async () => {
  const p = player(new Map(), undefined, emptyLibrary);
  p.search = async () => ({ tracks: [{ ...song(1), access: 'preview' }] });
  await p.startWave();
  assert.equal(p.searches.length, 2);
  assert.deepEqual(p.opened, []);
  assert.match(p.wave.message, /полных треков/);
});

test('wave preparation never plays audio, changes a current queue or persists unheard tracks',async()=>{
  const saved=new Map(), calls=[], requested=[];
  const p=player(saved,async urn=>{
    requested.push(urn);
    return {tracks:[song(20),song(21),song(22),song(23)]};
  },async section=>{
    calls.push(section);
    assert.equal(section,'likes');
    return {tracks:[song(1),song(2),song(3)]};
  });
  const original=[song(80),song(81)];
  p.queue(original,0,'manual');
  const pending=p.prepareWave({playlists:[]});
  assert.equal(p.prepareWave(),pending);
  await pending;
  assert.equal(p.wave,null);
  assert.equal(p.playback.queue,original);
  assert.equal(p.opened.length,0);
  assert.equal(saved.size,0);
  assert.equal(requested.length,2);
  assert.ok(p.prepared.queue.length>1);
  const hidden=p.prepared.queue[0];
  await p.hide(hidden);
  await p.startWave();
  assert.equal(p.prepared,null);
  assert.deepEqual(calls,['likes']);
  assert.equal(requested.length,2);
  assert.equal(p.opened.length,1);
  assert.ok(!p.wave.queue.some(item=>item.urn===hidden.urn));
  assert.ok(p.readWaveHistory().songs.length>0);
});

test('switching listeners cancels a warm-up and a stale reply cannot start playback',async()=>{
  let release;
  const p=player(new Map(),async()=>({tracks:[song(20)]}),async section=>section==='likes' ?
    new Promise(resolve=>{release=resolve;}):{playlists:[]});
  const pending=p.prepareWave();
  const session=p.prepared;
  p.setWaveProfile('c'.repeat(64));
  release({tracks:[song(1)]});
  await pending;
  assert.ok(session.controller.signal.aborted);
  assert.equal(p.prepared,null);
  assert.equal(p.opened.length,0);
  assert.equal(p.readWaveHistory().songs.length,0);
});

test('clicking play during prefetch adopts the same pending batch once',async()=>{
  let release,count=0;
  const p=player(new Map(),async()=>({tracks:[song(21),song(22)]}),async section=>{
    if(section!=='likes') return {playlists:[]};
    count++;
    return new Promise(resolve=>{release=resolve;});
  });
  p.prepareWave();
  const first=p.startWave();
  assert.equal(p.opened.length,0);
  release({tracks:[song(1)]});
  await first;
  assert.equal(count,1);
  assert.equal(p.opened.length,1);
});

test('preparation starts with likes immediately and reuses an in-flight shelf request',async()=>{
  const calls=[];
  let release;
  const home={playlists:[],loading:true,initialPlaylists:new Promise(r=>{release=r;})};
  const p=player(new Map(),async()=>({tracks:[song(20)]}),async (section,signal,urn)=>{
    calls.push([section,urn]);
    return {tracks:[song(section==='likes'?1:2)]};
  });
  const pending=p.prepareWave(home);
  assert.deepEqual(calls,[['likes',undefined]]);
  home.playlists.push({section:'playlists',urn:'soundcloud:playlists:10',count:3});
  home.loading=false;
  release();
  await pending;
  assert.deepEqual(calls,[['likes',undefined],['playlist','soundcloud:playlists:10']]);
  assert.equal(p.opened.length,0);
  await p.startWave();
  assert.equal(p.opened[0],song(20).urn);
});

test('discarded previews do not advance the listener’s rotating likes cursor',async()=>{
  const cursors=[];
  const p=player(new Map(),async()=>({tracks:[song(52)]}),async (section,signal,urn,after)=>{
    if(section!=='likes') return {playlists:[]};
    cursors.push(after?.value);
    return {tracks:[song(after?2:1)],next:{key:'offset',value:after?'60':'30'}};
  });
  await p.prepareWave();
  p.discardPreparedWave();
  await p.prepareWave();
  await p.startWave();
  await p.startWave();
  assert.deepEqual(cursors,[undefined,'30',undefined,'30',undefined,'60']);
});

test('a quick click continues past two empty preview sources but never retries a rate limit',async()=>{
  for (const limited of [false,true]) {
    let queries=0;
    const p=player(new Map(),async()=>{
      queries++;
      if(limited) throw Object.assign(new Error('limit'),{status:429});
      return {tracks:queries<3?[]:[song(31)]};
    },async section=>section==='likes'?{tracks:[song(1),song(2),song(3)]}:{playlists:[]});
    p.prepareWave();
    await p.startWave();
    assert.equal(queries,limited?1:3);
    assert.equal(p.opened.length,limited?0:1);
    if(limited) assert.equal(p.wave.message,'limit');
  }
});

test('wave settings follow the confirmed listener, are whitelisted and do not interrupt a queue', async()=>{
  const storage=new Map();
  const p=player(storage);
  p.queue([song(51),song(52)],0);
  const old=p.playback.queue;
  p.updateWaveSettings({mood:'calm',genre:'indie',discoveries:true});
  assert.equal(p.playback.queue,old);
  assert.equal(p.playback.index,0);
  assert.equal(p.opened.length,0);
  const other='b'.repeat(64);
  p.setWaveProfile(other);
  assert.equal(p.settings.mood,'mine');
  assert.equal(p.settings.genre,'all');
  assert.equal(p.settings.discoveries,false);
  p.updateWaveSettings({genre:'__proto__',mood:'constructor',discoveries:'true'});
  assert.equal(p.settings.mood,'mine');
  assert.equal(p.settings.genre,'all');
  assert.equal(p.settings.discoveries,false);
  const again=player(storage);
  assert.equal(again.settings.mood,'calm');
  assert.equal(again.settings.genre,'indie');
  assert.ok(again.settings.discoveries);
  const early=player(storage,undefined,undefined,'');
  early.updateWaveSettings({mood:'blue'});
  assert.equal(storage.has('soundwave.wave.v1.'),false);
  early.setWaveProfile(other);
  assert.equal(player(storage,undefined,undefined,other).settings.mood,'blue');
});

test('mood + genre follow related releases and never include a wrong genre, preview or hidden track', async()=>{
  const pool = [
    {...song(10),genre:'rock',bpm:92},
    {...song(11),genre:'rock',bpm:134}, {...song(12),genre:'ambient',bpm:150},
    {...song(13),genre:'Rock',tags:'workout'}, {...song(14),genre:'рок',tags:'драйв'},
    {...song(15),genre:'rock',bpm:141,access:'preview'}, {...song(16),genre:'rock',bpm:136},
  ];
  const p=player(undefined,async()=>({tracks:pool}));
  p.setTrackHidden(song(16).urn,true);
  p.updateWaveSettings({mood:'energy',genre:'rock'});
  await p.prepareWave();
  assert.equal(p.opened.length,0);
  assert.equal(p.searches.length,1);
  assert.match(p.searches[0].q,/русский рок/);
  assert.ok(p.searches[0].background);
  await p.startWave();
  assert.ok(p.wave.queue.length>=2);
  assert.ok(p.wave.queue.every(t=>[11,13,14].some(i=>t.urn===song(i).urn)));
  assert.equal(p.opened.length,1);
});

test('cold start uses the chosen style in both searches, skips conflicting genres and keeps the filters on refill', async()=>{
  const p=player(undefined,async()=>({tracks:[{...song(98),genre:'metal'}, {...song(67),genre:'Indie',tags:'study'}]}), emptyLibrary);
  p.updateWaveSettings({genre:'indie',mood:'focus',discoveries:true});
  p.search=q=>({tracks:[{...song(q.includes('indie')?38:39),genre:'indie',tags:'instrumental'},
    {...song(41),genre:'Metal',tags:'study'}, {...song(40),genre:'indie',private:true}]});
  await p.startWave();
  assert.equal(p.searches.length,2);
  assert.match(p.searches[0].q,/инди.*для работы/);
  assert.match(p.searches[1].q,/indie.*focus/);
  assert.equal(p.wave.queue.length,2);
  assert.ok(p.wave.queue.every(t=>[38,39].some(i=>t.urn===song(i).urn)));
  await p.collectWaveBatch(p.wave);
  assert.equal(p.wave.queue.at(-1).urn,song(67).urn);
  assert.ok(!p.wave.queue.some(t=>t.urn===song(98).urn));
});

test('changing settings cancels a stale warmup and discoveries promote less familiar artists', async()=>{
  let finish;
  const p=player(undefined,async()=>new Promise(resolve=>{finish=resolve}));
  const warming=p.prepareWave();
  await new Promise(resolve=>setImmediate(resolve));
  p.updateWaveSettings({genre:'rock',discoveries:true});
  finish({tracks:[song(140)]});
  await warming;
  assert.equal(p.prepared,null);
  assert.equal(p.opened.length,0);
  const session=p.newWave();
  session.knownArtists.add('artist 12');
  const batch=p.orderWaveBatch(session,[{...song(12),genre:'rock'},{...song(13),genre:'rock'}]);
  assert.equal(batch[0].urn,song(13).urn);
});


test('a tuned quick start uses the remaining search when the only seed and first vocabulary are empty', async () => {
  for (const status of [0,401,429]) {
    const p=player(undefined, async()=>({ tracks: [] }),
      async key => key==='likes' ? { tracks: [song(1)] } : { playlists: [] });
    p.updateWaveSettings({ genre: 'rock' });
    p.search = async q => {
      if (status) throw Object.assign(new Error('stop'),{status});
      return { tracks: q==='rock' ? [{...song(42), genre:'rock'}] : [] };
    };
    p.prepareWave();
    await p.startWave();
    assert.equal(p.searches.length, status ? 1 : 2);
    assert.deepEqual(p.opened, status ? [] : [song(42).urn]);
    if (status) assert.equal(p.wave.message,'stop');
  }
});
