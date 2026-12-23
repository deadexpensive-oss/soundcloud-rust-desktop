'use strict';

let wave = null;
const waveHistoryLimit = 240;
const seedHistoryLimit = 90;
let waveScope = '';
let waveHistory;
let likesCursor = null;
let hiddenTracks = new Set();
const pendingHidden = new Map();

// Only an authenticated /me result can select a namespace. A name can be
// changed or shared, and older unscoped history has no trustworthy owner.
function setWaveProfile(scope) {
  const next = /^[a-f0-9]{64}$/.test(scope) ? scope : '';
  if (next && next === waveScope) return;
  const pending = !waveScope && next ? [...pendingHidden] : [];
  pendingHidden.clear();
  waveScope = next;
  waveHistory = readWaveHistory();
  likesCursor = null;
  hiddenTracks = readHiddenTracks();
  for (const [key, hidden] of pending) setTrackHidden(key, hidden);
}

// Keep explicit choices separate from the rolling history. A song title alone
// would suppress unrelated tracks. Never persist a private link or its token.
function recommendationKey(track) {
  if (track.urn) return track.urn;
  if (track.private || !track.url) return null;
  const path = track.url.match(/^https:\/\/soundcloud\.com\/([\w-]+\/[\w-]+)\/?$/i);
  return path ? 'path:' + path[1] : null;
}

function readHiddenTracks() {
  if (!waveScope) return new Set();
  try {
    const saved = JSON.parse(localStorage.getItem('soundwave-hidden-tracks:' + waveScope) || '[]');
    if (Array.isArray(saved)) return new Set(saved.filter(key => typeof key === 'string'));
  } catch {}
  return new Set();
}

function canRecommend(track) {
  return Boolean(track) && !hiddenTracks.has(recommendationKey(track));
}

function setTrackHidden(key, hidden) {
  if (hidden) hiddenTracks.add(key);
  else hiddenTracks.delete(key);
  if (!waveScope) {
    pendingHidden.set(key, hidden);
    return false;
  }
  try {
    localStorage.setItem('soundwave-hidden-tracks:' + waveScope, JSON.stringify([...hiddenTracks]));
    return true;
  } catch {
    return false; // The filter stays active in memory even if storage is full.
  }
}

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

function readWaveHistory() {
  let saved;
  try {
    if (waveScope) saved = JSON.parse(localStorage.getItem('soundcloud-wave-history:' + waveScope) || 'null');
  } catch {}
  const recent = (values, max) => Array.isArray(values)
    ? values.slice(-max).filter(value => typeof value === 'string') : [];
  return {
    songs: recent(saved?.songs, waveHistoryLimit),
    seeds: recent(saved?.seeds, seedHistoryLimit),
    opener: typeof saved?.opener === 'string' ? saved.opener : '',
  };
}

function saveWaveHistory(session, tracks, opening) {
  const songs = new Set(tracks.filter(track => !track.private).map(songKey));
  const history = session.history;
  history.songs = [...history.songs.filter(song => !songs.has(song)), ...songs].slice(-waveHistoryLimit);
  if (opening && tracks.length && !tracks[0].private) history.opener = songKey(tracks[0]);
  if (!waveScope || session.scope !== waveScope) return;
  try {
    localStorage.setItem('soundcloud-wave-history:' + waveScope, JSON.stringify(history));
  } catch {
    // The current wave can still play when local storage is unavailable.
  }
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
  for (const list of shuffleItems(playlists.filter(item => item.count !== 0)).slice(0, 3)) {
    signal.throwIfAborted();
    const data = await libraryPage('playlist', signal, list.urn).catch(error => {
      if (error.status === 404) return { tracks: [] };
      throw error;
    });
    if (data.tracks.some(canRecommend)) return data.tracks;
  }
  return [];
}

async function likedSeeds(signal) {
  const first = await libraryPage('likes', signal);
  signal.throwIfAborted();
  if (!first.next) {
    likesCursor = null;
    return first.tracks;
  }
  // Keep the newest likes and rotate a single older page per start. Cursors
  // are short lived and stay in memory only for this account.
  const cursor = likesCursor || first.next;
  const more = await libraryPage('likes', signal, null, cursor).catch(error => {
    if (error.status === 401 || error.status === 429) throw error;
    return {};
  });
  signal.throwIfAborted();
  likesCursor = more.next || null;
  return first.tracks.concat(more.tracks || []);
}

function chooseWaveSeeds(session, groups) {
  const last = new Map(session.history.seeds.map((urn, i) => [urn, i]));
  const pool = [];
  const available = shuffleItems(groups.map(group => shuffleItems(group.map(normalizeTrack)
    .filter(track => track?.urn && canRecommend(track)))));
  const count = Math.max(0, ...available.map(group => group.length));
  for (let i = 0; i < count; i++) {
    for (const group of available) {
      const track = group[i];
      if (!track || session.seenUrns.has(track.urn)) continue;
      rememberWaveTrack(session, track);
      pool.push(track);
    }
  }
  // Stable sorting preserves the randomized interleaving among unused seeds.
  pool.sort((a, b) => (last.get(a.urn) ?? -1) - (last.get(b.urn) ?? -1));
  const artists = new Set();
  const deferred = [];
  for (const track of pool) {
    const key = artistKey(track);
    if (artists.has(key)) deferred.push(track);
    else {
      artists.add(key);
      addWaveSeed(session, track.urn, track.private);
    }
  }
  for (const track of deferred) addWaveSeed(session, track.urn, track.private);
}

async function startWave() {
  if (!account.connected) {
    showAccount();
    return;
  }
  const previous = playback.queue[playback.index];
  stopPlayback();
  const session = {
    controller: new AbortController(), sources: [], seeded: new Set(), seedIndex: 0,
    seenUrns: new Set(), seenSongs: new Set(), queue: [], refill: null, busy: true, message: '',
    history: null, recentSongs: new Set(),
  };
  wave = session;
  playback.queue = session.queue;
  playback.fromAccount = true;
  const { signal } = session.controller;
  render(true);
  try {
    if (!waveScope) await loadProfile();
    signal.throwIfAborted();
    session.scope = waveScope;
    session.history = waveHistory ||= readWaveHistory();
    session.recentSongs = new Set(session.history.songs);
    if (previous) session.recentSongs.add(songKey(previous));
    if (typeof overview !== 'undefined') {
      for (const track of overview?.recent || []) session.recentSongs.add(songKey(track));
    }
    const results = await Promise.allSettled([
      likedSeeds(signal),
      playlistSeeds('playlists', signal),
      playlistSeeds('liked-playlists', signal),
    ]);
    signal.throwIfAborted();
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
    const stop = errors.find(error => error.status === 401 || error.status === 429);
    if (stop) throw stop;
    chooseWaveSeeds(session, results.filter(r => r.status === 'fulfilled').map(r => r.value));
    if (!session.sources.length) {
      if (errors.length) throw errors[0];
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

function addWaveSeed(session, urn, isPrivate = false) {
  if (!urn || hiddenTracks.has(urn) || session.seeded.has(urn)) return;
  session.seeded.add(urn);
  session.sources.push({ urn, isPrivate, next: null, pages: new Set() });
}

function nextWaveSource(session) {
  while (session.sources.length && hiddenTracks.has(session.sources[0].urn)) session.sources.shift();
  while (!session.sources.length && session.seedIndex < session.queue.length) {
    const track = session.queue[session.seedIndex++];
    addWaveSeed(session, track.urn, track.private);
  }
  return session.sources[0];
}

function addWaveBatch(session, batches) {
  const ordered = [];
  const max = Math.max(0, ...batches.map(batch => batch.length));
  for (let index = 0; index < max; index++) {
    for (const batch of batches) {
      // Preferences can change while the other batches are in flight.
      if (canRecommend(batch[index])) ordered.push(batch[index]);
    }
  }

  const fresh = ordered.filter(track => !session.recentSongs.has(songKey(track)));
  const candidates = fresh.length ? fresh : ordered;
  if (!fresh.length) {
    const recency = new Map([...session.recentSongs].map((song, i) => [song, i]));
    candidates.sort((a, b) => recency.get(songKey(a)) - recency.get(songKey(b)));
  }
  const opening = session.queue.length === 0;
  if (opening && candidates.length > 1) {
    const previous = candidates.findIndex(track => songKey(track) === session.history.opener);
    if (previous >= 0) candidates.push(...candidates.splice(previous, 1));
  }

  const recentArtists = session.queue.slice(-3).map(artistKey);
  const artistCounts = new Map();
  const accepted = [];
  const limit = Math.min(14, Math.ceil(ordered.length / 2));
  while (candidates.length && accepted.length < limit) {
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
    accepted.push(track);
  }
  session.queue.push(...accepted);
  saveWaveHistory(session, accepted, opening);
}

function extendWave(session) {
  if (session.refill) return session.refill;
  if (session.busy || !canRefillWave(session)) return;
  session.refill = collectWaveBatch(session).finally(() => {
    session.refill = null;
    if (session.controller.signal.aborted) return;
    updateQueueButtons();
    if (view.name === 'wave') render(true);
    else if (session.message && audio.ended && playbackOrder().at(-1) === playback.queue[playback.index]) {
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
  let fresh = 0;
  let lastError;
  try {
    for (let request = 0; request < 6 && (request < 3 || fresh < 6); request++) {
      const source = nextWaveSource(session);
      if (!source) break;
      const query = new URLSearchParams({ urn: source.urn });
      if (source.next) query.set(source.next.key, source.next.value);
      let data;
      try {
        data = await api('/api/related?' + query, { signal });
      } catch (error) {
        if (signal.aborted || error.status === 401 || error.status === 429 || !error.status) throw error;
        lastError = error;
        session.sources.shift();
        continue;
      }
      signal.throwIfAborted();
      session.sources.shift();
      if (hiddenTracks.has(source.urn)) continue;
      if (!source.isPrivate && !source.next) {
        const seeds = session.history.seeds || [];
        session.history.seeds = [...seeds.filter(id => id !== source.urn), source.urn].slice(-seedHistoryLimit);
      }
      if (data.next) {
        const page = data.next.key + ':' + data.next.value;
        if (!source.pages.has(page)) {
          source.pages.add(page);
          source.next = data.next;
          session.sources.push(source);
        }
      }
      const batch = [];
      for (const track of data.tracks.map(normalizeTrack)) {
        if (!canRecommend(track) || !isFullTrack(track)) continue;
        const key = songKey(track);
        if (session.seenUrns.has(track.urn) || urns.has(track.urn)
          || session.seenSongs.has(key) || songKeys.has(key)) continue;
        if (track.urn) urns.add(track.urn);
        songKeys.add(key);
        if (!session.recentSongs.has(key)) fresh++;
        batch.push(track);
      }
      if (batch.length) batches.push(shuffleItems(batch));
    }
    if (!batches.length) session.message = lastError?.message || 'SoundCloud пока не нашёл новых полных треков для волны.';
  } catch (error) {
    if (!signal.aborted) session.message = error.message;
  } finally {
    if (!signal.aborted) addWaveBatch(session, batches);
  }
}
