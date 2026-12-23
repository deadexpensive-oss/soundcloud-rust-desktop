'use strict';

// Portable Windows builds don't register a URL handler. Accept either form
// the host can copy, without opening a browser or joining on paste.
function listeningRoomCode(value) {
  const match = /^(?:soundwave:\/\/room\/)?([a-z0-9]{8})$/i.exec(String(value ?? '').trim());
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
    if (!data.room) return stop('Ведущий закрыл комнату.');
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
  return {
    active: () => !!room, hosting, following, position, changed, stop, current: () => room,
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
