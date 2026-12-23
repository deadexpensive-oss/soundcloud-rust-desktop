import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/rooms.js', import.meta.url), 'utf8');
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
