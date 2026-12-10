'use strict';

let wave = null;
const versionLabel = /\b(?:remix|rework|remaster(?:ed)?|edit|(?:sped|speed)[ -]?up|slowed|reverb|nightcore|cover|instrumental|acoustic|live|demo|mashup|lyrics?|official (?:audio|video)|(?:original|extended) mix|feat|ft)\b|ремикс|перезалив|спид[ -]?ап|замедленн|ускоренн/iu;
const trailingVersion = /\s+(?:sped[ -]?up|speed[ -]?up|slowed(?:\s*(?:\+|&|and)\s*reverb)?|nightcore|remix|remaster(?:ed)?|перезалив|спид[ -]?ап)$/iu;

function waveName(text) {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function songKey(track) {
  const title = track.title.normalize('NFKC')
    .replace(/[\[(]([^()[\]]+)[\])]/gu, (part, label) => versionLabel.test(label) ? '' : part)
    .replace(/\s+[-–—|]\s+([^-–—|]+)$/u, (part, label) => versionLabel.test(label) ? '' : part)
    .trim().replace(trailingVersion, '').trim();
  const parts = title.split(/\s+[-–—]\s+/u);
  const song = parts.length > 1 ? parts.slice(1).join(' ') : title;
  return waveName(song.replace(/(\p{N})(?=\p{L})|(\p{L})(?=\p{N})/gu, '$& ')) || waveName(track.title);
}

function artistKey(track) {
  return waveName(track.artist) || track.artistUrl || '';
}

function rememberWaveTrack(session, track) {
  if (track.urn) session.seenUrns.add(track.urn);
  session.seenSongs.add(songKey(track));
}

function canRefillWave(session) {
  return Boolean(session && (session.refill || session.sources.length || session.seedIndex < session.queue.length));
}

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
  if (wave?.refill) return 'Подбираем следующие треки…';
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
    controller: new AbortController(), sources: [], seeded: new Set(), seedIndex: 0,
    seenUrns: new Set(), seenSongs: new Set(), queue: [], refill: null, busy: true, message: '',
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
    const groups = [likes, own, saved].map(tracks => tracks.map(normalizeTrack).filter(track => track?.urn));
    for (const track of groups.flat()) rememberWaveTrack(session, track);
    const seedCount = Math.max(...groups.map(group => group.length));
    for (let index = 0; index < seedCount; index++) {
      for (const group of groups) {
        addWaveSeed(session, group[index]?.urn);
      }
    }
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

function addWaveSeed(session, urn) {
  if (!urn || session.seeded.has(urn)) return;
  session.seeded.add(urn);
  session.sources.push({ urn, next: null, pages: new Set() });
}

function nextWaveSource(session) {
  while (!session.sources.length && session.seedIndex < session.queue.length) {
    addWaveSeed(session, session.queue[session.seedIndex++].urn);
  }
  return session.sources[0];
}

function addWaveBatch(session, batches) {
  const candidates = [];
  const max = Math.max(0, ...batches.map(batch => batch.length));
  for (let index = 0; index < max; index++) {
    for (const batch of batches) {
      if (batch[index]) candidates.push(batch[index]);
    }
  }

  const recentArtists = session.queue.slice(-3).map(artistKey);
  const artistCounts = new Map();
  while (candidates.length) {
    const eligible = track => (artistCounts.get(artistKey(track)) || 0) < 2;
    let index = candidates.findIndex(track => eligible(track) && !recentArtists.includes(artistKey(track)));
    if (index < 0) index = candidates.findIndex(eligible);
    if (index < 0) break;
    const [track] = candidates.splice(index, 1);
    const artist = artistKey(track);
    artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
    recentArtists.push(artist);
    if (recentArtists.length > 3) recentArtists.shift();
    rememberWaveTrack(session, track);
    session.queue.push(track);
  }
}

function extendWave(session) {
  if (session.refill) return session.refill;
  if (session.busy || !canRefillWave(session)) return;
  session.refill = collectWaveBatch(session).finally(() => {
    session.refill = null;
    if (session.controller.signal.aborted) return;
    updateQueueButtons();
    if (view.name === 'wave') render(true);
    else if (session.message && playback.index + 1 >= session.queue.length && audio.ended) {
      playbackStatus(session.message);
    }
  });
  updateQueueButtons();
  if (view.name === 'wave') render(true);
  return session.refill;
}

async function collectWaveBatch(session) {
  const { signal } = session.controller;
  session.message = '';
  const batches = [];
  const songKeys = new Set();
  const urns = new Set();
  try {
    for (let request = 0; request < 3 || !batches.length; request++) {
      const source = nextWaveSource(session);
      if (!source) break;
      const query = new URLSearchParams({ urn: source.urn });
      if (source.next) query.set(source.next.key, source.next.value);
      const data = await api('/api/related?' + query, { signal });
      signal.throwIfAborted();
      session.sources.shift();
      if (data.next) {
        const page = data.next.key + ':' + data.next.value;
        if (!source.pages.has(page)) {
          source.pages.add(page);
          source.next = data.next;
          session.sources.push(source);
        }
      }
      const batch = [];
      for (const track of data.tracks.map(normalizeTrack).filter(isFullTrack)) {
        const key = songKey(track);
        if (session.seenUrns.has(track.urn) || urns.has(track.urn)
          || session.seenSongs.has(key) || songKeys.has(key)) continue;
        if (track.urn) urns.add(track.urn);
        songKeys.add(key);
        batch.push(track);
      }
      if (batch.length) batches.push(batch);
    }
    if (!batches.length) session.message = 'SoundCloud пока не нашёл новых полных треков для волны.';
  } catch (error) {
    if (!signal.aborted) session.message = error.message;
  } finally {
    if (!signal.aborted) addWaveBatch(session, batches);
  }
}
