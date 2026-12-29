'use strict';

// The room code is a fragment. Messengers can preview the page without
// sending the code to its HTTP server or joining the room.
const roomPage = typeof document === 'undefined' ? '' :
  document.querySelector('meta[name="soundwave-rooms"]')?.content || '';
function listeningRoomLink(code) {
  if (!/^[A-Z0-9]{8}$/.test(code)) return '';
  return roomPage === 'https://deadexpensive-oss.github.io/soundcloud-rust-desktop/' ? roomPage+'#'+code : '';
}

// When the public page is offline or has not been deployed yet, an
// invitation code is still usable. Never send the actual code to the probe.
async function roomShareValue(code, link, request) {
  const url = link && listeningRoomLink(code);
  if (url) {
    try {
      if ((await request('rooms/invite')).available === true) return url;
    } catch { /* The local code works even when the page check failed. */ }
  }
  return code;
}

// Portable builds without a protocol handler can paste the code or link.
// Match the exact trusted origin and path. A paste never navigates or joins.
function listeningRoomCode(value) {
  if (typeof value !== 'string') return '';
  const raw=value.trim();
  const code=raw.slice(-8).toUpperCase();
  if (raw.length>8 && /^[a-z0-9]{8}$/i.test(raw.slice(-8)) &&
      listeningRoomLink(code)===raw.slice(0,-8)+code) return code;
  const match = /^(?:soundwave:\/\/room\/)?([a-z0-9]{8})$/i.exec(raw);
  return match ? match[1].toUpperCase() : '';
}

// One outstanding wait per room. The playback clock is derived from the server
// timestamp plus monotonic time since reception, never from a guest's wall clock.
function listeningRoom({ request, local, follow, render, closed, report, drift, clock = () => performance.now() }) {
  let room = null, user, received, serverTime;
  let generation = 0, publishing = false, dirty = false, lastSend = -Infinity;
  let publishTimer, retryTimer, failures = 0, lastFollow = '';
  const hosting = () => !!room && user === room.hostId;
  const following = () => !!room && !hosting();
  function position() {
    if (!room?.track) return 0;
    const age = serverTime - room.updatedAt + clock() - received;
    return (room.positionMs + (room.playing ? Math.max(0, age) : 0)) / 1000;
  }
  function stop(reason = '', keepPlaying = false) {
    const guest = following();
    ++generation;
    clearTimeout(publishTimer);
    clearTimeout(retryTimer);
    publishTimer = retryTimer = null;
    failures = 0;
    publishing = dirty = false;
    lastSend = -Infinity;
    lastFollow = '';
    room = null;
    closed(reason, guest && !keepPlaying);
  }
  function receive(data) {
    if (!data.room) return stop(data.reason==='removed'
      ? 'Тебя исключили из комнаты. Вернуться можно через минуту.' : 'Комната закрыта.');
    if (room && data.room.code !== room.code) return stop('Комната сменилась на другом устройстве.');
    if (room && data.room.revision < room.revision) return;
    const changed = room?.revision !== data.room.revision;
    room = data.room;
    received = clock();
    serverTime = data.serverTime;
    if (changed) render(room);
    if (!following()) return;
    const key = JSON.stringify([room.track?.urn, room.updatedAt, room.playing, room.positionMs]);
    const next = lastFollow !== key;
    lastFollow = key;
    follow(room, next);
  }
  function failure(error, gen) {
    if (gen !== generation) return true;
    if (['not_in_room', 'unauthorized', 'not_host'].includes(error.code)) {
      stop(error.code === 'unauthorized' ? 'Войдите в soundwave заново.' : 'Комната закрыта.');
      return true;
    }
    return false;
  }
  async function poll(gen) {
    if (gen !== generation || !room) return;
    const started = clock();
    try {
      const data = await request('rooms/current?after=' + room.revision);
      if (gen !== generation) return;
      if (failures) { report(''); if (hosting()) changed(); }
      failures = 0;
      receive(data);
      if (hosting() && !publishing && !dirty && drift?.(room, position())) changed();
      // A broken intermediary returning the same revision immediately must not spin.
      if (gen === generation) retryTimer = setTimeout(() => poll(gen), Math.max(0, 250 - (clock() - started)));
    } catch (error) {
      if (failure(error, gen)) return;
      if (++failures === 1) report('Связь с комнатой потеряна. Переподключаемся…');
      if (failures >= 7) { stop('Нет связи с комнатой. Подключитесь снова.'); return; }
      retryTimer = setTimeout(() => poll(gen), error.status === 429 ? 30000 : Math.min(15000, 1000 * 2 ** failures));
    }
  }
  function changed(delay = 70) {
    if (!hosting()) return;
    dirty = true;
    if (publishing) return;
    clearTimeout(publishTimer);
    publishTimer = setTimeout(publish, Math.max(delay, lastSend + 1050 - clock()));
  }
  async function publish() {
    if (!hosting() || !dirty || publishing) return;
    const gen = generation;
    publishing = true;
    dirty = false;
    let backoff = 70;
    try {
      const state = await local();
      if (gen !== generation || !state) return;
      lastSend = clock();
      const data = await request('rooms/sync', { ...state, revision: room.revision });
      if (gen === generation) receive(data);
    } catch (error) {
      if (failure(error, gen)) return;
      if (error.code === 'conflict' && error.data?.room) {
        receive(error.data);
      } else {
        report('Не удалось передать состояние трека. Повторяем…');
        backoff = error.status === 429 ? 30000 : 6000;
      }
      dirty = true;
    } finally {
      if (gen === generation) {
        publishing = false;
        if (dirty) changed(backoff);
      }
    }
  }
  async function changeRoom(code, send) {
    if (!room || room.code!==code) return;
    const gen=generation;
    try {
      const data=await send();
      if (gen!==generation) return;
      if (data.room===null) stop();
      else receive(data);
    } catch (error) {
      if (!failure(error,gen)) throw error;
    }
  }
  return {
    active: () => !!room, hosting, following, position, changed, stop, current: () => room,
    changeRoom,
    async setVisibility(visibility) {
      if (!hosting() || !['friends','private'].includes(visibility) || room.visibility === visibility) return;
      const {code}=room;
      await changeRoom(code,()=>request('rooms/visibility',{code,visibility}));
    },
    async kick(memberId) {
      if (!hosting() || !memberId || memberId===user || !room.members.some(m=>m.id===memberId)) return;
      const {code}=room;
      await changeRoom(code,()=>request('rooms/kick',{code,memberId}));
    },
    enter(data, id) {
      if (!data.room || room) return;
      user = id;
      const gen = ++generation;
      receive(data);
      if (hosting()) changed(0);
      poll(gen);
    },
  };
}

if (typeof module !== 'undefined') module.exports = { listeningRoom, listeningRoomCode };
