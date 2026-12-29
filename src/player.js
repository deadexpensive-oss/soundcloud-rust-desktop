'use strict';

const $ = selector => document.querySelector(selector);
const collectionGenres = new Map([
  ['hip-hop', 'Хип-хоп'], ['all-genres', 'Все жанры'], ['trap', 'Трэп'],
  ['pop', 'Поп'], ['electronic', 'Электроника'], ['indie', 'Инди'], ['folk', 'Фолк'],
  ['alternative-rock', 'Альтернативный рок'], ['dubstep', 'Дабстеп'], ['r-n-b', 'R&B'],
  ['rock', 'Рок'], ['metal', 'Метал'], ['ambient', 'Эмбиент'],
]);
const cache = new Map();
const view = {
  name: 'discover', genre: 'hip-hop',
  search: '', searchKind: 'tracks', results: [], searchPlaylists: [], next: null, message: '', loading: false, task: null,
};
const account = {
  checked: false, connected: false, pending: false, exchanging: false, username: '', section: 'likes',
  tracks: [], playlists: [], next: null, selected: null, error: '', busy: false, loginUrl: '', profileRequest: null, avatar: '',
  followingMode: 'artists', followings: [], followingUpdated: 0,
};
const apiQueue = [];
let apiRunning = false;
let accountPoll;
let catalogConfigured = false;
let playlistPicker;
let likes = newLikesState();
let trackMenu;
let updateGenreStrip = () => {};
let updateGenreTracks = () => {};

function soundUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname;
    const parts = url.pathname.split('/').filter(Boolean);
    if (['www.soundcloud.com', 'm.soundcloud.com', 'soundcloud.com'].includes(host) && parts.length >= 2) {
      url.hostname = 'soundcloud.com';
    } else if (!['on.soundcloud.com', 'snd.sc'].includes(host) || parts.length < 1) {
      return null;
    }
    const token = url.searchParams.get('secret_token');
    url.search = '';
    if (token) url.searchParams.set('secret_token', token);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function coverUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && url.hostname.endsWith('.sndcdn.com') ? url.href : null;
  } catch {
    return null;
  }
}

// Some networks only reach one SoundCloud image host. Keep canonical links for Discord.
let preferredCoverHost = '';
let routeArtwork = $('meta[name="soundwave-artwork"]').content === 'routed';
function setCoverImage(image, value, failed = () => image.remove()) {
  const original = coverUrl(value);
  if (!original) return failed();
  const url = new URL(original);
  const mirror = !url.search && !url.hash && ['i1.sndcdn.com', 'i2.sndcdn.com'].includes(url.hostname);
  if (mirror && preferredCoverHost) url.hostname = preferredCoverHost;
  const source = () => routeArtwork && mirror ? '/artwork/' + url.host + url.pathname : url.href;
  image.onload = null;
  image.onerror = mirror ? () => {
    image.onerror = failed;
    url.hostname = url.hostname === 'i1.sndcdn.com' ? 'i2.sndcdn.com' : 'i1.sndcdn.com';
    image.onload = () => { preferredCoverHost = url.hostname; };
    image.src = source();
  } : failed;
  image.src = source();
}

function normalizeTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const playable = raw.streamable !== false && raw.access !== 'blocked' && raw.playable !== false;
  const url = soundUrl(raw.url || raw.permalink_url);
  if (!url || typeof raw.title !== 'string' || !raw.title.trim()) return null;
  const urn = /^soundcloud:tracks:\d+$/.test(raw.urn) ? raw.urn
    : Number.isSafeInteger(raw.id) && raw.id > 0 ? 'soundcloud:tracks:' + raw.id : null;
  const artistUrl = String(raw.artistUrl || raw.artist_url || raw.user?.permalink_url || '');
  return {
    url,
    urn,
    playable,
    liked: typeof raw.liked === 'boolean' ? raw.liked : null,
    access: ['playable', 'preview', 'blocked'].includes(raw.access) ? raw.access : null,
    private: raw.private === true || raw.sharing === 'private' || new URL(url).searchParams.has('secret_token'),
    public: raw.public === true || raw.sharing === 'public',
    bpm: Number.isFinite(raw.bpm) && raw.bpm >= 20 && raw.bpm <= 400 ? raw.bpm : null,
    keySignature: String(raw.keySignature || raw.key_signature || '').slice(0, 32),
    title: raw.title,
    artist: String(raw.artist || raw.user?.username || 'SoundCloud'),
    artistInfo: discovery.person(raw.artistInfo || { urn: raw.artist_urn || raw.user?.urn,
      name: raw.artist || raw.user?.username, avatar: raw.user?.avatar_url, followers: raw.user?.followers_count }),
    likes: raw.likes ?? raw.favoritings_count ?? null,
    plays: raw.plays ?? raw.playback_count ?? null,
    date: raw.date || raw.release_date || raw.created_at || '',
    genre: String(raw.genre || '').slice(0, 80),
    tags: String(raw.tags || raw.tag_list || '').slice(0, 240),
    artistUrl: /^https:\/\/soundcloud\.com\/[A-Za-z0-9_-]+\/?$/.test(artistUrl) ? artistUrl : null,
    artwork: coverUrl(raw.artwork || raw.artwork_url || raw.user?.avatar_url),
    duration: Number.isFinite(raw.duration) && raw.duration > 0 ? raw.duration : null,
  };
}

function uniqueTracks(tracks) {
  return [...new Map(tracks.filter(Boolean).map(track => [track.url, track])).values()];
}

function isFullTrack(track) {
  return track.playable && track.access === 'playable';
}

function setStatus(message) {
  $('#status').textContent = message;
  $('#status').hidden = !message;
}

async function collectionTracks(key, signal) {
  if (cache.has(key)) return cache.get(key);
  const data = await api('/api/trending?' + new URLSearchParams({ genre: key }), { signal });
  signal.throwIfAborted();
  const tracks = uniqueTracks((data.tracks || []).map(normalizeTrack));
  cache.set(key, tracks);
  return tracks;
}

// Keep appending to the same list until the owner of the view changes.
const listEnd = $('#list-end');
const paging = { seen: new Set(), pending: false, error: '' };
const pageObserver = new IntersectionObserver(entries => {
  if (entries.at(-1)?.isIntersecting && !paging.error) loadNextPage();
}, { rootMargin: '0px 0px 180px' });

function nextCursor(next, seen) {
  if (!next) return null;
  const key = next.key + ':' + next.value;
  if (seen.has(key)) return null;
  seen.add(key);
  return next;
}

function hasNextPage() {
  if (view.task?.signal.aborted) return false;
  if (view.name === 'search') return Boolean(view.next);
  return view.name === 'account' && account.connected && Boolean(account.next);
}

function syncListEnd() {
  pageObserver.disconnect();
  const available = hasNextPage();
  listEnd.hidden = !available;
  $('#page-retry').hidden = !paging.error;
  $('#page-status').textContent = paging.error || (paging.pending ? 'Загружаем…' : '');
  if (available && !discovery.active && !paging.pending && !paging.error && !document.hidden && !$('dialog[open]')) {
    pageObserver.observe(listEnd);
  }
}

function loadNextPage() {
  if (discovery.active || !hasNextPage() || paging.pending || document.hidden || $('dialog[open]')) return;
  if (view.loading || (view.name === 'account' && account.busy)) return;
  paging.pending = true;
  paging.error = '';
  syncListEnd();
  if (view.name === 'account') loadAccountSection(account.section, account.selected, true);
  else runSearch(view.search, true);
}

$('#page-retry').onclick = loadNextPage;
document.addEventListener('visibilitychange', syncListEnd);
for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('toggle', syncListEnd);

function appendTracks(list, tracks) {
  // Adjacent SoundCloud pages can overlap, especially when likes change while scrolling.
  const urls = new Set(list.map(track => track.url));
  const urns = new Set(list.map(track => track.urn).filter(Boolean));
  for (const track of tracks) {
    if (urls.has(track.url) || (track.urn && urns.has(track.urn))) continue;
    urls.add(track.url);
    if (track.urn) urns.add(track.urn);
    list.push(track);
  }
}

function beginTask() {
  discovery.reset();
  view.task?.abort();
  pageObserver.disconnect();
  paging.seen.clear();
  paging.pending = false;
  paging.error = '';
  stopObservingPlaylistCovers();
  closeTrackMenu();
  $('#playlist-result').hidden = true;
  $('#like-status').hidden = true;
  view.task = new AbortController();
  return view.task.signal;
}

async function showCollection(key, refresh = false) {
  const signal = beginTask();
  if (refresh) cache.delete(key);
  view.name = 'collections';
  view.genre = key;
  view.loading = true;
  view.message = '';
  render();
  $('#tracks').scrollLeft = 0;
  updateGenreTracks();
  try {
    await collectionTracks(key, signal);
  } catch (error) {
    if (!signal.aborted) view.message = error.message;
  } finally {
    if (!signal.aborted) {
      view.loading = false;
      render(true);
    }
  }
}

async function runSearch(query, append = false, kind = view.name === 'search' ? view.searchKind : 'tracks', delayed = false) {
  const signal = append ? view.task.signal : beginTask();
  const next = append ? view.next : null;
  view.name = 'search';
  view.search = query;
  view.searchKind = kind;
  view.message = '';
  view.loading = !append && Boolean(query);
  if (!append) {
    view.next = null;
    view.results = [];
    view.searchPlaylists = [];
    window.scrollTo(0, 0);
    render();
  }
  if (!query) return;
  try {
    if (delayed) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 480);
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      signal.throwIfAborted();
    }
    const params = new URLSearchParams({ q: query, kind });
    if (next) params.set(next.key, next.value);
    const url = '/api/catalog?' + params;
    const data = await api(url, { signal }).catch(async error => {
      signal.throwIfAborted();
      if (!error.retryable) throw error;
      if (!append) setStatus('SoundCloud не ответил. Повторяем поиск…');
      await new Promise(resolve => setTimeout(resolve, 350));
      signal.throwIfAborted();
      return api(url, { signal });
    });
    signal.throwIfAborted();
    if (kind === 'playlists') {
      const seen = new Set(view.searchPlaylists.map(item => item.urn));
      view.searchPlaylists.push(...discovery.sets(data).filter(item => !seen.has(item.urn)));
    } else {
      const tracks = uniqueTracks(data.tracks.map(normalizeTrack));
      rememberTrackLikes(tracks);
      appendTracks(view.results, tracks);
    }
    view.next = nextCursor(data.next, paging.seen);
  } catch (error) {
    if (signal.aborted) return;
    if (append) paging.error = error.message;
    else view.message = error.message;
  } finally {
    if (!signal.aborted) {
      paging.pending = false;
      view.loading = false;
      render(true, append);
    }
  }
}

function listedTracks() {
  switch (view.name) {
    case 'discover': return (overview?.recent || []).filter(canRecommend);
    case 'collections': return (cache.get(view.genre) || []).filter(canRecommend);
    case 'account': return account.tracks;
    case 'wave': {
      if (!wave) return [];
      const order = playbackOrder();
      const position = order.indexOf(playback.queue[playback.index]);
      return order.slice(Math.max(0, position - 3), position + 25);
    }
    case 'search': return view.searchKind === 'tracks' ? view.results : [];
    default: return [];
  }
}

function visibleTracks() {
  return listedTracks().filter(isFullTrack);
}

function newLikesState() {
  return { values: new Map(), checked: new Set(), writing: new Set(), loading: false };
}

function rememberTrackLikes(tracks, fromLikes = false) {
  if (!account.connected) return;
  for (const track of tracks) {
    if (!track.urn || likes.writing.has(track.urn)) continue;
    if (fromLikes || track.liked !== null) likes.values.set(track.urn, fromLikes || track.liked);
  }
}

function fetchTrackLikes(urns, signal) {
  return api('/api/track-likes?' + new URLSearchParams(urns.map(urn => ['urn', urn])), { signal });
}

async function loadVisibleLikes(tracks) {
  const signal = view.task?.signal;
  if (!account.connected || likes.loading || signal?.aborted || view.loading ||
      (view.name === 'account' && account.busy)) return;
  const state = likes;
  const playing = playback.queue[playback.index];
  const urns = [...new Set([playing, ...tracks].filter(track => track && !track.private && track.urn).map(track => track.urn))]
    .filter(urn => !state.values.has(urn) && !state.checked.has(urn) && !state.writing.has(urn)).slice(0, 30);
  if (!urns.length) return;
  state.loading = true;
  try {
    const { states } = await fetchTrackLikes(urns, signal);
    if (likes !== state) return;
    for (const urn of urns) {
      if (!state.values.has(urn) && !state.writing.has(urn) && typeof states[urn] === 'boolean') {
        state.values.set(urn, states[urn]);
      }
    }
  } catch {
    // A click can still check the individual track and report any error.
  } finally {
    if (!signal?.aborted) urns.forEach(urn => state.checked.add(urn));
    state.loading = false;
    if (likes === state) {
      updateLikeButtons();
      loadVisibleLikes(visibleTracks());
    }
  }
}

function durationText(milliseconds) {
  if (!milliseconds) return '';
  const seconds = Math.floor(milliseconds / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

function action(kind, label, active) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'track-action ' + kind;
  button.setAttribute('aria-label', label);
  button.title = label;
  if (active !== undefined) button.setAttribute('aria-pressed', String(active));
  return button;
}

function updateLikeButton(button) {
  const { urn } = button.dataset;
  const liked = account.connected && likes.values.get(urn) === true;
  const label = liked ? 'Убрать лайк в SoundCloud' : 'Поставить лайк в SoundCloud';
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-pressed', String(liked));
  button.title = button.dataset.private === 'true' ? 'Приватный трек SoundCloud' : label;
  button.disabled = !urn || button.dataset.private === 'true' || likes.writing.has(urn);
}

function updateLikeButtons() {
  document.querySelectorAll('.track-like').forEach(updateLikeButton);
  if (trackMenu) updateMenuLike();
}

async function setTrackLike(track) {
  if (!account.connected) {
    if (catalogConfigured) account.error = 'Войдите в SoundCloud, чтобы ставить лайки.';
    showAccount();
    return;
  }
  const { urn } = track;
  const state = likes;
  if (!urn || track.private || state.writing.has(urn)) return;
  state.writing.add(urn);
  $('#like-status').hidden = true;
  updateLikeButtons();
  try {
    let liked = state.values.get(urn);
    if (liked === undefined) {
      const { states } = await fetchTrackLikes([urn]);
      liked = states[urn];
      if (typeof liked !== 'boolean') throw new Error('SoundCloud не вернул статус лайка. Повторите попытку.');
    }
    if (likes !== state || !account.connected) return;
    const result = await api('/api/track-likes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urn, liked: !liked }),
    });
    if (likes !== state || !account.connected) return;
    state.values.set(urn, result.liked);
    libraryChangedForWave();
    if (result.liked) discovery.listened(track);
    if (view.name === 'account' && account.section === 'likes' && !account.selected) {
      if (!result.liked) account.tracks = account.tracks.filter(item => item.urn !== urn);
      if (discovery.active) {
        // Keep the underlying list current without closing the artist or
        // jumping back to the first page of a long library.
        if (result.liked && !account.tracks.some(item => item.urn === urn)) {
          account.tracks.unshift({ ...track, liked: true });
        }
        render(true);
      } else loadAccountSection('likes');
    }
  } catch (error) {
    if (likes === state) {
      const status = $('#like-status');
      status.textContent = error.message;
      status.hidden = false;
    }
  } finally {
    state.writing.delete(urn);
    if (likes === state) updateLikeButtons();
  }
}

const rowTracks = new WeakMap();

function artistTrackTitle(track) {
  const normalize = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  const artist = normalize(track.artist);
  const title = track.title.trim();
  // Only strip a matching credit. Hyphens in names and song titles are common.
  if (artist) {
    for (const match of title.matchAll(/[-–—]/gu)) {
      const prefix = normalize(title.slice(0, match.index));
      if (prefix === artist) return title.slice(match.index + 1).trim() || title;
      if (prefix.length > artist.length) break;
    }
  }
  return title;
}

function trackRow(track, index, { queue, rank, metric, artistPage = false, recommendations = false } = {}) {
  const row = document.createElement('li');
  row.className = 'track';
  const play = document.createElement('button');
  play.className = 'track-play';
  play.type = 'button';
  const subscription = !queue && view.name === 'account' && account.section === 'following' && account.followingMode === 'tracks' && !account.selected;
  const displayTitle = artistPage || subscription ? artistTrackTitle(track) : track.title;
  play.title = 'Воспроизвести ' + displayTitle;
  play.setAttribute('aria-label', play.title + ', ' + track.artist);
  if (metric) play.title += ' · ' + metric;
  rowTracks.set(play, track);
  const main = document.createElement('div');
  main.className = 'track-main';
  if (rank) {
    const number = document.createElement('span');
    number.className = 'track-rank';
    number.textContent = rank;
    row.append(number);
  }

  const cover = document.createElement('span');
  cover.className = 'cover';
  cover.setAttribute('aria-hidden', 'true');
  if (track.artwork) {
    const img = document.createElement('img');
    img.decoding = 'async';
    img.loading = 'lazy';
    img.alt = '';
    setCoverImage(img, track.artwork);
    cover.append(img);
  }
  const text = document.createElement('span');
  text.className = 'track-text';
  const title = document.createElement('strong');
  title.textContent = displayTitle;
  const artist = discovery.byline(track.artist, track.artistInfo);
  artist.classList.add('artist');
  text.append(title, artist);
  main.append(play, cover, text);
  if (subscription) {
    main.classList.add('release-main');
    const label = discovery.dateText(track.date);
    if (label) {
      const date = document.createElement('span');
      date.className = 'release-date';
      date.textContent = label;
      main.append(date);
    }
  }
  play.setAttribute('aria-haspopup', 'menu');
  row.oncontextmenu = event => {
    event.preventDefault();
    const bounds = play.getBoundingClientRect();
    openTrackMenu(track, play, event.clientX || bounds.left, event.clientY || bounds.bottom);
  };
  play.onkeydown = event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    const bounds = play.getBoundingClientRect();
    openTrackMenu(track, play, bounds.left, bounds.bottom);
  };
  play.onclick = () => {
    if (queue) {
      discovery.play(queue, index, recommendations);
      return;
    }
    if (view.name === 'wave') {
      playAt(playback.queue.indexOf(track));
      return;
    }
    stopWave();
    playback.fromAccount = view.name === 'account' || view.name === 'discover';
    playback.fromRecommendations = view.name==='discover' || view.name==='collections';
    const source = view.name === 'account' && account.selected && account.next
      ? { urn: account.selected.urn, next: account.next } : null;
    setPlaybackQueue(visibleTracks(), source);
    playAt(index);
  };

  const length = document.createElement('span');
  length.className = 'duration';
  length.textContent = durationText(track.duration);
  const like = action('track-like', 'Поставить лайк в SoundCloud', false);
  like.dataset.urn = track.urn || '';
  like.dataset.private = String(track.private);
  updateLikeButton(like);
  like.onclick = () => setTrackLike(track);
  const more = action('track-add', 'Добавить в плейлист SoundCloud');
  more.onclick = () => openSoundCloudPlaylist(track);
  row.append(main, length, like, more);
  markPlaybackRow(play, track);
  return row;
}

function render(keepFocus = false, append = false) {
  const focused = keepFocus ? document.activeElement : null;
  const tracks = visibleTracks();
  const discover = view.name === 'discover';
  const collectionsView = view.name === 'collections';
  const search = view.name === 'search';
  const myAccount = view.name === 'account';
  const myWave = view.name === 'wave';
  const pageChanged = document.body.dataset.view !== view.name;
  document.body.dataset.view = view.name;
  if (pageChanged) window.scrollTo(0, 0);
  for (const item of document.querySelectorAll('.sidebar [data-view]')) {
    if (item.dataset.view === view.name) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  $('#genre-strip').hidden = !collectionsView;
  const playlists = search && view.searchKind === 'playlists';
  const following = myAccount && account.connected && !account.selected && account.section === 'following';
  const artists = following && account.followingMode === 'artists';
  $('#search-kinds').hidden = !search;
  $('#following-kinds').hidden = !following;
  $('#following-refresh').disabled = view.loading || paging.pending;
  if (search) for (const btn of document.querySelectorAll('[data-search-kind]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.searchKind === view.searchKind));
  }
  if (following) for (const btn of document.querySelectorAll('[data-following-kind]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.followingKind === account.followingMode));
  }
  const cards = $('#catalog-cards');
  const items = playlists ? view.searchPlaylists : artists ? account.followings : [];
  cards.hidden = !items.length;
  if (!append) cards.replaceChildren();
  if (items.length) {
    cards.setAttribute('aria-label', playlists ? 'Найденные плейлисты' : 'Мои подписки');
    cards.append(...items.slice(cards.childElementCount).map(item => discovery.card(item, null, playlists ? 'playlist' : 'artist')));
  }
  $('#genre-track-controls').hidden = !collectionsView || !tracks.length;
  const activeSection = renderAccount(myAccount, append);
  for (const button of document.querySelectorAll('[data-collection]')) {
    button.setAttribute('aria-pressed', String(button.dataset.collection === view.genre));
  }
  const waveButton = $('#start-wave');
  $('#wave-feature').hidden = !discover;
  window.soundwaveWavePanel?.sync();
  const libraryUnavailable = discover && account.connected && overview?.sharedError && !overview.playlists.length;
  $('#home-playlists').hidden = !discover || libraryUnavailable;
  $('#history-open').hidden = !(discover && account.connected) || libraryUnavailable;
  waveButton.disabled = !account.checked || Boolean(myWave && wave?.busy);
  $('#wave-button-label').textContent = discover ? (wave ? 'Открыть волну' : 'Слушать волну')
    : !account.connected ? 'Войти в SoundCloud' : wave ? 'Обновить волну' : 'Слушать волну';
  $('#heading').textContent = discover ? (libraryUnavailable ? 'Медиатека' : 'Последние треки') : collectionsView ? 'Тренды по жанрам'
    : search ? 'Поиск по SoundCloud' : myAccount ? account.selected?.title || activeSection || 'Мой SoundCloud' : 'Очередь волны';
  $('.section-heading').hidden = (discover && !account.connected) || (myWave && !wave);
  const subtitle = $('#subtitle');
  subtitle.textContent = search ? view.search
    : myAccount && account.connected && account.selected ? account.selected.artist || 'Плейлист SoundCloud' : '';
  if (myAccount && account.connected && account.selected?.artistInfo) {
    subtitle.replaceChildren(discovery.byline(subtitle.textContent, account.selected.artistInfo));
  }
  subtitle.hidden = !subtitle.textContent;

  const empty = hasNextPage() || items.length ? '' : search && !view.search ? 'Введите запрос для поиска по всему SoundCloud.'
    : playlists ? 'Плейлисты не найдены.' : listedTracks().length ? 'В этом списке нет доступных полных треков.'
    : collectionsView ? 'В подборке нет доступных полных треков.'
    : discover ? (account.connected ? 'История пока пуста.' : '') : 'Треки не найдены.';
  setStatus(myAccount ? (account.connected ? accountMessage() : '')
    : myWave ? waveMessage()
    : view.message || (view.loading ? (search ? 'Идёт поиск…' : 'Загружаем треки SoundCloud…') : tracks.length ? '' : empty));
  const retry = $('#retry');
  retry.textContent = search ? 'Повторить поиск' : myAccount || discover ? 'Повторить загрузку' : 'Обновить подборку';
  retry.hidden = !((discover || collectionsView || search) && view.message || collectionsView && !view.loading && !tracks.length
    || myAccount && account.connected && account.error && !account.busy);
  $('#library-network').hidden = retry.hidden || !account.connected || !(myAccount || discover)
    || libraryWaitSeconds() > 0;
  $('#tracks').classList.toggle('grid', search);
  $('#tracks').classList.toggle('recent', discover);
  $('#tracks').classList.toggle('genre-tracks', collectionsView);
  const list = $('#tracks');
  if (!globalThis.__native?.trackWindow(list, tracks, trackRow, view.name, append)) {
    if (!append) list.replaceChildren();
    const start = list.childElementCount;
    list.append(...tracks.slice(start).map((track, index) => trackRow(track, start + index)));
  }
  if (collectionsView) {
    updateGenreStrip();
    updateGenreTracks();
  }
  loadVisibleLikes(tracks);
  syncListEnd();
  if (focused?.isConnected && !focused.hidden && !focused.disabled) focused.focus({ preventScroll: true });
}

// Do not create animation layers for off-screen rows or hidden shelves.
const meterObserver = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    target.toggleAttribute('data-visible', target.isConnected && isIntersecting);
    if (!target.isConnected) meterObserver.unobserve(target);
  }
});

function updatePlaybackHighlight() {
  window.soundwaveDirectPlayback?.();
  if (view.name === 'wave') window.soundwaveWavePanel?.sync();
  document.querySelectorAll('.track-play, .song-card').forEach(button => {
    markPlaybackRow(button, rowTracks.get(button));
  });
}

function markPlaybackRow(button, track) {
  const selected = playback.queue[playback.index];
  const same = selected && track && (track.urn && selected.urn ? track.urn === selected.urn : track.url === selected.url);
  const active = same && (view.name !== 'wave' || track === selected || !button.closest('#tracks'));
  if (!active && !button.hasAttribute('aria-current')) return;
  const row = button.closest('.track, .music-card');
  if (!active) {
    button.removeAttribute('aria-current');
    delete row.dataset.playback;
    const meter = row.querySelector('.playback-meter');
    if (meter) {
      meterObserver.unobserve(meter);
      meter.remove();
    }
    return;
  }
  if (!row.dataset.playback) {
    button.setAttribute('aria-current', 'true');
    const meter = document.createElement('span');
    meter.className = 'playback-meter';
    meter.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 4; i++) meter.append(document.createElement('i'));
    row.querySelector('.cover, .shelf-cover').append(meter);
    meterObserver.observe(meter);
  }
  row.dataset.playback = playback.ready && !audio.paused && !audio.ended ? 'playing' : 'paused';
}

function closePlaylistSubmenu() {
  if (!trackMenu) return;
  $('#track-playlists').hidden = true;
  $('#menu-playlists').setAttribute('aria-expanded', 'false');
}

function closeTrackMenu(restoreFocus = false) {
  if (!trackMenu) return;
  const { trigger, controller } = trackMenu;
  controller.abort();
  closePlaylistSubmenu();
  $('#track-menu').hidden = true;
  trackMenu = null;
  if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
}

function placeMenu(menu, x, y) {
  menu.style.left = Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8)) + 'px';
}

function positionPlaylistSubmenu() {
  const parent = $('#track-menu');
  const submenu = $('#track-playlists');
  const bounds = parent.getBoundingClientRect();
  const width = submenu.offsetWidth;
  let x = bounds.right - 1;
  if (x + width > innerWidth - 8) {
    if (bounds.left - width >= 8) x = bounds.left - width + 1;
    else {
      placeMenu(parent, innerWidth - bounds.width - width - 8, bounds.top);
      x = parent.getBoundingClientRect().right - 1;
    }
  }
  placeMenu(submenu, x, bounds.top);
}

function updateMenuLike() {
  const { urn, private: privateTrack } = trackMenu.track;
  const button = $('#menu-like');
  const liked = likes.values.get(urn);
  button.classList.toggle('is-liked', Boolean(liked));
  button.textContent = liked ? 'Убрать лайк' : account.connected && liked === undefined
    ? 'Лайк в SoundCloud' : 'Поставить лайк';
  button.disabled = !urn || privateTrack || likes.writing.has(urn);
}

function openTrackMenu(track, trigger, x, y) {
  closeTrackMenu();
  const playlist = !discovery.active && view.name === 'account' && account.section === 'playlists' && track.urn &&
    account.tracks.some(item => item.urn === track.urn) ? account.selected : null;
  trackMenu = { track, trigger, playlist, controller: new AbortController(), lists: [], next: null, loaded: false, loading: false, error: '' };
  $('#menu-remove').hidden = !playlist || !track.urn;
  const share = $('#menu-share');
  share.disabled = !window.soundwaveShareTrack || !canShareTrack(track);
  share.title = share.disabled ? 'Можно отправлять только публичные треки SoundCloud' : '';
  const interest = $('#menu-interest');
  const hidden = !canRecommend(track);
  interest.hidden = !recommendationKey(track);
  interest.classList.toggle('restore', hidden);
  interest.textContent = hidden ? 'Вернуть в рекомендации' : 'Не интересно';
  updateMenuLike();
  const menu = $('#track-menu');
  menu.hidden = false;
  placeMenu(menu, x, y);
  $('#menu-playlists').focus({ preventScroll: true });
}

function playlistMenuRows(state) {
  const menu = $('#track-playlists');
  function button(label, callback) {
    const item = document.createElement('button');
    item.type = 'button';
    item.role = 'menuitem';
    item.tabIndex = -1;
    item.textContent = label;
    item.onclick = callback;
    return item;
  }
  const rows = state.lists.map(list => button(list.title, () => changePlaylistFromMenu(state.track, list)));
  if (!account.connected) rows.push(button('Войти в SoundCloud', () => {
    closeTrackMenu();
    showAccount();
  }));
  else if (state.loading || state.error) {
    const message = document.createElement('p');
    message.textContent = state.loading ? 'Загружаем плейлисты…' : state.error;
    rows.push(message);
    if (state.error) rows.push(button('Повторить', () => fetchPlaylistSubmenu(state)));
  } else {
    if (state.next) rows.push(button('Ещё плейлисты', () => fetchPlaylistSubmenu(state)));
    rows.push(button('Новый плейлист…', () => {
      closeTrackMenu();
      openSoundCloudPlaylist(state.track, true);
    }));
  }
  const hadFocus = menu.contains(document.activeElement);
  menu.replaceChildren(...rows);
  if (menu.hidden) return;
  positionPlaylistSubmenu();
  if (hadFocus || state.focusPlaylist) menu.querySelector('button')?.focus();
}

async function fetchPlaylistSubmenu(state) {
  if (state.loading) return;
  state.loading = true;
  state.error = '';
  playlistMenuRows(state);
  try {
    const { playlists, next } = await libraryPage('playlists', state.controller.signal, null, state.next);
    state.lists = [...new Map([...state.lists, ...playlists].map(playlist => [playlist.urn, playlist])).values()];
    state.next = next;
    state.loaded = true;
  } catch (error) {
    state.error = error.message;
  } finally {
    state.loading = false;
    if (trackMenu === state) playlistMenuRows(state);
  }
}

function openPlaylistSubmenu(focus = false) {
  const state = trackMenu;
  if (!state) return;
  state.focusPlaylist = focus;
  $('#track-playlists').hidden = false;
  $('#menu-playlists').setAttribute('aria-expanded', 'true');
  if (account.connected && !state.loaded && !state.loading && !state.error) fetchPlaylistSubmenu(state);
  else playlistMenuRows(state);
}

$('#menu-playlists').onpointerenter = () => openPlaylistSubmenu();
$('#menu-playlists').onclick = () => openPlaylistSubmenu(true);
for (const item of document.querySelectorAll('#track-menu button:not(#menu-playlists)')) {
  item.onpointerenter = closePlaylistSubmenu;
}
$('#menu-like').onclick = () => {
  const { track } = trackMenu;
  closeTrackMenu(true);
  setTrackLike(track);
};
function canShareTrack(track) {
  if (!track?.urn || !/^soundcloud:tracks:[1-9]\d{0,18}$/.test(track.urn) ||
      track.private || !isFullTrack(track)) return false;
  try {
    const url = new URL(track.url);
    return url.origin === 'https://soundcloud.com' && !url.username && !url.password &&
      !url.search && !url.hash && /^\/[^/]+\/[^/]+\/?$/.test(url.pathname);
  } catch { return false; }
}
$('#menu-share').onclick = () => {
  const track = trackMenu?.track;
  closeTrackMenu(true);
  if (canShareTrack(track)) window.soundwaveShareTrack?.(track);
};
$('#menu-remove').onclick = () => {
  const { track, playlist } = trackMenu;
  changePlaylistFromMenu(track, playlist, true);
};
$('#menu-queue').onclick = () => {
  const { track } = trackMenu;
  closeTrackMenu(true);
  enqueueTrack(track);
  playlistResult('Трек добавлен в очередь.');
};

let interestTimeout;
function dismissInterestNotice() {
  clearTimeout(interestTimeout);
  $('#interest-notice').hidden = true;
  $('#interest-undo').onclick = null;
}

function changeInterest(key, hidden, undo = false) {
  const saved = setTrackHidden(key, hidden);
  if (hidden) removeRecommendation(key);
  discovery.interestChanged(overview);
  if (view.name==='collections' || view.name==='discover') render(true);
  dismissInterestNotice();
  const message = hidden ? 'Трек скрыт на главной, в подборках и волне' : 'Трек снова доступен в рекомендациях';
  $('#interest-message').textContent = saved ? message : message + '. Выбор действует только до закрытия приложения.';
  $('#interest-undo').hidden = undo;
  if (!undo) $('#interest-undo').onclick = () => changeInterest(key, !hidden, true);
  $('#interest-notice').hidden = false;
  interestTimeout = setTimeout(dismissInterestNotice, undo ? 3000 : 6000);
}

$('#menu-interest').onclick = () => {
  const { track } = trackMenu;
  const key = recommendationKey(track);
  closeTrackMenu(true);
  if (key) changeInterest(key, canRecommend(track));
};
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('.track-menu')) closeTrackMenu();
});
document.addEventListener('contextmenu', event => {
  if (event.defaultPrevented) return;
  if (!event.target.closest('.track, input, #playing-cover')) {
    event.preventDefault();
    if (!event.target.closest('.track-menu')) closeTrackMenu();
  }
});

$('#playing-like').onclick = () => {
  const track = playback.queue[playback.index];
  if (track) setTrackLike(track);
};
const playingCover = $('#playing-cover');
function openPlayingMenu(event) {
  const track = playback.queue[playback.index];
  if (!track) return;
  event.preventDefault();
  const bounds = playingCover.getBoundingClientRect();
  openTrackMenu(track, playingCover, event.clientX || bounds.left, event.clientY || bounds.top);
}
playingCover.onclick = openPlayingMenu;
$('.player-track').oncontextmenu = openPlayingMenu;
window.addEventListener('resize', () => closeTrackMenu());
window.addEventListener('scroll', event => {
  if (!event.target.closest?.('.track-menu')) closeTrackMenu();
}, true);
document.addEventListener('keydown', event => {
  if (!trackMenu) return;
  const menu = event.target.closest('.track-menu');
  if (event.key === 'Escape' || event.key === 'Tab') {
    if (event.key === 'Escape') event.preventDefault();
    closeTrackMenu(true);
    return;
  }
  if (!menu) return;
  if (event.key === 'ArrowRight' && event.target.id === 'menu-playlists') openPlaylistSubmenu(true);
  else if (event.key === 'ArrowLeft' && menu.id === 'track-playlists') {
    closePlaylistSubmenu();
    $('#menu-playlists').focus();
  } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
    const items = [...menu.querySelectorAll('button:not(:disabled):not([hidden])')];
    const index = items.indexOf(document.activeElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    items[(index + step + items.length) % items.length]?.focus();
  } else return;
  event.preventDefault();
});

function playlistMessage(message) {
  $('#playlist-message').textContent = message;
  $('#playlist-message').hidden = !message;
}

function playlistResult(message, failed = false) {
  const status = $('#playlist-result');
  status.textContent = message;
  status.classList.toggle('failed', failed);
  status.hidden = false;
}

async function editPlaylistTrack(track, destination, signal) {
  let urn = track.urn;
  if (!urn) {
    const data = await api('/api/resolve?' + new URLSearchParams({ url: track.url }), { signal });
    urn = data.track?.urn;
    if (!urn) throw new Error('SoundCloud не нашёл эту запись в каталоге.');
  }
  return api('/api/playlist-tracks', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...destination, track: urn }),
  });
}

async function changePlaylistFromMenu(track, playlist, remove = false) {
  closeTrackMenu(true);
  playlistResult('Сохраняем в SoundCloud…');
  try {
    const result = await editPlaylistTrack(track, { playlist: playlist.urn, ...(remove ? { remove } : {}) });
    if (!discovery.active && view.name === 'account' && account.selected?.urn === playlist.urn) {
      await loadAccountSection(account.section, account.selected);
    }
    const name = '«' + playlist.title + '»';
    playlistResult(remove
      ? (result.removed ? 'Трек убран из ' + name + '.' : 'В ' + name + ' уже нет этого трека.')
      : (result.added ? 'Трек добавлен в ' + name + '.' : 'Трек уже есть в ' + name + '.'));
  } catch (error) {
    playlistResult(error.message, true);
  }
}

function openSoundCloudPlaylist(track, create = false) {
  if (!account.connected) {
    if (catalogConfigured) account.error = 'Войдите в SoundCloud, чтобы добавлять треки в свои плейлисты.';
    showAccount();
    return;
  }
  playlistPicker = { track, create, controller: new AbortController(), next: null, saving: false };
  const select = $('#soundcloud-playlist');
  select.replaceChildren();
  $('#playlist-title').value = '';
  updatePlaylistChoice();
  $('#playlist-track').textContent = track.artist + ' · ' + track.title;
  $('#soundcloud-playlist-dialog').showModal();
  loadPlaylistChoices(playlistPicker);
}

async function loadPlaylistChoices(picker) {
  const signal = picker.controller.signal;
  const select = $('#soundcloud-playlist');
  const more = $('#more-soundcloud-playlists');
  const add = $('#save-to-playlist');
  select.disabled = more.disabled = add.disabled = true;
  more.hidden = true;
  playlistMessage('Загружаем ваши плейлисты…');
  try {
    const data = await libraryPage('playlists', signal, null, picker.next);
    signal.throwIfAborted();
    for (const list of data.playlists) {
      if (![...select.options].some(option => option.value === list.urn)) {
        select.add(new Option(list.title, list.urn));
      }
    }
    if (![...select.options].some(option => option.value === 'new')) {
      select.add(new Option('Новый приватный плейлист', 'new'));
    }
    if (picker.create) {
      select.value = 'new';
      picker.create = false;
    }
    picker.next = data.next;
    more.hidden = !picker.next;
    playlistMessage('');
    if (select.length) {
      select.disabled = false;
      select.focus();
    }
  } catch (error) {
    if (!signal.aborted) {
      more.hidden = false;
      playlistMessage(error.message);
    }
  } finally {
    if (!signal.aborted) {
      add.disabled = select.disabled = !select.length;
      more.disabled = false;
      updatePlaylistChoice();
    }
  }
}

function updatePlaylistChoice() {
  const select = $('#soundcloud-playlist');
  const title = $('#playlist-title');
  title.hidden = $('#playlist-title-label').hidden = select.value !== 'new';
  title.disabled = title.hidden || select.disabled;
  $('#save-to-playlist').textContent = title.hidden ? 'Добавить' : 'Создать и добавить';
}

$('#soundcloud-playlist').onchange = updatePlaylistChoice;
$('#more-soundcloud-playlists').onclick = () => loadPlaylistChoices(playlistPicker);
$('#cancel-playlist').onclick = () => $('#soundcloud-playlist-dialog').close();
$('#soundcloud-playlist-dialog').oncancel = event => {
  if (playlistPicker?.saving) event.preventDefault();
};
$('#soundcloud-playlist-dialog').onclose = () => {
  if ($('#soundcloud-playlist-dialog').open) return;
  playlistPicker?.controller.abort();
  playlistPicker = null;
};
$('#soundcloud-playlist-dialog form').onsubmit = async event => {
  event.preventDefault();
  const picker = playlistPicker;
  const select = $('#soundcloud-playlist');
  if (!picker || picker.saving || select.disabled || !select.value) return;
  const dialog = $('#soundcloud-playlist-dialog');
  const option = select.selectedOptions[0];
  const title = $('#playlist-title').value.trim();
  const isNew = option.value === 'new';
  if (isNew && !title) {
    playlistMessage('Введите название плейлиста.');
    return;
  }
  const signal = picker.controller.signal;
  const controls = [select, $('#save-to-playlist'), $('#cancel-playlist'), $('#more-soundcloud-playlists')];
  controls.forEach(control => { control.disabled = true; });
  updatePlaylistChoice();
  picker.saving = true;
  playlistMessage('Сохраняем в SoundCloud…');
  try {
    const result = await editPlaylistTrack(picker.track, isNew ? { title } : { playlist: option.value }, signal);
    signal.throwIfAborted();
    dialog.close();
    if (result.added && isNew) playlistPages.delete('playlists');
    if (result.added && !discovery.active && view.name === 'account' && (account.selected?.urn === option.value ||
        (isNew && account.section === playlistGridSection))) {
      loadAccountSection(account.section, account.selected);
    }
    playlistResult(result.added ? 'Трек добавлен в «' + (isNew ? title : option.text) + '» в SoundCloud.'
      : 'Трек уже есть в «' + option.text + '» в SoundCloud.');
  } catch (error) {
    if (!signal.aborted) playlistMessage(error.message);
  } finally {
    picker.saving = false;
    controls.forEach(control => { control.disabled = false; });
    updatePlaylistChoice();
  }
};

$('#home-brand').onclick = () => showOverview();
for (const item of document.querySelectorAll('.sidebar [data-view]')) {
  item.onclick = () => {
    if (item.dataset.view === 'account') {
      if (window.soundwaveAccess?.ready) $('#soundwave-account').click();
      else showAccount();
      return;
    }
    if (item.dataset.view === 'wave') {
      showWave();
      return;
    }
    if (item.dataset.view === 'discover') {
      showOverview();
      return;
    }
    if (item.dataset.view === 'collections') {
      showCollection(view.genre);
      return;
    }
  };
}
for (const [genre, label] of collectionGenres) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.collection = genre;
  button.textContent = label;
  button.onclick = () => showCollection(genre);
  $('#genres').append(button);
}
document.addEventListener('DOMContentLoaded', () => {
  playerMotion.init();
  updateGenreStrip = connectHorizontalScroll($('#genres'), $('#genre-previous'), $('#genre-next'));
  updateGenreTracks = connectHorizontalScroll($('#tracks'), $('#genre-tracks-previous'), $('#genre-tracks-next'));
});
$('#retry').onclick = () => {
  if (view.name === 'account') loadAccountSection(account.section, account.selected);
  else if (view.name === 'discover') showOverview();
  else if (view.name === 'search') runSearch(view.search);
  else showCollection(view.genre, true);
};
$('#history-open').onclick = () => showAccount('history', null);
$('#search').onsubmit = event => {
  event.preventDefault();
  const query = $('#query').value.trim();
  if (query) runSearch(query);
};
$('#query').oninput = event => {
  if (event.isComposing) return;
  const query = event.target.value.trim();
  if (query || view.name === 'search') runSearch(query, false, undefined, true);
};
for (const button of document.querySelectorAll('[data-search-kind]')) {
  button.onclick = () => {
    if (view.searchKind !== button.dataset.searchKind) runSearch($('#query').value.trim(), false, button.dataset.searchKind);
  };
}
for (const button of document.querySelectorAll('[data-following-kind]')) {
  button.onclick = () => {
    if (account.followingMode === button.dataset.followingKind) return;
    account.followingMode = button.dataset.followingKind;
    loadAccountSection('following');
  };
}
$('#following-refresh').onclick = () => loadAccountSection('following');
window.addEventListener('focus', () => {
  if (account.connected && view.name === 'account' && account.section === 'following' && !account.selected
      && !discovery.active && !view.loading && !paging.pending && !document.hidden && !$('dialog[open]')
      && window.scrollY < 10 && Date.now() - account.followingUpdated > 30000) loadAccountSection('following');
});
document.addEventListener('keydown', event => {
  if (!event.ctrlKey || event.altKey || event.shiftKey || !['KeyK', 'KeyF'].includes(event.code) || $('dialog[open]')) return;
  event.preventDefault();
  if (document.body.dataset.login === 'required') return;
  closeTrackMenu();
  $('#query').focus({preventScroll: true});
  $('#query').select();
});
$('#start-wave').onclick = () => {
  if (view.name === 'discover') {
    showWave();
    if (wave) return;
  }
  startWave();
};
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (view.name === 'discover' || view.name === 'wave')) prepareWave(overview);
});


function playerFetch(url, options = {}) {
  const headers = new Headers(options.headers);
  headers.set('X-Soundwave-Token', $('meta[name="soundwave-token"]').content);
  return fetch(url, { ...options, headers, mode: 'same-origin', redirect: 'error' });
}

// A 429 on a library request must not be followed by a burst of queued
// preloads from the same view. Audio, account management and writes are
// independent. Never replay a mutation or a profile-link request here.
let libraryWait = null;
// Only reads queued before a confirmed transport failure share the error.
// The next user request (including a retry on the same page) starts fresh.
let pendingLibrary = {};
// One native read-only worker can resolve known tracks while the library is
// busy. Rapid foreground clicks only issue the latest non-aborted lookup.
// Do not make a direct selection wait for a discarded speculative request.
let streamTail = Promise.resolve();
let prefetchTail = Promise.resolve();
let streamWait;
function limitedRequest(seconds) {
  const wait = seconds < 60 ? seconds + ' с' : Math.ceil(seconds / 60) + ' мин';
  return Object.assign(new Error('SoundCloud ограничил запросы. Повтори через ' + wait + '.'), {
    status:429, retryAfter:seconds,
  });
}
function libraryWaitSeconds() {
  if (!libraryWait || libraryWait.scope !== waveScope) return 0;
  return Math.max(0, Math.ceil((libraryWait.until - performance.now()) / 1000));
}
function afterLibraryLimit(signal, retry) {
  const seconds = libraryWaitSeconds();
  if (!seconds || seconds > 300 || signal.aborted) return false;
  const scope = waveScope;
  const timer = setTimeout(() => {
    if (signal.aborted || scope !== waveScope || !account.connected) return;
    const resume = () => {
      if (document.hidden || signal.aborted || scope !== waveScope || !account.connected) return;
      document.removeEventListener('visibilitychange', resume);
      if (!libraryWaitSeconds()) retry();
    };
    if (document.hidden) document.addEventListener('visibilitychange', resume, {signal});
    else resume();
  }, seconds * 1000 + 300);
  signal.addEventListener('abort', () => clearTimeout(timer), {once:true});
  return true;
}

async function drainApiQueue() {
  apiRunning = true;
  while (apiQueue.length) {
    await apiQueue.shift()();
  }
  apiRunning = false;
}

function api(url, { signal, priority = false, background: backgroundRequest = false, speculative = false, ownerScope, timeout, ...request } = {}) {
  const deadline = timeout === undefined ? null : new AbortController();
  const requestedScope = waveScope;
  const stream = url.startsWith('/api/stream?') && (!request.method || request.method === 'GET');
  function checkStreamOwner() {
    if (stream && requestedScope !== waveScope) {
      throw Object.assign(new Error('Профиль SoundCloud изменился. Открой список заново.'), {status:409});
    }
  }
  const batch = pendingLibrary;
  async function send() {
    signal?.throwIfAborted();
    deadline?.signal.throwIfAborted();
    checkStreamOwner();
    if (stream && speculative && streamWait?.scope === requestedScope && streamWait?.until > performance.now()) {
      throw limitedRequest(Math.ceil((streamWait.until - performance.now()) / 1000));
    }
    if (ownerScope !== undefined && (!ownerScope || ownerScope !== waveScope || !account.connected)) {
      throw new Error('Профиль SoundCloud изменился. Открой список заново.');
    }
    const library = /^\/api\/library(?:\?|$)/.test(url);
    const background = backgroundRequest || /^\/api\/(?:related|explore|trending|track-likes)(?:\?|$)/.test(url);
    const read = !request.method || request.method === 'GET';
    if (read && (library || background) && batch.error && batch.scope === requestedScope) throw batch.error;
    const remaining = read && (library || background) ? libraryWaitSeconds() : 0;
    if (remaining) throw limitedRequest(remaining);
    // Rust finishes accepted requests even after a controller cancels its fetch.
    const response = await playerFetch(url, { ...request, signal: deadline?.signal });
    const data = await response.json();
    signal?.throwIfAborted();
    checkStreamOwner();
    if (!response.ok) {
      if (response.status === 401 && window.soundwaveAccess?.ready) window.soundwaveAccess.recheck();
      if (response.status === 429 && Number.isSafeInteger(data.retryAfter) &&
          data.retryAfter > 0 && data.retryAfter <= 86400) {
        if (stream) streamWait = {scope:requestedScope, until:performance.now() + data.retryAfter * 1000};
        if ((library || backgroundRequest) && read && requestedScope === waveScope) {
          libraryWait = {scope:requestedScope, until:performance.now() + data.retryAfter * 1000};
        }
        throw limitedRequest(data.retryAfter);
      }
      const error = new Error(data.error || 'SoundCloud не ответил.');
      error.status = response.status;
      error.retryable = data.retryable === true;
      error.connection = data.connection === true || response.status === 451 || response.status === 504;
      if (library && read && error.connection && requestedScope === waveScope) {
        batch.scope = requestedScope;
        batch.error = error;
        if (batch === pendingLibrary) pendingLibrary = {};
      }
      throw error;
    }
    return data;
  }
  return new Promise((resolve, reject) => {
    const timer = deadline && setTimeout(() => {
      const error = new Error('SoundCloud не успел подготовить поток.');
      deadline.abort(error);
      reject(error);
    }, timeout);
    const job = () => send().then(resolve, reject).finally(() => clearTimeout(timer));
    if (stream) {
      if (speculative) prefetchTail = prefetchTail.then(job, job);
      else streamTail = streamTail.then(job, job);
      return;
    }
    if (priority) apiQueue.unshift(job);
    else apiQueue.push(job);
    if (!apiRunning) drainApiQueue();
  });
}

function libraryPage(section, signal, urn, next) {
  const query = new URLSearchParams({ section });
  if (urn) query.set('urn', urn);
  if (next) query.set(next.key, next.value);
  return api('/api/library?' + query, { signal });
}

// Subscription feeds can contain only one upload per artist. Fill thin
// feeds from recent public uploads, with a small fixed budget for the tab.
// Never request audio or walk the entire follower list in the background.
function releaseOrder(track) {
  const match = /^(\d{4})(?:[-/](\d{2})[-/](\d{2}))?(?:[T ](\d{2}:\d{2}:\d{2}))?/.exec(track.date || '');
  return match ? match[1] + (match[2] || '00') + (match[3] || '00') + (match[4] || '') : '';
}

function newestReleases(items) {
  const list = [];
  appendTracks(list, (items || []).map(normalizeTrack)
    .filter(track => track && isFullTrack(track) && !track.private));
  return list.sort((a,b) => releaseOrder(b).localeCompare(releaseOrder(a)));
}

async function subscriptionReleases(signal, next) {
  const feed = await libraryPage('following-tracks', signal, null, next);
  signal.throwIfAborted();
  const tracks = newestReleases(feed.tracks);
  if (next || feed.next && tracks.length >= 12) return { tracks, next: feed.next };

  const counts = new Map(), owners = new Map();
  for (const track of tracks) {
    const artist = track.artistInfo;
    if (!artist) continue;
    owners.set(artist.urn, artist);
    counts.set(artist.urn, (counts.get(artist.urn) || 0) + 1);
  }
  // Prefer known authors in the feed, then other recent subscriptions.
  for (const artist of account.followings) owners.set(artist.urn, artist);
  if (!owners.size && !tracks.length && !feed.next) {
    const page = await libraryPage('following', signal);
    signal.throwIfAborted();
    for (const artist of discovery.mergeFollowings([], page.artists)) owners.set(artist.urn, artist);
  }
  const sparse = [...owners.values()].filter(a => (counts.get(a.urn) || 0) < 3);
  if (tracks.length < 12 || counts.size && tracks.length <= counts.size * 2) {
    for (const artist of sparse.slice(0, 3)) {
      signal.throwIfAborted();
      try {
        const query = new URLSearchParams({ kind: 'latest', urn: artist.urn });
        const page = await api('/api/explore?' + query, { signal });
        signal.throwIfAborted();
        const extra = newestReleases(page.tracks).filter(t => t.artistInfo?.urn === artist.urn);
        const existing = tracks.filter(t => t.artistInfo?.urn === artist.urn);
        const before = existing.length;
        appendTracks(existing, extra);
        appendTracks(tracks, existing.slice(before, 3));
      } catch (error) {
        if (signal.aborted || error.status === 401) throw error;
        if (error.status === 429 || error.connection || !error.status) {
          if (!tracks.length) throw error;
          break;
        }
      }
    }
  }
  tracks.sort((a,b) => releaseOrder(b).localeCompare(releaseOrder(a)));
  return { tracks, next: feed.next };
}

function accountMessage() {
  if (account.error) return account.error;
  if (!account.checked) return 'Проверяем подключение…';
  if (!catalogConfigured) return 'Для входа нужен ключ API, одобренный SoundCloud. Инструкция есть в README архива.';
  if (account.exchanging) return 'Ответ от браузера получен. Подключаем аккаунт SoundCloud…';
  if (account.pending) return 'Войдите на странице SoundCloud в браузере. Библиотека загрузится автоматически.';
  if (!account.connected) return 'Подключите аккаунт, чтобы открыть лайки, плейлисты и историю.';
  if (account.busy || view.loading) return 'Загружаем библиотеку SoundCloud…';
  if (account.section === 'following' && !account.selected && account.followingMode === 'artists') {
    return account.followings.length || hasNextPage() ? '' : 'Здесь появятся артисты, на которых вы подписаны.';
  }
  if (account.tracks.some(isFullTrack) || account.playlists.length || hasNextPage()) return '';
  if (account.section === 'following' && !account.selected) return 'Здесь появятся новые релизы артистов из ваших подписок.';
  return account.section === playlistGridSection ? 'Здесь пока нет плейлистов.' : 'На этой странице нет доступных полных треков.';
}

function clearProfile() {
  window.soundwaveMix?.reset();
  libraryWait = null;
  pendingLibrary = {};
  dismissInterestNotice();
  discovery.clearAccount();
  stopAccountPlayback();
  setWaveProfile(null);
  if (overview) {
    overview.recent = [];
    overview.playlists = [];
    overview.related = null;
    overview.sources = null;
  }
  account.profileRequest?.abort();
  account.profileRequest = null;
  account.username = '';
  account.avatar = '';
  account.followings = [];
  account.followingMode = 'artists';
  account.followingUpdated = 0;
  renderProfile();
}

function loadProfile() {
  if (!account.connected || waveScope) return;
  if (account.profileRequest) return account.profileRequest.promise;
  const request = new AbortController();
  account.profileRequest = request;
  request.promise = api('/api/profile', { signal: request.signal }).then(profile => {
    if (request.signal.aborted || !account.connected) return;
    if (profile.waveScope) {
      setWaveProfile(profile.waveScope);
      if (view.name === 'discover' || view.name === 'wave') prepareWave(overview);
    }
    account.username = profile.username || '';
    account.avatar = coverUrl(profile.avatar_url) || '';
    renderProfile();
    if (overview?.related) discovery.refreshRecommendations(overview);
  }).catch(() => {
    // A missing profile must never block the library. Retry on the next visit.
  }).finally(() => {
    if (account.profileRequest === request) account.profileRequest = null;
  });
  return request.promise;
}

function renderProfile() {
  const name = account.connected ? account.username : '';
  const nickname = window.soundwaveAccess?.username;
  const label = nickname ? 'Аккаунт soundwave · ' + nickname + (window.soundwaveVape?.enabled() ? ' · вейп' : '')
    : name || (account.connected ? 'Мой SoundCloud' : 'Войти в SoundCloud');
  const initial = Array.from(name)[0]?.toLocaleUpperCase() || '';
  $('#profile-name').textContent = nickname || name || 'Мой SoundCloud';
  $('#profile-note').textContent = nickname ? 'SoundCloud · ' + name : name ? 'Мой SoundCloud' : account.connected ? 'Библиотека' : 'Войти в аккаунт';
  $('.profile-button').title = label;
  $('.profile-button').setAttribute('aria-label', !nickname && name ? 'Мой SoundCloud, ' + name : label);
  $('#profile-initial').textContent = initial;
  $('#profile-avatar .glyph').hidden = Boolean(initial);
  $('#settings-username').textContent = nickname || name || 'soundwave';
  $('#settings-profile').title = nickname ? 'Открыть аккаунт soundwave' : 'Открыть Мой SoundCloud';
  $('#settings-initial').textContent = initial || 'S';
  $('#settings-account').textContent = nickname ? 'SoundCloud · ' + name : account.connected ? 'Мой SoundCloud' : 'Войти в аккаунт';

  const src = account.connected ? account.avatar : '';
  for (const host of [$('#profile-avatar'), $('#settings-avatar')]) {
    if (host.dataset.avatar === src) continue;
    host.dataset.avatar = src;
    host.querySelector('img')?.remove();
    if (!src) continue;
    const photo = new Image();
    photo.className = 'account-avatar';
    photo.alt = '';
    // The native loader only queues visible images. Leave the initial
    // readable while the CDN request is pending, including a mirror retry.
    if (globalThis.__native) photo.style.background = 'transparent';
    else photo.hidden = true;
    photo.decoding = 'async';
    photo.addEventListener('load', () => {
      photo.hidden = false;
      photo.style.removeProperty('background');
    }, { once: true });
    host.append(photo);
    setCoverImage(photo, src);
  }
}

function renderAccount(shown, append = false) {
  renderProfile();
  $('#account-pane').hidden = !shown;
  $('#account-back').hidden = !shown || !account.selected;
  $('#playlist-delete').hidden = !shown || !isMyPlaylist(account.selected);
  let sectionName = '';
  for (const button of document.querySelectorAll('[data-account-section]')) {
    const active = shown && account.connected && button.dataset.accountSection ===
      (account.selected ? playlistGridSection : account.section);
    button.setAttribute('aria-pressed', String(active));
    if (active) sectionName = button.getAttribute('aria-label');
  }
  if (!shown) return;
  $('#signin-card').hidden = account.connected;
  $('#signin-heading').textContent = account.exchanging ? 'Завершаем вход'
    : account.pending ? 'Ждём подтверждения' : 'Вход в SoundCloud';
  $('#signin-state').textContent = accountMessage();
  $('#signin-actions').hidden = !account.pending;
  $('#connect').hidden = account.pending;
  $('#connect').disabled = !catalogConfigured || account.busy;
  $('#copy-login').disabled = !account.loginUrl;
  $('#copy-login').hidden = account.exchanging;
  $('#cancel-login').disabled = account.busy;
  $('#api-help').hidden = !account.checked || catalogConfigured;
  if (!account.loginUrl) {
    $('#login-link').hidden = true;
    $('#login-link').value = '';
  }
  renderAccountPlaylistGrid(append);
  return sectionName;
}

async function accountState() {
  clearTimeout(accountPoll);
  try {
    const data = await api('/api/status', { priority: account.pending });
    catalogConfigured = data.configured;
    const wasPending = account.pending;
    account.pending = data.pending;
    account.exchanging = data.exchanging === true;
    account.loginUrl = data.authorization_url || '';
    const changed = account.connected !== data.connected;
    if (changed) {
      cache.clear();
      likes = newLikesState();
      resetPlaylistLibrary();
    }
    account.connected = data.connected;
    if (changed) clearProfile();
    account.error = data.error || '';
    if (account.connected && wasPending) {
      showAccount();
      return;
    }
    if (changed && view.name === 'discover') showOverview();
    else if (changed && view.name !== 'account' && view.name !== 'wave') renderAccount(false);
    if (changed && account.connected) loadProfile();
    if (account.pending) accountPoll = setTimeout(accountState, 700);
  } catch (error) {
    account.error = error.message;
    if (account.pending) accountPoll = setTimeout(accountState, 1000);
  } finally {
    account.checked = true;
    if (view.name === 'account' || view.name === 'wave') render();
    if (view.name === 'discover' && overview) {
      render();
      renderPlaylistShelf();
    }
  }
}

function showAccount(section = account.section, playlist = account.selected) {
  view.name = 'account';
  view.loading = false;
  if (!account.connected) {
    account.section = section;
    account.selected = null;
    beginTask();
    render();
    return;
  }
  loadAccountSection(section, playlist);
  loadProfile();
}

async function loadAccountSection(section, playlist = null, append = false, autoRetry = true) {
  if (!account.connected) return;
  const signal = append ? view.task.signal : beginTask();
  const next = append ? account.next : null;
  const following = section === 'following' && !playlist;
  const artists = following && account.followingMode === 'artists';
  const releases = following && !artists;
  const source = playlist ? 'playlist' : section;
  const scheduleRetry = () => {
    if (append || !autoRetry || !afterLibraryLimit(signal, () => loadAccountSection(section, playlist, false, false))) return false;
    account.error = 'SoundCloud ограничил запросы. Повторим загрузку через ' + libraryWaitSeconds() + ' с.';
    return true;
  };
  account.section = section;
  account.selected = playlist;
  account.error = '';
  account.connectionError = false;
  view.loading = !append;
  if (!append) {
    window.scrollTo(0, 0);
    account.next = null;
    account.tracks = [];
    account.playlists = [];
    if (!releases) account.followings = [];
    render();
  }
  try {
    const data = section === playlistGridSection ? await readPlaylistGrid(signal, append)
      : releases ? await subscriptionReleases(signal, next)
      : await libraryPage(source, signal, playlist?.urn, next);
    signal.throwIfAborted();
    if (following) account.followingUpdated = Date.now();
    if (artists) {
      const previous = account.followings.length;
      account.followings = discovery.mergeFollowings(account.followings, data.artists);
      // A plain /me/followings array needs an inferred offset. Stop when a
      // subsequent page repeats the same people instead of scrolling forever.
      account.next = append && previous === account.followings.length && data.next?.key === 'offset'
        ? null : nextCursor(data.next, paging.seen);
    } else if (section === playlistGridSection) {
      account.playlists = data.playlists;
      account.next = data.next;
      account.connectionError = Boolean(data.connectionError);
      // Keep the loaded cards and the cursors in playlistPages. Pause the
      // scroll observer until the scheduled read of failed sources completes.
      if (data.error && scheduleRetry()) account.next = null;
      else if (data.error && data.next) paging.error = data.error;
      else account.error = data.error || '';
    } else {
      const tracks = releases ? data.tracks : uniqueTracks(data.tracks.map(normalizeTrack));
      rememberTrackLikes(tracks, section === 'likes' && !playlist);
      const oldLength = account.tracks.length;
      appendTracks(account.tracks, tracks);
      if (releases && append) {
        account.tracks.sort((a,b) => releaseOrder(b).localeCompare(releaseOrder(a)));
      }
      account.next = releases && append && oldLength === account.tracks.length && tracks.length && data.next?.key === 'offset'
        ? null : nextCursor(data.next, paging.seen);
    }
  } catch (error) {
    if (!signal.aborted) {
      if (append && error.status !== 401) paging.error = error.message;
      else account.error = error.message;
      account.connectionError = Boolean(error.connection);
      if (error.status === 429) scheduleRetry();
      if (error.status === 401) {
        account.connected = false;
        clearProfile();
        account.tracks = [];
        account.playlists = [];
        account.selected = null;
        account.next = null;
        likes = newLikesState();
        resetPlaylistLibrary();
        stopAccountPlayback();
      }
    }
  } finally {
    if (!signal.aborted) {
      paging.pending = false;
      view.loading = false;
      render(true, append && account.connected && !releases);
    }
  }
}

function stopAccountPlayback() {
  if (playback.fromAccount) stopPlayback();
}

$('#connect').onclick = async () => {
  account.busy = true;
  account.error = '';
  render();
  try {
    const data = await api('/api/login', { method: 'POST' });
    account.pending = true;
    account.loginUrl = data.authorization_url || '';
    accountState();
  } catch (error) {
    account.error = error.message;
  } finally {
    account.busy = false;
    if (view.name === 'account') render();
  }
};
$('#copy-login').onclick = async () => {
  if (!account.loginUrl) return;
  try {
    await navigator.clipboard.writeText(account.loginUrl);
    $('#copy-login').textContent = 'Ссылка скопирована';
  } catch {
    const input = $('#login-link');
    input.value = account.loginUrl;
    input.hidden = false;
    input.select();
  }
};
async function disconnectLocalAccount() {
  view.task?.abort();
  account.busy = true;
  render();
  try {
    const data = await api('/api/disconnect', { method: 'POST' });
    Object.assign(account, {
      connected: false, pending: false, exchanging: false, username: '', selected: null, tracks: [], playlists: [],
      next: null, loginUrl: '', error: data.revoked ? '' : 'Локальная сессия закрыта. Не удалось подтвердить отзыв доступа в SoundCloud.',
    });
    clearProfile();
    $('#copy-login').textContent = 'Скопировать ссылку';
    cache.clear();
    likes = newLikesState();
    resetPlaylistLibrary();
  } finally {
    account.busy = false;
    render();
  }
}
$('#cancel-login').onclick = async () => {
  account.busy = true;
  render();
  try {
    await api('/api/cancel-login', { method: 'POST', priority: true });
    $('#copy-login').textContent = 'Скопировать ссылку';
    await accountState();
  } catch (error) {
    account.error = error.message;
  } finally {
    account.busy = false;
    if (view.name === 'account') render();
  }
};
for (const button of document.querySelectorAll('[data-account-section]')) {
  button.onclick = () => {
    const section = button.dataset.accountSection;
    if (section === playlistGridSection) playlistPages.clear();
    if (section === 'following') account.followingMode = 'artists';
    showAccount(section, null);
  };
}
$('#account-back').onclick = () => loadAccountSection(playlistGridSection);

discovery.init();
if (document.body.dataset.login !== 'required') {
  render();
  accountState().then(() => {
    if (view.name === 'discover' && !view.task) showOverview();
  });
}
