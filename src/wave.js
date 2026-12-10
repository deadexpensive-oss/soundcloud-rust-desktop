'use strict';

let wave = null;

function showWave() {
  beginTask();
  view.name = 'wave';
  view.message = '';
  view.loading = false;
  render();
}

function stopWave() {
  if (!wave) return;
  wave.controller.abort();
  wave = null;
  if (view.name === 'wave') render();
}

function waveMessage() {
  if (!account.connected) return 'Подключите SoundCloud, чтобы собрать волну по вашей библиотеке.';
  if (wave?.busy && !wave.queue.length) return 'Ищем похожие треки в SoundCloud…';
  return wave?.message || '';
}

async function playlistSeeds(section, signal) {
  const { playlists } = await libraryPage(section, signal);
  for (const list of playlists.filter(item => item.count !== 0).slice(0, 3)) {
    signal.throwIfAborted();
    const data = await libraryPage('playlist', signal, list.urn).catch(error => {
      if (error.status === 404) return { tracks: [] };
      throw error;
    });
    if (data.tracks.length) return data.tracks;
  }
  return [];
}

async function startWave() {
  if (!account.connected) {
    showAccount();
    return;
  }
  stopPlayback();
  const session = {
    controller: new AbortController(), sources: [], seen: new Set(), queue: [], busy: true, message: '',
  };
  wave = session;
  playback.queue = session.queue;
  playback.fromAccount = true;
  const { signal } = session.controller;
  render(true);
  try {
    const [likes, own, saved] = await Promise.all([
      libraryPage('likes', signal).then(data => data.tracks),
      playlistSeeds('playlists', signal),
      playlistSeeds('liked-playlists', signal),
    ]);
    signal.throwIfAborted();
    const groups = [likes, own, saved].map(tracks => tracks.filter(track => track.urn));
    for (const track of groups.flat()) session.seen.add(track.urn);
    const seeds = new Set();
    for (let index = 0; index < 6; index++) {
      for (const group of groups) {
        if (group[index]) seeds.add(group[index].urn);
      }
    }
    session.sources = [...seeds].map(urn => ({ urn, next: null }));
    if (!session.sources.length) {
      session.message = 'Добавьте лайки или треки в плейлисты SoundCloud, чтобы собрать волну.';
      return;
    }
    session.busy = false;
    await advancePlayback();
  } catch (error) {
    if (!signal.aborted) session.message = error.message;
  } finally {
    if (!signal.aborted) {
      session.busy = false;
      if (view.name === 'wave') render(true);
    }
  }
}

async function extendWave(session) {
  if (session.busy) return;
  const { signal } = session.controller;
  session.busy = true;
  session.message = '';
  updateQueueButtons();
  const batches = [];
  try {
    let remaining = Math.min(session.sources.length, 3);
    while (session.sources.length && (remaining > 0 || !batches.length)) {
      remaining--;
      const source = session.sources[0];
      const query = new URLSearchParams({ urn: source.urn });
      if (source.next) query.set(source.next.key, source.next.value);
      const data = await api('/api/related?' + query, { signal });
      signal.throwIfAborted();
      session.sources.shift();
      if (data.next && data.next.value !== source.next?.value) {
        session.sources.push({ urn: source.urn, next: data.next });
      }
      const batch = [];
      for (const track of data.tracks.map(normalizeTrack).filter(isFullTrack)) {
        const key = track.urn || track.url;
        if (session.seen.has(key)) continue;
        session.seen.add(key);
        batch.push(track);
      }
      if (batch.length) batches.push(batch);
    }
    if (!batches.length) session.message = 'Похожие полные треки закончились.';
  } catch (error) {
    if (!signal.aborted) session.message = error.message;
  } finally {
    if (!signal.aborted) {
      const max = Math.max(0, ...batches.map(batch => batch.length));
      for (let index = 0; index < max; index++) {
        for (const batch of batches) {
          if (batch[index]) session.queue.push(batch[index]);
        }
      }
      session.busy = false;
      updateQueueButtons();
      if (view.name === 'wave') render(true);
      else if (session.message) playbackStatus(session.message);
    }
  }
}
