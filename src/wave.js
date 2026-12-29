'use strict';

let wave = null;
let preparedWave = null;
let prepareTimer;
let retryPreparationAfter = 0;
const waveHistoryLimit = 240;
const seedHistoryLimit = 90;
let waveScope = '';
let waveHistory;
let likesCursor = null;
let hiddenTracks = new Set();
const pendingHidden = new Map();

// Only local presentation choices, never a query string supplied by the user.
// Labels are also used by the native screen. Catalog searches use the two
// fixed vocabularies, while related candidates are checked against metadata.
const waveMoods = {
  mine: { label: 'Для меня', search: ['', ''] },
  energy: { label: 'На подъёме', search: ['энергичная музыка', 'upbeat'], tags: /(?:^| )(?:energy|energetic|upbeat|workout|dance|club|rave|party|jump|hyperpop|phonk|drum and bass|dnb|драйв|танцевальная|вечеринка|бодрое|энергия)(?: |$)/u },
  calm: { label: 'Спокойствие', search: ['спокойная музыка', 'chill'], tags: /(?:^| )(?:calm|chill\w*|relax\w*|downtempo|ambient|acoustic|lo ?fi|soft|sleep|dreamy|эмбиент|спокойная|расслабление|чилл|акустика|закат)(?: |$)/u },
  blue: { label: 'Меланхолия', search: ['грустная музыка', 'melancholic sad'], tags: /(?:^| )(?:sad|sadness|blue|melanchol\w*|lonely|heartbreak|nostalgi\w*|emo|грусть|грустная|меланхолия|печаль|одиночество|тоска|ностальгия)(?: |$)/u },
  focus: { label: 'Фокус', search: ['для работы', 'instrumental focus'], tags: /(?:^| )(?:study|focus|instrumental|lo ?fi|beats|piano|ambient|minimal|classical|concentration|эмбиент|инструментал|без слов|пианино|для работы|для учебы)(?: |$)/u },
};

const waveStyles = {
  all: ['Все жанры', '', '', null],
  hiphop: ['Хип-хоп', 'русский рэп', 'hip hop', /hip ?hop|(?:^| )(?:rap|рэп|реп|trap|drill|хип ?хоп|трэп|дрилл)(?: |$)/u],
  pop: ['Поп', 'русский поп', 'pop', /(?:^| )(?:pop|synthpop|hyperpop|electropop|поп|попса|синтипоп)(?: |$)/u],
  trap: ['Трэп', 'трэп', 'trap', /(?:^| )(?:trap|трэп|треп)(?: |$)/u],
  rock: ['Рок', 'русский рок', 'rock', /(?:^| )(?:rock|punk|grunge|рок|панк|гранж)(?: |$)/u],
  indie: ['Инди', 'инди', 'indie', /indie|инди/u],
  electronic: ['Электроника', 'электронная музыка', 'electronic', /electro|edm|techno|dubstep|house|drum and bass|dnb|garage|trance|электро|техно|хаус|дабстеп/u],
  phonk: ['Фонк', 'фонк', 'phonk', /phonk|фонк/u],
  house: ['Хаус', 'хаус', 'house', /house|хаус/u],
  dnb: ['Драм-н-бейс', 'драм н бейс', 'drum and bass', /drum (?:n |and )?bass|dnb|драм (?:н )?б[еэ]йс/u],
  rnb: ['R&B', 'ритм энд блюз', 'r&b', /(?:^| )(?:r ?(?:n |and )?b|soul|ритм энд блюз|соул)(?: |$)/u],
  metal: ['Метал', 'метал', 'metal', /metal|метал/u],
  ambient: ['Эмбиент', 'эмбиент', 'ambient', /ambient|эмбиент|амбиент/u],
  lofi: ['Lo-fi', 'лоу фай', 'lofi', /lo ?fi|лоу? ?фай/u],
  jazz: ['Джаз', 'джаз', 'jazz', /jazz|джаз/u],
};

function safeWaveSettings(input) {
  const valid = (map, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(map,key);
  return {
    mood: valid(waveMoods, input?.mood) ? input.mood : 'mine',
    genre: valid(waveStyles, input?.genre) ? input.genre : 'all',
    discoveries: input?.discoveries === true,
  };
}
let waveSettings = safeWaveSettings(null);
let pendingWaveSettings = false;

function sameWaveSettings(a, b) {
  return !!a && a.mood === b.mood && a.genre === b.genre && a.discoveries === b.discoveries;
}

function saveWaveSettings() {
  pendingWaveSettings = !waveScope;
  if (!waveScope) return;
  try { localStorage.setItem('soundwave.wave.v1.' + waveScope, JSON.stringify(waveSettings)); } catch {}
}

function updateWaveSettings(patch) {
  const next = safeWaveSettings({ ...waveSettings, ...patch });
  if (sameWaveSettings(next, waveSettings)) return;
  waveSettings = next;
  saveWaveSettings();
  discardPreparedWave();
  retryPreparationAfter = 0;
  window.soundwaveWavePanel?.sync();
  // Picking several controls cannot cause a separate request for each click
  // or interrupt a song. A running queue keeps its own settings until Apply.
  if (!wave && waveScope && account.connected) {
    prepareTimer = setTimeout(() => {
      if (view.name === 'wave' || view.name === 'discover') prepareWave(typeof overview === 'undefined' ? null : overview);
    }, 550);
  }
}

function hasWaveFilter(settings) {
  return settings && (settings.genre !== 'all' || settings.mood !== 'mine');
}

function waveQueries(settings) {
  const mood = waveMoods[settings.mood], genre = waveStyles[settings.genre];
  return [0,1].map(i => [genre[1+i], mood.search[i]].filter(Boolean).join(' '));
}

// Treat missing data as unknown, not an automatic match. Explicit search
// results may lack tags. Never accept a conflicting known genre just because
// the search engine returned a song with a similar name.
function waveFit(track, settings, search = false) {
  if (!hasWaveFilter(settings)) return 0;
  const genre = waveStyles[settings.genre][3];
  const mood = waveMoods[settings.mood];
  const category = waveName(track.genre || '');
  const tags = waveName((track.tags || '') + ' ' + (track.title || ''));
  const meta = category + ' ' + tags;
  let points = 0;
  if (genre) {
    if (genre.test(category)) points += 6;
    else if (genre.test(tags)) points += 4;
    else if (!search || (category && category !== 'music' && category !== 'other')) return -1;
  }
  if (mood.tags) {
    const bpm = Number(track.bpm) || 0;
    if (mood.tags.test(meta)) points += 4;
    else if (settings.mood === 'energy' && bpm >= 118) points += 2;
    else if (settings.mood === 'calm' && bpm && bpm <= 96) points += 2;
    else if (!search || (settings.mood === 'calm' && bpm > 122)
      || (settings.mood === 'energy' && bpm && bpm < 90)) return -1;
  }
  return points;
}

function orderWaveBatch(session, tracks) {
  const choices = session.settings;
  const batch = choices?.discoveries ? mixByPlays(tracks) : shuffleItems(tracks);
  if (!choices || !hasWaveFilter(choices) && !choices.discoveries) return batch;
  const score = new Map(batch.map(t => [t, waveFit(t, choices, true) +
    (choices.discoveries && !session.knownArtists.has(artistKey(t)) && !t.liked ? 12 : 0)]));
  return batch.sort((a,b) => score.get(b)-score.get(a));
}


// Only an authenticated /me result can select a namespace. A name can be
// changed or shared, and older unscoped history has no trustworthy owner.
function setWaveProfile(scope) {
  const next = /^[a-f0-9]{64}$/.test(scope) ? scope : '';
  if (next && next === waveScope) return;
  discardPreparedWave();
  retryPreparationAfter = 0;
  const pending = !waveScope && next ? [...pendingHidden] : [];
  pendingHidden.clear();
  const keepPending = !waveScope && next && pendingWaveSettings;
  waveScope = next;
  if (keepPending) saveWaveSettings();
  else {
    pendingWaveSettings = false;
    let saved;
    try { if (next) saved = JSON.parse(localStorage.getItem('soundwave.wave.v1.' + next)); } catch {}
    waveSettings = safeWaveSettings(saved);
  }
  window.soundwaveWavePanel?.sync();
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
  return Boolean(session && (session.refill || session.sources.length || session.seedIndex < session.queue.length
    || hasWaveFilter(session.settings) && waveQueries(session.settings).some(q =>
      !session.searches.has(q) || session.searches.get(q).next)));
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
  if (session.preparing) return;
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
  prepareWave();
}

function stopWave() {
  if (!wave) return;
  wave.controller.abort();
  wave = null;
  if (view.name === 'wave') render();
}

function waveMessage() {
  if (!account.connected) return 'Подключите SoundCloud, чтобы слушать волну.';
  if (wave?.busy && !wave.queue.length) return 'Подбираем треки в SoundCloud…';
  if (wave?.refill) return 'Подбираем следующие треки…';
  return wave?.message || '';
}

async function playlistSeeds(section, signal, cached) {
  const playlists = cached || (await libraryPage(section, signal)).playlists;
  for (const list of shuffleItems(playlists.filter(item => item.count !== 0)).slice(0, cached ? 1 : 3)) {
    signal.throwIfAborted();
    const data = await libraryPage('playlist', signal, list.urn).catch(error => {
      if (error.status === 404) return { tracks: [] };
      throw error;
    });
    if (data.tracks.some(canRecommend)) return data.tracks;
  }
  return [];
}

async function likedSeeds(signal, session) {
  const first = await libraryPage('likes', signal);
  signal.throwIfAborted();
  if (!first.next) {
    session.nextLikes = null;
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
  session.nextLikes = more.next || null;
  return first.tracks.concat(more.tracks || []);
}

function chooseWaveSeeds(session, groups) {
  const last = new Map(session.history.seeds.map((urn, i) => [urn, i]));
  const pool = [];
  const available = shuffleItems(groups.map(group => shuffleItems(group.map(normalizeTrack)
    .filter(track => track?.urn && isFullTrack(track) && canRecommend(track)))));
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
  if (hasWaveFilter(session.settings)) {
    const score = new Map(pool.map(track => [track, waveFit(track, session.settings)]));
    pool.sort((a,b) => score.get(b) - score.get(a));
  }
  const artists = new Set();
  const deferred = [];
  for (const track of pool) {
    const key = artistKey(track);
    session.knownArtists.add(key);
    if (artists.has(key)) deferred.push(track);
    else {
      artists.add(key);
      addWaveSeed(session, track.urn, track.private);
    }
  }
  for (const track of deferred) addWaveSeed(session, track.urn, track.private);
}

function newWave() {
  return {
    controller: new AbortController(), sources: [], seeded: new Set(), seedIndex: 0,
    seenUrns: new Set(), seenSongs: new Set(), queue: [], refill: null, busy: true, message: '',
    history: null, recentSongs: new Set(), settings: waveSettings,
    knownArtists: new Set(), searchIndex: 0, searches: new Map(),
  };
}

function discardPreparedWave() {
  clearTimeout(prepareTimer);
  preparedWave?.controller.abort();
  preparedWave = null;
}

function resumeWaveAfterNetworkChange() {
  if (wave?.busy || wave?.queue.length || libraryWaitSeconds()) return;
  if (wave) stopWave();
  retryPreparationAfter = 0;
  prepareWave(overview);
}

function libraryChangedForWave() {
  discardPreparedWave();
  if (wave || !account.connected || !waveScope) return;
  // One fresh batch for a burst of likes. Never run a periodic refresh.
  prepareTimer = setTimeout(() => {
    if (view.name === 'discover' || view.name === 'wave') prepareWave(overview);
  }, 1200);
}

// Prepare metadata once per signed-in listener. This is independent of the
// current screen, playback queue, media session, mixer and listening history.
function prepareWave(home) {
  if (!account.connected || wave || !waveScope || document.hidden || retryPreparationAfter > Date.now()) return;
  if (preparedWave?.expires > Date.now()) return preparedWave.pending;
  discardPreparedWave();
  const session = preparedWave = newWave();
  session.preparing = true;
  session.scope = waveScope;
  session.expires = Date.now() + 20 * 60_000;
  session.pending = gatherWave(session, playback.queue[playback.index], home).then(async () => {
    if (session.controller.signal.aborted || !session.sources.length) return;
    await collectWaveBatch(session, 2);
  }).catch(error => {
    if (!session.controller.signal.aborted) session.message = error.message;
  }).finally(() => {
    if (!session.queue.length && preparedWave === session) {
      retryPreparationAfter = Date.now() + 60000;
      discardPreparedWave();
    }
  });
  return session.pending;
}

async function gatherWave(session, previous, home) {
  const { signal } = session.controller;
  if (!waveScope) {
    await loadProfile();
    signal.throwIfAborted();
    session.settings = waveSettings;
  }
  signal.throwIfAborted();
  session.scope = waveScope;
  const history = waveHistory ||= readWaveHistory();
  // A cancelled warm-up must not change even the in-memory seed list.
  session.history = session.preparing ? {...history, seeds:[...history.seeds], songs:[...history.songs]} : history;
  session.recentSongs = new Set(session.history.songs);
  if (previous) session.recentSongs.add(songKey(previous));
  const fromShelf = async section => {
    if (home?.initialPlaylists) await home.initialPlaylists;
    signal.throwIfAborted();
    // The overview can be closed while its first page is loading. Only
    // reuse complete lists, otherwise fetch under the wave's own signal.
    const ready = home && !home.error && !home.loading && !home.pages?.some(p=>p.next===undefined);
    return playlistSeeds(section, signal, ready ? home.playlists.filter(p => p.section===section) : null);
  };
  const results = await Promise.allSettled([
    likedSeeds(signal, session),
    fromShelf('playlists'),
    fromShelf('liked-playlists'),
  ]);
  signal.throwIfAborted();
  const recent = home?.recent || (typeof overview !== 'undefined' && overview?.recent) || [];
  for (const track of recent) {
    session.recentSongs.add(songKey(track));
    session.knownArtists.add(artistKey(track));
  }
  const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
  const stop = errors.find(error => error.status === 401 || error.status === 429 || error.connection);
  if (stop) throw stop;
  chooseWaveSeeds(session, results.filter(r => r.status === 'fulfilled').map(r => r.value));
  if (!session.sources.length && recent.length) chooseWaveSeeds(session, [recent]);
  if (session.sources.length) return;
  if (errors.length === results.length) throw errors[0];
  await collectStarterTracks(session);
}

// Search one genre from each group. The catalog has no language field, so
// prefer alternating scripts in the returned titles and artist names.
const waveGenres = [
  ['русский рэп', 'инди рок', 'русский поп', 'постпанк', 'русский рок', 'андеграунд', 'синтипоп'],
  ['rap français', 'indie español', 'funk brasileiro', 'rap italiano', 'シティポップ', 'afro house', 'UK garage'],
];

function mixByPlays(tracks) {
  // Draw two from the less played half for each one from the other half.
  // Shuffle ties as well, including searches with no play counts.
  const ranked = shuffleItems(tracks).sort((a, b) => (a.plays ?? 0) - (b.plays ?? 0));
  const half = Math.ceil(ranked.length / 2);
  const lessPlayed = shuffleItems(ranked.slice(0, half));
  const popular = shuffleItems(ranked.slice(half));
  const mix = [];
  while (lessPlayed.length) mix.push(...lessPlayed.splice(-2), ...popular.splice(-1));
  return mix.concat(popular);
}

async function collectStarterTracks(session) {
  const { signal } = session.controller;
  const urns = new Set(), songKeys = new Set();
  const batches = [];
  let lastError;
  const searches = hasWaveFilter(session.settings) ? waveQueries(session.settings).map(q => [q]) : waveGenres;
  for (const genres of searches) {
    if (session.scope !== waveScope) return;
    const q = genres[Math.floor(Math.random() * genres.length)];
    const query = new URLSearchParams({ kind: 'tracks', q });
    let data;
    try {
      data = await api('/api/catalog?' + query, { signal, background: true });
    } catch (error) {
      if (signal.aborted || error.connection || !error.status || error.status === 401 || error.status === 429) throw error;
      lastError = error;
      continue;
    }
    signal.throwIfAborted();
    if (session.scope !== waveScope) return;
    if (hasWaveFilter(session.settings)) retainWaveCursor(session, q, data.next);
    batches.push(waveCandidates(session, data.tracks, urns, songKeys, true));
  }
  const local = [], other = [];
  for (const track of batches.flat()) {
    const group = /\p{Script=Cyrillic}/u.test(track.title + ' ' + track.artist) ? local : other;
    group.push(track);
  }
  const groups = local.length && other.length ? [local, other] : batches;
  // Enqueue the first tracks directly. nextWaveSource will use their URNs
  // for the usual related-track refill as playback approaches the end.
  addWaveBatch(session, shuffleItems(groups).map(batch => hasWaveFilter(session.settings)
    ? orderWaveBatch(session, batch) : mixByPlays(batch)), 2);
  if (!session.queue.length) session.message = lastError?.message || 'SoundCloud пока не нашёл полных треков для волны.';
}

async function startWave() {
  if (!account.connected) {
    showAccount();
    return;
  }
  const previous = playback.queue[playback.index];
  stopPlayback();
  if (preparedWave && (preparedWave.scope !== waveScope || preparedWave.expires <= Date.now()
      || !sameWaveSettings(preparedWave.settings, waveSettings))) discardPreparedWave();
  const session = wave = preparedWave || newWave();
  preparedWave = null;
  playback.queue = session.queue;
  playback.fromAccount = true;
  const { signal } = session.controller;
  render(true);
  try {
    if (session.preparing) {
      await session.pending;
      signal.throwIfAborted();
      if (session.scope !== waveScope || !session.history) return;
      session.preparing = false;
      session.pending = null;
      for (let i=session.queue.length-1; i>=0; i--) {
        if (!canRecommend(session.queue[i]) || previous && songKey(previous)===songKey(session.queue[i])) {
          session.queue.splice(i,1);
        }
      }
      waveHistory = session.history;
      if (session.queue.length) {
        session.message = '';
        saveWaveHistory(session, session.queue, true);
      }
    } else await gatherWave(session, previous);
    signal.throwIfAborted();
    if (session.scope !== waveScope) return;
    if (session.nextLikes !== undefined) likesCursor = session.nextLikes;
    // A fast click can adopt a still-running two-source preview. Empty
    // pages do not exhaust the rest of the listener's actual library.
    if (!session.queue.length && canRefillWave(session) && session.previewEmpty) session.message = '';
    if (!session.queue.length && (!canRefillWave(session) || session.message)) {
      session.message ||= 'В подборке не осталось доступных треков. Обновите волну.';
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

function addWaveBatch(session, batches, minimum = 0) {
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
  const limit = Math.min(14, Math.max(minimum, Math.ceil(ordered.length / 2)));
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

function waveCandidates(session, tracks, urns, songKeys, fromCatalog = false) {
  const batch = [];
  for (const track of tracks.map(normalizeTrack)) {
    if (!canRecommend(track) || !isFullTrack(track)) continue;
    if (fromCatalog && (!track.urn || track.private)) continue;
    if (waveFit(track, session.settings, fromCatalog) < 0) continue;
    const key = songKey(track);
    if (session.seenUrns.has(track.urn) || urns.has(track.urn)
      || session.seenSongs.has(key) || songKeys.has(key)) continue;
    if (track.urn) urns.add(track.urn);
    songKeys.add(key);
    batch.push(track);
  }
  return batch;
}

// An optional metadata lookup replaces a related-track request within the
// existing per-batch budget. Keep independent cursors for both vocabularies.
function retainWaveCursor(session, q, next) {
  const page = session.searches.get(q) || { seen: new Set() };
  const id = next && (next.key + ':' + next.value);
  page.next = id && !page.seen.has(id) && page.seen.size < 30 ? next : null;
  if (page.next) page.seen.add(id);
  session.searches.set(q, page);
}

function nextTunedQuery(session) {
  if (!hasWaveFilter(session.settings)) return null;
  const searches = waveQueries(session.settings);
  for (let i=0; i<searches.length; i++) {
    const q = searches[session.searchIndex++ % searches.length];
    const page = session.searches.get(q);
    if (!page || page.next) return { q, next: page?.next };
  }
  return null;
}

async function collectWaveBatch(session, requestLimit = 6) {
  const { signal } = session.controller;
  session.message = '';
  const batches = [];
  const songKeys = new Set();
  const urns = new Set();
  let fresh = 0;
  let lastError;
  try {
    for (let request = 0; request < requestLimit && (request < 3 || fresh < 6); request++) {
      const source = nextWaveSource(session);
      const tuned = !source || (request === 1 && fresh < 6) || (request === 3 && !fresh)
        ? nextTunedQuery(session) : null;
      if (tuned) {
        const query = new URLSearchParams({ kind: 'tracks', q: tuned.q });
        if (tuned.next) query.set(tuned.next.key, tuned.next.value);
        try {
          const data = await api('/api/catalog?' + query, { signal, background: true });
          signal.throwIfAborted();
          if (session.scope !== waveScope) return;
          retainWaveCursor(session, tuned.q, data.next);
          const batch = waveCandidates(session, data.tracks || [], urns, songKeys, true);
          for (const track of batch) if (!session.recentSongs.has(songKey(track))) fresh++;
          if (batch.length) batches.push(orderWaveBatch(session, batch));
        } catch (error) {
          if (signal.aborted || error.connection || error.status === 401 || error.status === 429 || !error.status) throw error;
          retainWaveCursor(session, tuned.q, null);
          lastError = error;
        }
        continue;
      }
      if (!source) break;
      const query = new URLSearchParams({ urn: source.urn });
      if (source.next) query.set(source.next.key, source.next.value);
      let data;
      try {
        data = await api('/api/related?' + query, { signal });
      } catch (error) {
        if (signal.aborted || error.connection || error.status === 401 || error.status === 429 || !error.status) throw error;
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
      const batch = waveCandidates(session, data.tracks, urns, songKeys);
      for (const track of batch) if (!session.recentSongs.has(songKey(track))) fresh++;
      if (batch.length) batches.push(orderWaveBatch(session, batch));
    }
    if (!batches.length) {
      if (session.preparing) session.previewEmpty = true;
      session.message = lastError?.message || (hasWaveFilter(session.settings)
        ? 'Нет новых треков с такими настройками. Попробуй другое настроение или жанр.'
        : 'SoundCloud пока не нашёл новых полных треков для волны.');
    }
  } catch (error) {
    if (!signal.aborted) session.message = error.message;
  } finally {
    if (!signal.aborted && (session.scope === undefined || session.scope === waveScope)) addWaveBatch(session, batches);
  }
}
