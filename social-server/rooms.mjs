import {randomInt} from 'node:crypto';
import {exactFields, fail} from './common.mjs';

const idleMs = 120_000;
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function trackLabel(value) {
  return typeof value === 'string' && value.trim() !== '' && [...value].length <= 256
    && !/[\p{Cc}\p{Cs}]|:\/\/|secret_token=|[?&](?:signature|policy|key-pair-id)=/iu.test(value);
}

function playback(input) {
  exactFields(input, 'revision', 'track', 'positionMs', 'playing');
  const {revision, track, positionMs, playing} = input;
  if (!Number.isSafeInteger(revision) || revision < 0 || typeof playing !== 'boolean'
      || !Number.isSafeInteger(positionMs) || positionMs < 0 || positionMs > 604_800_000
      || (track === null && (playing || positionMs !== 0))) fail(400, 'invalid_request');
  if (track !== null) {
    exactFields(track, 'urn', 'title', 'artist');
    if (typeof track.urn !== 'string' || !/^soundcloud:tracks:[1-9]\d{0,19}$/.test(track.urn)
        || !trackLabel(track.title) || !trackLabel(track.artist)) fail(400, 'invalid_track');
  }
  return {track, playing, positionMs};
}

export function createRooms(now) {
  const rooms = new Map(), membership = new Map(), waiters = new Map();
  // Unique revisions also reject syncs still in flight after switching rooms.
  let revision = randomInt(1, 0x7fffffff);

  function view(userId) {
    const room = membership.get(userId);
    const serverTime = now();
    if (!room) return {room: null, serverTime};
    const {code, hostId, members, revision, track, playing, positionMs, updatedAt} = room;
    return {
      room: {
        code, hostId, revision, track, playing, positionMs, updatedAt,
        members: Array.from(members.values(), ({id, username, lifetime, vapeUntil, nameStyle}) => {
          if (!lifetime && vapeUntil <= serverTime) return {id,username};
          return nameStyle ? {id,username,vape:true,nameStyle} : {id,username,vape:true};
        }),
      },
      serverTime,
    };
  }

  function wake(id) {
    for (const resolve of waiters.get(id) ?? []) resolve();
  }

  function changed(room) {
    room.revision = ++revision;
    for (const id of room.members.keys()) wake(id);
  }

  function leave(id) {
    const room = membership.get(id);
    if (room?.hostId === id) {
      rooms.delete(room.code);
      for (const other of room.members.keys()) {
        membership.delete(other);
        wake(other);
      }
    } else if (room) {
      membership.delete(id);
      room.members.delete(id);
      changed(room);
      wake(id);
    }
    return view(id);
  }

  function expire() {
    const time = now(), cutoff = time - idleMs;
    for (const [id, room] of membership) {
      const person = room.members.get(id);
      if (person.seen <= cutoff) leave(id);
      else if (person.vapeUntil && person.vapeUntil <= time) updateBadge(id, 0);
    }
  }

  function updateBadge(id, until, lifetime) {
    const room = membership.get(id);
    const person = room?.members.get(id);
    if (!person || (person.lifetime && lifetime === undefined)) return;
    const permanent = lifetime === true;
    const end = permanent ? 0 : until;
    if (person.lifetime !== permanent || person.vapeUntil !== end) {
      person.lifetime = permanent;
      person.vapeUntil = end;
      changed(room);
    }
  }

  function updateName(id,nameStyle) {
    const room = membership.get(id);
    const person = room?.members.get(id);
    if (!person) return;
    person.nameStyle = nameStyle;
    changed(room);
  }

  function join({id, username, vape, vapeUntil = 0, nameStyle}, code) {
    const room = rooms.get(code);
    if (!room) fail(404, 'room_not_found');
    if (membership.has(id) && membership.get(id) !== room) fail(409, 'already_in_room');
    if (!room.members.has(id) && room.members.size >= 100) fail(409, 'room_full');
    if (!room.members.has(id)) {
      membership.set(id, room);
      const lifetime = vape?.lifetime === true;
      room.members.set(id, {id, username, nameStyle, lifetime, vapeUntil:lifetime ? 0 : vapeUntil, seen: now()});
      changed(room);
    } else {
      room.members.get(id).seen = now();
    }
    return view(id);
  }

  // A room is a temporary signup invitation only while its host is present.
  // Checking it must not join, refresh or disclose the room to an anonymous user.
  function invited(code) {
    const room = rooms.get(code);
    return !!room && room.members.size < 100
      && room.members.get(room.hostId).seen > now() - idleMs;
  }

  function create(user) {
    if (membership.has(user.id)) fail(409, 'already_in_room');
    if (rooms.size >= 1000) fail(503, 'busy');
    let code;
    do {
      code = Array.from({length: 8}, () => alphabet[randomInt(alphabet.length)]).join('');
    } while (rooms.has(code));
    rooms.set(code, {
      code, hostId: user.id, members: new Map(), updatedAt: now(),
      track: null, playing: false, positionMs: 0,
    });
    return join(user, code);
  }

  function sync(id, input) {
    const room = membership.get(id);
    if (!room) fail(409, 'not_in_room');
    if (room.hostId !== id) fail(403, 'not_host');
    const state = playback(input);
    if (room.revision !== input.revision) fail(409, 'conflict', view(id));
    const time = now();
    Object.assign(room, state, {updatedAt: time});
    room.members.get(id).seen = time;
    changed(room);
    return view(id);
  }

  function waitForChange(id, after, wait, response) {
    const room = membership.get(id);
    if (!room || response.destroyed) return;
    room.members.get(id).seen = now();
    if (room.revision !== after || wait === 0) return;
    const pending = waiters.get(id) ?? new Set();
    if (pending.size >= 2) fail(429, 'too_many_requests');
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        response.off('close', finish);
        pending.delete(finish);
        if (!pending.size) waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(finish, wait * 1000);
      waiters.set(id, pending);
      pending.add(finish);
      response.once('close', finish);
    });
  }

  return {create, join, leave, sync, view, waitForChange, wake, expire, invited, updateBadge, updateName};
}
