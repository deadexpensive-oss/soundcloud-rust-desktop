import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const scripts = ['playback', 'wave', 'explore', 'player'].map(file =>
  readFileSync(new URL('../src/' + file + '.js', import.meta.url), 'utf8'));
// Skip application startup. Exercise the real event handlers, paging, queue and
// normalization with synthetic SoundCloud responses and no network or WebView.
const playerSource = scripts.pop();
const source = scripts.concat(playerSource.slice(0, playerSource.lastIndexOf('discovery.init();')), [
  'render = discovery.reset = () => {};',
  'api = answer;',
  'account.connected = account.checked = catalogConfigured = true;',
  '({view, account, paging, discovery, runSearch, loadAccountSection, artistTrackTitle,',
  '  playback, playbackOrder, setPlaybackQueue, loadPlaylistQueue, updateQueueButtons,',
  '  enqueueTracks, advancePlayback, appendTracks, visibleTracks, $})',
].join('\n')).join('\n');

function player(respond) {
  const calls = [];
  const elements = new Map();
  function node() {
    return { append() {}, replaceChildren() {}, addEventListener() {}, setAttribute() {},
      classList: { toggle() {}, add() {}, remove() {} }, dataset: {} };
  }
  const document = {
    addEventListener() {}, createElement: node, querySelectorAll: () => [],
    documentElement: node(), body: node(),
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, node());
      return elements.get(selector);
    },
  };
  const result = runInNewContext(source, {
    document, window: { addEventListener() {}, scrollTo() {}, soundwaveAudio: { controls() {} } },
    IntersectionObserver: class { disconnect() {} observe() {} },
    URL, URLSearchParams, AbortController, setTimeout, clearTimeout, performance,
    stopObservingPlaylistCovers() {}, playlistGridSection: 'playlist-library',
    answer: async (target, options) => {
      const {pathname, searchParams} = new URL(target, 'https://player.invalid');
      const query = Object.fromEntries(searchParams);
      calls.push({path: pathname, ...query});
      return respond(query, options);
    },
  });
  return { ...result, calls };
}

const song = id => ({
  urn: 'soundcloud:tracks:' + id, title: 'Track ' + id, artist: 'Artist ' + id,
  url: 'https://soundcloud.com/artist/song-' + id, access: 'playable', playable: true,
});
const cursor = n => ({ key: 'offset', value: String(n) });
const playlist = id => ({ urn: 'soundcloud:playlists:' + id, count: 133, title: 'Playlist ' + id });
const ids = items => Array.from(items, item => item.urn);

test('a late response from Likes cannot replace a global search or supply its cursor', async () => {
  let release;
  const p = player(query => query.section === 'likes' ? new Promise(done => { release = done; })
    : { tracks: [song(73)], next: cursor(30) });
  p.view.name = 'account';
  const loading = p.loadAccountSection('likes');
  await p.runSearch('Дым & Свет');
  release({ tracks: [song(1)], next: cursor(50) });
  await loading;
  assert.equal(p.view.name, 'search');
  assert.deepEqual(ids(p.visibleTracks()), [song(73).urn]);
  assert.equal(p.view.next.value, '30');
  assert.deepEqual(p.calls.at(-1), { path: '/api/catalog', q: 'Дым & Свет', kind: 'tracks' });
});

test('typing, pressing Enter and switching result types never commits an outdated response', async () => {
  let release;
  const p = player(query => query.kind === 'tracks' ? new Promise(done => { release = done; })
    : { playlists: query.offset ? [playlist(2), playlist(3)] : [playlist(1), playlist(2)], next: cursor(30) });
  const typing = p.runSearch('P', false, 'tracks', true);
  const old = p.runSearch('Pl');
  await p.runSearch('Pl', false, 'playlists');
  release({ tracks: [song(50)] });
  await Promise.all([typing, old]);
  await p.runSearch('Pl', true);
  assert.equal(p.calls.length, 3);
  assert.equal(p.calls.at(-1).kind, 'playlists');
  assert.equal(p.calls.at(-1).offset, '30');
  assert.equal(p.visibleTracks().length, 0);
  assert.deepEqual(ids(p.view.searchPlaylists), [1,2,3].map(n => playlist(n).urn));
  assert.equal(p.view.next, null);
});

test('switching to a new view cancels pending search before a network request is made', async () => {
  const p = player(() => ({tracks: [song(3)]}));
  const typed = p.runSearch('Луна', false, 'tracks', true);
  p.view.name = 'account';
  await p.loadAccountSection('likes');
  await typed;
  assert.equal(p.view.name, 'account');
  assert.deepEqual(p.calls, [{path:'/api/library',section:'likes'}]);
});

test('subscriptions are fresh artists by default, while the separate feed contains songs', async () => {
  const artist = id => ({urn: 'soundcloud:users:' + id, name:'Artist ' + id});
  let external = [artist(1), artist(2)];
  const p = player(query => query.section === 'following' ? {artists:external} : {tracks:[song(100)]});
  p.view.name = 'account';
  await p.loadAccountSection('following');
  assert.deepEqual(ids(p.account.followings), ids(external));
  external = [artist(2), artist(3), artist(2), { urn:'not-a-user' }];
  await p.loadAccountSection('following');
  assert.deepEqual(ids(p.account.followings), [artist(2).urn, artist(3).urn]);
  p.account.followingMode = 'tracks';
  await p.loadAccountSection('following');
  assert.ok(p.calls.some(call => call.section === 'following-tracks'));
  assert.ok(p.calls.filter(call => call.kind === 'latest').length <= 3);
  assert.deepEqual(ids(p.visibleTracks()), [song(100).urn]);
});

test('artist rows strip only an identical artist credit, leaving the original title intact', () => {
  const p = player(() => ({}));
  for (const [artist,title,display] of [
    ['Платина', 'ПЛАТИНА — Новый трек', 'Новый трек'],
    ['J-ONY','J-ONY - B-Side - Part 2','B-Side - Part 2'],
    ['t-1','T-1–Песня','Песня'],
    ['Группа','Другой артист - Трек','Другой артист - Трек'],
    ['ONDA ANDAR','Тимати-Мне Наплевать','Тимати-Мне Наплевать'],
    ['A+B','A+B — ','A+B —'],
    ['A+B','A+B - Снег','Снег'],
  ]) {
    const track = {artist,title};
    assert.equal(p.artistTrackTitle(track), display);
    assert.equal(track.title, title);
  }
});

test('followings stop paging when SoundCloud ignores the offset', async () => {
  const artists = Array.from({length: 30}, (_, i) => ({
    urn: 'soundcloud:users:' + (i + 1), name: 'Artist ' + i,
  }));
  const p = player(q => ({artists, next: cursor(Number(q.offset || 0) + 30)}));
  p.view.name = 'account';
  await p.loadAccountSection('following');
  assert.equal(p.account.next.value, '30');
  await p.loadAccountSection('following', null, true);
  assert.equal(p.account.followings.length, 30);
  assert.equal(p.account.next, null);
});

test('shuffle skips unavailable pages and stops if the same tracks arrive with new cursors', async () => {
  const p = player(q => {
    if (Number(q.offset) > 230) throw Error('redundant request');
    return {
      tracks: q.offset === '30' ? [{...song(31), access:'preview'}] : [song(131),song(132)],
      next: cursor(Number(q.offset) + 100),
    };
  });
  p.setPlaybackQueue([song(1)], {urn:playlist(1).urn, next:cursor(30)});
  Object.assign(p.playback, {index:0,shuffle:true});
  await p.loadPlaylistQueue();
  assert.deepEqual(p.calls.map(c => c.offset), ['30','130','230']);
  assert.deepEqual(ids(p.playback.queue), [1,131,132].map(n => song(n).urn));
  assert.equal(p.playback.playlist, null);
});

test('shuffle fills all remaining pages, deduplicates, honors Play Next and preserves current and history', async () => {
  for (const publicSet of [true, false]) {
    const p = player(query => query.offset === '30' ? {
      tracks: [song(30), ...Array.from({ length: 100 }, (_, i) => song(31+i))], next: cursor(130),
    } : {
      tracks: [song(130), song(131), {...song(132),access:'preview'}, song(133)], next: cursor(130),
    });
    const tracks = Array.from({length: 30}, (_, i) => song(i + 1));
    p.setPlaybackQueue(tracks, {publicSet, urn: playlist(1).urn, next:cursor(30)});
    Object.assign(p.playback, {index: 4, shuffle:true, shuffledQueue:tracks, shuffledOrder:tracks.slice()});
    p.enqueueTracks([song(508)]);
    const pending = p.loadPlaylistQueue();
    assert.equal(p.loadPlaylistQueue(), pending);
    await pending;
    const order = p.playbackOrder();
    assert.equal(p.calls.length, 2);
    assert.equal(p.calls[0].path, publicSet ? '/api/explore' : '/api/library');
    assert.deepEqual(p.calls.map(c => c.offset), ['30','130']);
    assert.equal(p.playback.playlist, null);
    assert.equal(p.playback.index, 4);
    assert.deepEqual(ids(order.slice(0, 6)), [1,2,3,4,5,508].map(n => song(n).urn));
    assert.equal(order.length, 133);
    assert.equal(new Set(ids(order)).size, 133);
    assert.ok(ids(order).includes(song(133).urn));
    assert.ok(!ids(order).includes(song(132).urn));
    p.playback.shuffle = false;
    assert.equal(p.playbackOrder().at(-1).urn, song(133).urn);
  }
});

test('a late playlist page cannot overwrite another queue or pull the next page after cancellation', async () => {
  let reply, signal;
  const p = player((query, options) => {
    signal = options.signal;
    return new Promise(resolve => {reply = resolve;});
  });
  p.setPlaybackQueue([song(19)], {urn:playlist(9).urn, next:cursor(30)});
  Object.assign(p.playback, {index:0,shuffle:true});
  const loading = p.loadPlaylistQueue();
  p.setPlaybackQueue([song(44)]);
  assert.ok(signal.aborted);
  reply({tracks:[song(35)],next:cursor(60)});
  await loading;
  assert.deepEqual(ids(p.playback.queue), [song(44).urn]);
  assert.equal(p.calls.length, 1);
});

test('normal playback only fetches upcoming metadata near the end and retries are bounded', async () => {
  const p = player(() => { throw Object.assign(Error('quota'), {status:429}); });
  p.setPlaybackQueue([1,2,3,4,5,6].map(song), {urn:playlist(9).urn, next:cursor(30)});
  p.playback.index = 0;
  p.updateQueueButtons();
  assert.equal(p.calls.length, 0);
  p.playback.index = 5;
  p.updateQueueButtons();
  await p.playback.playlist.pending;
  p.updateQueueButtons();
  assert.equal(p.calls.length, 1);
  assert.equal(p.playback.playlist.error, 'quota');
  assert.equal(p.playback.queue.length, 6);
});

test('new releases retain several uploads per followed artist, merge identical URNs and sort by release date', async () => {
  const artist = id => ({urn:'soundcloud:users:'+id,name:'Musician '+id});
  const t=(id,owner)=>({...song(id),artistInfo:artist(owner),date:'2026/12/'+('0'+id).slice(-2)+' 10:11:12 +0000'});
  const p=player(q=>{
    if(q.section==='following')return {artists:[1,2,3,4,5].map(artist)};
    if(q.section==='following-tracks')return q.offset ? {tracks:[t(8,2),t(3,1),t(1,2)]}
      : {tracks:[t(4,1),t(8,2)],next:cursor(30)};
    assert.equal(q.kind,'latest');
    const owner=Number(q.urn.split(':').at(-1));
    return {tracks:[{...t(26,owner),access:'preview'},{...t(25,owner),private:true},t(24,18),
      ...({1:[4,3,2],2:[8,7,6],3:[12,11,10]})[owner].map(i=>t(i,owner))]};
  });
  p.view.name='account';
  await p.loadAccountSection('following');
  p.account.followingMode='tracks';
  await p.loadAccountSection('following');
  assert.deepEqual(ids(p.visibleTracks()),[12,11,10,8,7,6,4,3,2].map(n=>song(n).urn));
  assert.equal(p.calls.filter(c=>c.kind==='latest').length,3);
  await p.loadAccountSection('following',null,true);
  assert.equal(p.calls.filter(c=>c.kind==='latest').length,3);
  assert.deepEqual(ids(p.visibleTracks()),[12,11,10,8,7,6,4,3,2,1].map(n=>song(n).urn));
});

test('release top-up stops on quota, preserves the feed and never queries the entire list', async()=>{
  const owners=Array.from({length:30},(_,i)=>({urn:'soundcloud:users:'+(i+1),name:'Melody '+i}));
  const p=player(q=>{
    if(q.section==='following')return {artists:owners};
    if(q.section==='following-tracks')return {tracks:[{...song(18),artistInfo:owners[0]}]};
    throw Object.assign(new Error('Quota'),{status:429});
  });
  p.view.name='account';
  await p.loadAccountSection('following');
  p.account.followingMode='tracks';
  await p.loadAccountSection('following');
  assert.equal(p.calls.length,3);
  assert.deepEqual(ids(p.visibleTracks()),[song(18).urn]);
});

test('late artist releases cannot replace a different library page',async()=>{
  let reply;
  const p=player(q=>{
    if(q.kind==='latest')return new Promise(done=>{reply=done});
    if(q.section==='likes')return {tracks:[song(9)]};
    return {tracks:[{...song(1),artistInfo:{urn:'soundcloud:users:9',name:'Sound'}}]};
  });
  p.view.name='account';p.account.followingMode='tracks';
  const fetch=p.loadAccountSection('following');
  await new Promise(done=>setImmediate(done));
  await p.loadAccountSection('likes');
  reply({tracks:[song(2)]});
  await fetch;
  assert.equal(p.account.section,'likes');
  assert.deepEqual(ids(p.visibleTracks()),[song(9).urn]);
});
