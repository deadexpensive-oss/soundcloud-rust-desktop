import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/rooms.js', import.meta.url), 'utf8');
const page = 'https://deadexpensive-oss.github.io/soundcloud-rust-desktop/';
test('room invitations are clickable, exact-host HTTPS fragments and still work as manual codes', () => {
  const {parse,link} = runInNewContext(source + '\n({parse:listeningRoomCode,link:listeningRoomLink})',
    {document:{querySelector:()=>({content:page})}});
  const id='AB23XY67', url=link(id);
  assert.equal(url,page+'#'+id);
  assert.equal(new URL(url).pathname,'/soundcloud-rust-desktop/');
  assert.equal(new URL(url).hostname,'deadexpensive-oss.github.io');
  assert.equal(new URL(url).search,'');
  for (const text of [url,url+'\n',page+'#ab23xy67',id,'soundwave://room/'+id]) assert.equal(parse(text),id);
  for (const text of [url+'!',url+'#',page+'?'+id,url.replace('https','http'),url.replace('github.io','other.test'),
    url.replace('desktop/','desktop/../'),url.replace('github.io','github.io@example.com'),url+'?x=1']) assert.equal(parse(text),'');
  assert.equal(link("bad?code"),'');
  const unsafe=runInNewContext(source+'\nlisteningRoomLink',{document:{querySelector:()=>({content:'https://192.0.2.1/room'})}});
  assert.equal(unsafe(id),'');
  const fallback=runInNewContext(source+'\nlisteningRoomLink');
  assert.equal(fallback(id),'');
});

test('copy probes only the public invite page, falling back to the code if unavailable',async()=>{
  const share=runInNewContext(source+'\nroomShareValue',{document:{querySelector:()=>({content:page})}});
  const id='AC47LS11', probes=[];
  const request=async (...args)=>{probes.push(args);return {available:true};};
  assert.equal(await share(id,false,request),id);
  assert.deepEqual(probes,[]);
  assert.equal(await share(id,true,request),page+'#'+id);
  assert.deepEqual(probes,[['rooms/invite']]);
  for (const failed of [async()=>({available:false}),async()=>({available:'yes'}),async()=>{throw Error();}]) {
    assert.equal(await share(id,true,failed),id);
  }
  const portable=runInNewContext(source+'\nroomShareValue');
  assert.equal(await portable(id,true,request),id);
  assert.equal(probes.length,1);
});

test('landing page offers only explicit app launch or copying, without leaking the room code',async()=>{
  const code=readFileSync(new URL('../room-invite/room.js',import.meta.url),'utf8');
  const html=readFileSync(new URL('../room-invite/index.html',import.meta.url),'utf8');
  assert.match(html,/name="soundwave-invite" content="1"/);
  assert.match(html,/connect-src 'none'/);
  assert.doesNotMatch(code+html,/\b\d{1,3}(?:\.\d{1,3}){3}\b|fetch\(|XMLHttpRequest|\.sendBeacon|localStorage/);
  const elements={}, copied=[], handlers={};
  const location={hash:'#ab23xy67'};
  const document={getElementById:id=>elements[id]??={focus(){},removeAttribute(name){delete this[name];}}};
  const history={replaceState:(_,__,value)=>{location.hash=value;}};
  runInNewContext(code,{document,location,history,window:{addEventListener:(name,fn)=>handlers[name]=fn},
    navigator:{clipboard:{writeText:async value=>copied.push(value)}}});
  assert.equal(elements.open.href,'soundwave://room/AB23XY67');
  assert.equal(elements.invite.hidden,false);
  assert.equal(copied.length,0);
  await elements.copy.onclick();
  assert.deepEqual(copied,['AB23XY67']);
  await elements.share.onclick();
  assert.equal(copied.at(-1),page+'#AB23XY67');
  for(const hash of ['','#https://other.invalid','#ab23xy67?redirect=x','#<script>','#ab23xy67&x=1']) {
    location.hash=hash;
    handlers.hashchange();
    assert.equal(elements.invite.hidden,true);
    assert.equal(elements.open.href,undefined);
  }
  elements.entry.value='https://untrusted.example/#AB23XY67';
  await elements.make.onsubmit({preventDefault(){}});
  assert.equal(copied.length,2);
  for(const raw of ['soundwave://room/ab23xy67',' AB23XY67 ',page+'#AB23XY67']) {
    location.hash=''; handlers.hashchange();
    elements.entry.value=raw;
    await elements.make.onsubmit({preventDefault(){}});
    assert.equal(copied.at(-1),page+'#AB23XY67');
    assert.equal(elements.open.href,'soundwave://room/AB23XY67');
  }
  assert.equal(copied.length,5);
});

test('portable invite accepts a code or exact room link without ever opening the link', () => {
  const parse = runInNewContext(source + '\nlisteningRoomCode');
  for (const value of ['ab23xy67', ' AB23XY67 ', 'soundwave://room/ab23xy67', 'SOUNDWAVE://ROOM/AB23XY67\n']) {
    assert.equal(parse(value), 'AB23XY67');
  }
  for (const value of [null, 'ab23xy678', 'soundwave://room/', 'https://example.com/AB23XY67',
    'soundwave://room/AB23XY67?token=x', 'soundwave://room/AB23XY67#foo', 'soundwave://room/AB23XY67/other',
    'abcdefghijklmnopqrstuvwx', 'аБ23XY67']) assert.equal(parse(value), '');
});
const track = { urn: 'soundcloud:tracks:1', artist: 'Artist', title: 'Song' };
const song = { track, positionMs: 3500, playing: true };
const snapshot = (revision, state = {}, serverTime = 100_000) => ({
  serverTime,
  room: { code: 'ABCDEFGH', hostId: 'host', revision, updatedAt: 98_500, ...song, ...state },
});
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

// Each request is completed explicitly, so the test can reorder a long poll,
// a host update and a room change. No real network or wall-clock sleeps.
function fixture({ local = () => song, drift } = {}) {
  let now = 0, serial = 0;
  const timers = new Map(), polls = [], sends = [], views = [], follows = [], closures = [], notices = [];
  const listeningRoom = runInNewContext(source + '\nlisteningRoom', {
    setTimeout(fn, delay) {
      timers.set(++serial, { fn, at: now + delay });
      return serial;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  async function advance(ms = 0) {
    const target = now + ms;
    await flush();
    for (let count = 0; ; count++) {
      const first = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first || first[1].at > target) break;
      assert.ok(count < 100, 'timer loop did not yield');
      const [id, timer] = first;
      now = timer.at;
      timers.delete(id);
      timer.fn();
      await flush();
    }
    now = target;
  }
  const room = listeningRoom({
    clock: () => now, local, drift,
    request(path, data) {
      const flight = { ...deferred(), path, data };
      (path === 'rooms/sync' ? sends : polls).push(flight);
      return flight.promise;
    },
    follow: (state, changed) => follows.push([state.revision, changed]),
    render: state => views.push(state.revision),
    closed: (reason, pause) => closures.push({ reason, pause }),
    report: text => notices.push(text),
  });
  return { room, advance, polls, sends, views, follows, closures, notices, timers };
}

test('guest clock uses server age and elapsed local time, freezes on pause and ignores membership-only updates', async () => {
  const { room, advance, polls, sends, views, follows } = fixture();
  room.enter(snapshot(1), 'guest');
  assert.ok(room.active() && room.following() && !room.hosting());
  assert.equal(room.position(), 5);
  room.changed();
  await advance(2000);
  assert.equal(room.position(), 7);
  assert.equal(polls.length, 1);
  assert.equal(polls[0].path, 'rooms/current?after=1');
  polls[0].resolve(snapshot(2, {}, 102_000));
  await advance();
  assert.equal(room.position(), 7);
  polls[1].resolve(snapshot(3, { playing: false, positionMs: 8500 }, 102_000));
  await advance(5000);
  assert.equal(room.position(), 8.5);
  polls[2].resolve(snapshot(4, { updatedAt: 107_000, positionMs: 1000 }, 107_000));
  await advance(500);
  assert.equal(room.position(), 1.5);
  assert.deepEqual(follows, [[1, true], [2, false], [3, true], [4, true]]);
  assert.deepEqual(views, [1, 2, 3, 4]);
  assert.equal(sends.length, 0);
});

test('room actions ignore guests and stale replies after switching rooms',async()=>{
  const {room,polls,closures}=fixture();
  const members=[{id:'host'},{id:'guest'},{id:'listener'}];
  room.enter(snapshot(1,{members}),'guest');
  await room.kick('listener');
  assert.equal(polls.length,1);
  polls[0].resolve({room:null,reason:'removed'});
  await flush();
  assert.equal(room.active(),false);
  assert.match(closures[0].reason,/исключили/);
  assert.equal(closures[0].pause,true);
  room.enter(snapshot(2,{members}),'host');
  await room.kick('host');
  await room.kick('absent');
  assert.equal(polls.length,2);
  const late=room.kick('guest');
  assert.equal(polls[2].path,'rooms/kick');
  assert.deepEqual({...polls[2].data},{code:'ABCDEFGH',memberId:'guest'});
  room.stop();
  room.enter(snapshot(3,{members,code:'JKLMNPRT'}),'host');
  polls[2].resolve(snapshot(4,{members:members.slice(0,1)}));
  await late;
  assert.equal(room.current().code,'JKLMNPRT');
  assert.equal(room.current().members.length,3);
  room.stop();
});

test('only the host can change visibility and outdated results cannot alter a new room or rewind playback',async()=>{
  const {room,polls,views}=fixture();
  room.enter(snapshot(1,{visibility:'private'}),'guest');
  await room.setVisibility('friends');
  assert.equal(polls.length,1);
  room.stop();
  room.enter(snapshot(2,{visibility:'private'}),'host');
  await room.setVisibility('public');
  await room.setVisibility('private');
  assert.equal(polls.length,2);
  const opened=room.setVisibility('friends');
  assert.equal(polls[2].path,'rooms/visibility');
  assert.deepEqual({...polls[2].data},{visibility:'friends',code:'ABCDEFGH'});
  polls[1].resolve(snapshot(4,{visibility:'friends',positionMs:5100}));
  await flush();
  polls[2].resolve(snapshot(3,{visibility:'friends'}));
  await opened;
  assert.equal(room.current().positionMs,5100);
  assert.deepEqual(views,[1,2,4]);
  const late=room.setVisibility('private');
  room.stop();
  room.enter(snapshot(5,{code:'JJJJKKKK',visibility:'friends'}),'host');
  polls[3].resolve(snapshot(6,{visibility:'private'}));
  await late;
  assert.equal(room.current().code,'JJJJKKKK');
  assert.equal(room.current().visibility,'friends');
});

test('host serializes rapid changes, retries 409 using fresh local state and ignores an older poll', async () => {
  let state = song;
  const { room, advance, polls, sends, views, follows } = fixture({ local: () => state });
  room.enter(snapshot(10), 'host');
  await advance();
  assert.ok(room.hosting() && !room.following());
  assert.equal(sends[0].data.revision, 10);
  for (let i = 0; i < 10; i++) room.changed();
  await advance(500);
  assert.equal(sends.length, 1);
  state = { ...song, playing: false, positionMs: 7000 };
  sends[0].reject({ status: 409, code: 'conflict', data: snapshot(12) });
  await advance(400);
  assert.equal(sends.length, 1);
  await advance(300);
  assert.equal(sends.length, 2);
  assert.deepEqual({ ...sends[1].data }, { ...state, revision: 12 });
  sends[1].resolve(snapshot(13, state));
  await advance();
  polls[0].resolve(snapshot(11));
  await advance(250);
  assert.equal(room.current().revision, 13);
  assert.equal(polls[1].path, 'rooms/current?after=13');
  assert.deepEqual(views, [10, 12, 13]);
  assert.equal(follows.length, 0);
});

test('leaving during a host lookup or a publish prevents old responses affecting a new room', async () => {
  for (const phase of ['lookup', 'publish']) {
    const lookup = deferred();
    const { room, polls, sends, advance, closures } = fixture({
      local: () => phase === 'lookup' ? lookup.promise : song,
    });
    room.enter(snapshot(10), 'host');
    await advance();
    room.changed();
    room.stop();
    room.enter(snapshot(1, { code: 'ZZZZZZZZ' }), 'guest');
    lookup.resolve(song);
    sends[0]?.reject({ status: 401, code: 'unauthorized' });
    polls[0].resolve({ room: null });
    await advance(90_000);
    assert.equal(sends.length, phase === 'lookup' ? 0 : 1);
    assert.equal(polls.length, 2);
    assert.equal(room.current().code, 'ZZZZZZZZ');
    assert.equal(room.following(), true);
    assert.deepEqual(closures, [{ reason: '', pause: false }]);
  }
});

test('normal guest exit pauses the shared track, choosing local music preserves it and cancels scheduled polls', async () => {
  for (const keep of [false, true]) {
    const { room, advance, polls, closures, timers } = fixture();
    room.enter(snapshot(1), 'guest');
    room.enter(snapshot(2), 'host');
    polls[0].resolve(snapshot(1));
    await advance(100);
    assert.equal(polls.length, 1);
    room.stop('', keep);
    await advance(60_000);
    assert.equal(room.active(), false);
    assert.equal(room.position(), 0);
    assert.equal(polls.length, 1);
    assert.equal(timers.size, 0);
    assert.deepEqual(closures, [{ reason: '', pause: !keep }]);
  }
});

test('closed, replaced or unauthorized room stops instead of following another code or looping', async () => {
  for (const response of [null, snapshot(2, { code: 'ZZZZZZZZ' }), 'unauthorized']) {
    const { room, advance, polls, closures, follows, timers } = fixture();
    room.enter(snapshot(1), 'guest');
    if (response === 'unauthorized') polls[0].reject({ status: 401, code: response });
    else polls[0].resolve(response || { room: null });
    await advance(60_000);
    assert.equal(room.active(), false);
    assert.equal(closures.length, 1);
    assert.equal(closures[0].pause, true);
    assert.equal(polls.length, 1);
    assert.equal(timers.size, 0);
    assert.deepEqual(follows, [[1, true]]);
  }
});

test('long poll honors rate limiting, clears warnings after reconnect and does not spin on instant replies', async () => {
  const { room, advance, polls, notices } = fixture();
  room.enter(snapshot(1), 'guest');
  polls[0].reject({ status: 429 });
  await advance(29_999);
  assert.equal(polls.length, 1);
  assert.ok(notices[0]);
  await advance(1);
  assert.equal(polls.length, 2);
  polls[1].resolve(snapshot(1, {}, 130_000));
  await advance(249);
  assert.equal(polls.length, 2);
  assert.equal(notices.at(-1), '');
  await advance(1);
  assert.equal(polls.length, 3);
  assert.equal(room.position(), 35.25);
});

test('host corrects clock drift once after a long poll and never echoes a pending publish', async () => {
  const checks = [];
  let state = song;
  const { room, advance, polls, sends } = fixture({
    local: () => state,
    drift(view, position) {
      checks.push([view.revision, position]);
      return state.playing !== view.playing;
    },
  });
  room.enter(snapshot(1), 'host');
  await advance();
  polls[0].resolve(snapshot(2));
  await advance(250);
  assert.deepEqual(checks, []);
  sends[0].resolve(snapshot(2));
  await advance(18_000);
  polls[1].resolve(snapshot(2, {}, 118_250));
  await advance(18_000);
  assert.deepEqual(checks, [[2, 23.25]]);
  assert.equal(sends.length, 1);
  state = { ...song, playing: false, positionMs: 41_250 };
  polls[2].resolve(snapshot(2, {}, 136_250));
  await advance(250);
  assert.deepEqual(checks[1], [2, 41.25]);
  assert.deepEqual({ ...sends[1].data }, { ...state, revision: 2 });
  sends[1].resolve(snapshot(3, state, 136_500));
  polls[3].resolve(snapshot(3, state, 136_500));
  await advance(2000);
  assert.equal(sends.length, 2);
});

test('a different room in a sync conflict closes the host session without retrying into that room', async () => {
  const { room, sends, polls, advance, closures } = fixture();
  room.enter(snapshot(5), 'host');
  await advance();
  sends[0].reject({ status: 409, code: 'conflict', data: snapshot(6, { code: 'ZZZZZZZZ' }) });
  await advance();
  polls[0].resolve(snapshot(5));
  await advance(90_000);
  assert.equal(closures.length, 1);
  assert.equal(closures[0].pause, false);
  assert.equal(room.active(), false);
  assert.equal(sends.length, 1);
  assert.equal(polls.length, 1);
});

test('repeated transport failures stop reconnecting and dispose the guest session', async () => {
  const { room, advance, polls, notices, closures, timers } = fixture();
  room.enter(snapshot(1), 'guest');
  for (let i = 0; i < 7; i++) {
    assert.equal(polls.length, i + 1);
    polls[i].reject({ status: 503 });
    await advance(16_000);
  }
  assert.equal(notices.length, 1);
  assert.equal(closures.length, 1);
  assert.equal(closures[0].pause, true);
  assert.equal(room.active(), false);
  assert.equal(timers.size, 0);
  assert.equal(polls.length, 7);
});
