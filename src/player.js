'use strict';

const $ = selector => document.querySelector(selector);
const collections = {
  electronic: { name: 'Buzzing Electronic', slug: 'buzzing-playlists/sets/buzzing-electronic' },
  'hip-hop': { name: 'Buzzing Hip-Hop', slug: 'buzzing-playlists/sets/buzzing-hip-hop' },
  indie: { name: 'Buzzing Indie', slug: 'buzzing-playlists/sets/buzzing-indie' },
  'r-b': { name: 'Buzzing R&B', slug: 'buzzing-playlists/sets/buzzing-r-b' },
  pop: { name: 'Buzzing Pop', slug: 'buzzing-playlists/sets/buzzing-pop' },
  metal: { name: 'Buzzing Metal', slug: 'buzzing-playlists/sets/buzzing-metal' },
  chill: { name: 'Chill Music', slug: 'good_playlists/sets/chill-music' },
};
const libraryKey = 'soundcloud-library-v2';
const cache = new Map();
const library = readLibrary();
const view = {
  name: 'discover', genre: 'electronic', playlist: library.playlists[0]?.id,
  search: '', results: [], next: null, message: '', loading: false, task: null,
};
const playback = { queue: [], index: -1, widget: null, ready: false, fromAccount: false };
const account = {
  checked: false, connected: false, pending: false, username: '', section: 'likes',
  tracks: [], playlists: [], next: null, selected: null, error: '', busy: false, loginUrl: '',
};
let catalogConfigured = false;
let widgetScript;
let trackForDialog;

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
    return url.protocol === 'https:' && url.hostname.endsWith('.sndcdn.com') ? url.href : null;
  } catch {
    return null;
  }
}

function normalizeTrack(raw, includeUnavailable = false) {
  if (!raw || typeof raw !== 'object') return null;
  const playable = raw.streamable !== false && raw.access !== 'blocked' && raw.playable !== false;
  if (!playable && !includeUnavailable) return null;
  const url = soundUrl(raw.url || raw.permalink_url);
  if (!url || typeof raw.title !== 'string' || !raw.title.trim()) return null;
  return {
    url,
    playable,
    private: raw.private === true || new URL(url).searchParams.has('secret_token'),
    title: raw.title,
    artist: String(raw.artist || raw.user?.username || 'SoundCloud'),
    artwork: coverUrl(raw.artwork || raw.artwork_url || raw.user?.avatar_url),
    duration: Number.isFinite(raw.duration) && raw.duration > 0 ? raw.duration : null,
  };
}

function uniqueTracks(tracks) {
  return [...new Map(tracks.filter(Boolean).map(track => [track.url, track])).values()];
}

function readLibrary() {
  try {
    const raw = JSON.parse(localStorage.getItem(libraryKey) || 'null');
    if (raw && Array.isArray(raw.favorites) && Array.isArray(raw.playlists)) {
      return {
        favorites: uniqueTracks(raw.favorites.map(item => normalizeTrack(item))),
        playlists: raw.playlists
          .filter(p => p && typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.tracks))
          .map(p => ({ id: p.id, name: p.name, tracks: uniqueTracks(p.tracks.map(item => normalizeTrack(item))) })),
      };
    }
    const old = JSON.parse(localStorage.getItem('soundcloud-library-v1') || '[]');
    const favorites = Array.isArray(old) ? old.filter(link => typeof link === 'string').map(link => {
      const url = soundUrl(link);
      if (!url) return null;
      const parts = new URL(url).pathname.split('/').filter(Boolean);
      return normalizeTrack({ url, artist: parts[0], title: parts.at(-1).replaceAll('-', ' ') });
    }) : [];
    return { favorites: uniqueTracks(favorites), playlists: [] };
  } catch {
    return { favorites: [], playlists: [] };
  }
}

function saveLibrary() {
  try {
    localStorage.setItem(libraryKey, JSON.stringify(library));
    return true;
  } catch {
    return false;
  }
}

function setStatus(message) {
  $('#status').textContent = message;
  $('#status').hidden = !message;
}

function sdk() {
  if (!widgetScript) {
    widgetScript = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://w.soundcloud.com/player/api.js';
      const timeout = setTimeout(fail, 7000);
      function fail() {
        clearTimeout(timeout);
        script.remove();
        widgetScript = null;
        reject(new Error('SoundCloud не ответил.'));
      }
      script.onload = () => {
        if (!window.SC?.Widget) return fail();
        clearTimeout(timeout);
        resolve(window.SC.Widget);
      };
      script.onerror = fail;
      document.head.append(script);
    });
  }
  return widgetScript;
}

function playerUrl(url, autoplay) {
  const player = new URL('https://w.soundcloud.com/player/');
  player.search = new URLSearchParams({
    url, auto_play: String(autoplay), visual: 'false', color: '#ff955d',
  });
  return player.href;
}

function makeFrame(url, autoplay, title) {
  const frame = document.createElement('iframe');
  frame.title = title;
  frame.src = playerUrl(url, autoplay);
  if (autoplay) frame.allow = 'autoplay';
  return frame;
}

async function collectionTracks(key, signal) {
  if (cache.has(key)) return cache.get(key);
  const Widget = await sdk();
  signal.throwIfAborted();
  const url = 'https://soundcloud.com/' + collections[key].slug;
  const tracks = await new Promise((resolve, reject) => {
    const frame = makeFrame(url, false, collections[key].name);
    $('#collection-widget').append(frame);
    const widget = Widget(frame);
    const timeout = setTimeout(() => finish(null, new Error('Подборка SoundCloud не загрузилась.')), 12000);
    function onAbort() { finish(null, signal.reason); }
    function finish(tracks, error) {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
      widget.unbind(Widget.Events.READY);
      widget.unbind(Widget.Events.ERROR);
      frame.remove();
      if (error) reject(error);
      else resolve(tracks);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    widget.bind(Widget.Events.ERROR, () => finish(null, new Error('Подборка SoundCloud недоступна.')));
    widget.bind(Widget.Events.READY, () => widget.getSounds(sounds => {
      const items = uniqueTracks(Array.isArray(sounds) ? sounds.map(item => normalizeTrack(item)) : []);
      if (items.length) finish(items);
      else finish(null, new Error('В этой подборке нет доступных треков.'));
    }));
  });
  cache.set(key, tracks);
  return tracks;
}

function beginTask() {
  view.task?.abort();
  view.task = new AbortController();
  return view.task.signal;
}

async function showCollection(key, refresh = false) {
  const signal = beginTask();
  if (refresh) cache.delete(key);
  view.name = 'discover';
  view.genre = key;
  view.loading = true;
  view.message = '';
  render();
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

function searchLocal(query) {
  const terms = query.toLocaleLowerCase().split(/\s+/u);
  const tracks = uniqueTracks([
    ...Array.from(cache.values()).flat(),
    ...library.favorites,
    ...library.playlists.flatMap(playlist => playlist.tracks),
  ]);
  return tracks.filter(track => {
    const text = (track.title + ' ' + track.artist).toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  });
}

async function runSearch(query, append = false) {
  const signal = beginTask();
  const next = append ? view.next : null;
  view.name = 'search';
  view.search = query;
  view.message = '';
  view.loading = true;
  if (!append) {
    view.next = null;
    view.results = searchLocal(query);
  }
  render();
  try {
    if (catalogConfigured) {
      const params = new URLSearchParams({ q: query });
      if (next) params.set(next.key, next.value);
      const result = await fetch('/api/catalog?' + params, { signal });
      const data = await result.json();
      signal.throwIfAborted();
      if (!result.ok) throw new Error(data.error);
      const tracks = data.tracks.map(item => normalizeTrack(item));
      view.results = uniqueTracks(append ? [...view.results, ...tracks] : tracks);
      view.next = data.next;
    } else {
      for (const key of Object.keys(collections)) {
        if (cache.has(key)) continue;
        try {
          await collectionTracks(key, signal);
        } catch {
          signal.throwIfAborted();
          continue;
        }
        signal.throwIfAborted();
        view.results = searchLocal(query);
        render();
      }
    }
  } catch (error) {
    if (!signal.aborted) view.message = error.message;
  } finally {
    if (!signal.aborted) {
      view.loading = false;
      render(true);
    }
  }
}

function selectedPlaylist() {
  return library.playlists.find(playlist => playlist.id === view.playlist);
}

function visibleTracks() {
  switch (view.name) {
    case 'discover': return cache.get(view.genre) || [];
    case 'account': return account.tracks;
    case 'favorites': return library.favorites;
    case 'playlists': return selectedPlaylist()?.tracks || [];
    case 'search': return view.results;
    default: return [];
  }
}

function durationText(milliseconds) {
  if (!milliseconds) return '';
  const seconds = Math.floor(milliseconds / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

function action(symbol, label, active) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'track-action';
  button.textContent = symbol;
  button.setAttribute('aria-label', label);
  button.title = label;
  if (active !== undefined) button.setAttribute('aria-pressed', String(active));
  return button;
}

function favoriteButton(track, index) {
  const liked = library.favorites.some(favorite => favorite.url === track.url);
  const like = action(liked ? '♥' : '♡', liked ? 'Убрать из избранного' : 'В избранное', liked);
  like.onclick = () => {
    library.favorites = liked ? library.favorites.filter(item => item.url !== track.url) : [...library.favorites, track];
    const saved = saveLibrary();
    if (view.name === 'favorites') {
      render();
      ($('#tracks li:nth-child(' + (index + 1) + ') button') || $('[data-view="favorites"]')).focus();
    } else {
      like.replaceWith(trackRow(track, tracks, index).children[2]);
      document.activeElement?.focus();
    }
    if (!saved) setStatus('Избранное сохранено только до закрытия приложения.');
  };

  return like;
}

function trackRow(track, tracks, index) {
  const row = document.createElement('li');
  row.className = 'track';
  const play = document.createElement('button');
  play.className = 'track-play';
  play.type = 'button';
  play.title = track.playable === false ? 'Трек недоступен для воспроизведения' : 'Воспроизвести ' + track.title;
  play.disabled = track.playable === false;
  play.setAttribute('aria-current', String(playback.queue[playback.index]?.url === track.url));

  const cover = document.createElement('span');
  cover.className = 'cover';
  cover.setAttribute('aria-hidden', 'true');
  cover.textContent = '♪';
  if (track.artwork) {
    const img = document.createElement('img');
    img.src = track.artwork;
    img.decoding = 'async';
    img.loading = 'lazy';
    img.alt = '';
    img.addEventListener('error', () => img.remove(), { once: true });
    cover.append(img);
  }
  const text = document.createElement('span');
  text.className = 'track-text';
  const title = document.createElement('strong');
  title.textContent = track.title;
  const artist = document.createElement('span');
  artist.className = 'artist';
  artist.textContent = track.artist;
  text.append(title, artist);
  play.append(cover, text);
  play.onclick = () => {
    playback.fromAccount = view.name === 'account';
    playback.queue = tracks.filter(item => item.playable !== false);
    playAt(playback.queue.findIndex(item => item.url === track.url));
  };

  const length = document.createElement('span');
  length.className = 'duration';
  length.textContent = durationText(track.duration);
  const like = favoriteButton(track, index);
  like.disabled = track.private;
  if (track.private) like.title = 'Приватный трек остаётся в библиотеке SoundCloud';
  const inPlaylist = view.name === 'playlists';
  const more = action(inPlaylist ? '−' : '+', inPlaylist ? 'Удалить из плейлиста' : 'Добавить в плейлист');
  more.disabled = track.private;
  more.onclick = () => {
    if (!inPlaylist) {
      openPlaylistDialog(track);
      return;
    }
    const playlist = selectedPlaylist();
    playlist.tracks = playlist.tracks.filter(item => item.url !== track.url);
    const saved = saveLibrary();
    render();
    ($('#tracks li:nth-child(' + (index + 1) + ') button') || $('#playlist')).focus();
    if (!saved) setStatus('Изменения сохранены только до закрытия приложения.');
  };
  row.append(play, length, like, more);
  return row;
}

function render(keepFocus = false) {
  const focused = keepFocus ? document.activeElement : null;
  const tracks = visibleTracks();
  const discover = view.name === 'discover';
  const playlists = view.name === 'playlists';
  const search = view.name === 'search';
  const myAccount = view.name === 'account';
  for (const item of document.querySelectorAll('[data-view]')) {
    if (item.dataset.view === view.name) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  $('#genres').hidden = !discover;
  renderAccount(myAccount);
  for (const button of document.querySelectorAll('[data-collection]')) {
    button.setAttribute('aria-pressed', String(button.dataset.collection === view.genre));
  }
  $('#new-playlist').hidden = !playlists;
  $('#playlist-pane').hidden = !playlists || !library.playlists.length;
  if (playlists) {
    const select = $('#playlist');
    select.replaceChildren(...library.playlists.map(playlist => new Option(playlist.name, playlist.id)));
    select.value = view.playlist || '';
  }
  $('#heading').textContent = discover ? 'Обзор' : playlists ? 'Плейлисты' : search ? 'Поиск' : myAccount ? 'Мой SoundCloud' : 'Избранное';
  $('#subtitle').textContent = discover ? collections[view.genre].name + ' · SoundCloud'
    : playlists ? selectedPlaylist()?.name || 'Моя медиатека'
    : search ? (catalogConfigured ? 'Каталог SoundCloud' : 'Подборки SoundCloud и моя медиатека') + ' · ' + view.search
    : myAccount ? account.selected?.title || account.username || 'Библиотека аккаунта'
    : 'Моя медиатека';

  const empty = discover ? 'В подборке нет треков.' : playlists ? 'Добавьте треки в плейлист из обзора или поиска.'
    : search ? 'Треки не найдены.' : 'Отметьте трек сердцем, и он появится здесь.';
  setStatus(myAccount ? (account.connected ? accountMessage() : '')
    : view.message || (view.loading ? (search ? 'Идёт поиск…' : 'Загружаем подборку SoundCloud…') : tracks.length ? '' : empty));
  $('#retry').hidden = !discover || !view.message;
  $('#tracks').classList.toggle('grid', search || discover);
  $('#tracks').replaceChildren(...tracks.map((track, index) => trackRow(track, tracks, index)));
  $('#more').hidden = !(search && view.next || myAccount && account.next);
  $('#more').disabled = view.loading || (myAccount && account.busy);
  if (focused?.isConnected && !focused.hidden && !focused.disabled) focused.focus();
}

function updatePlaybackHighlight() {
  const selected = playback.queue[playback.index]?.url;
  const tracks = visibleTracks();
  document.querySelectorAll('.track-play').forEach((button, index) => {
    button.setAttribute('aria-current', String(tracks[index]?.url === selected));
  });
}

function playAt(index) {
  const track = playback.queue[index];
  if (!track) return;
  playback.index = index;
  $('#playing-title').textContent = track.title;
  $('#playing-artist').textContent = track.artist;
  $('#previous').disabled = index === 0;
  $('#next').disabled = index === playback.queue.length - 1;
  $('#now-playing').hidden = false;
  document.body.classList.add('has-player');
  updatePlaybackHighlight();

  if (playback.widget && playback.ready) {
    playback.ready = false;
    const widget = playback.widget;
    $('#player iframe').title = 'SoundCloud — ' + track.title;
    widget.load(encodeURIComponent(track.url), {
      auto_play: true,
      visual: false,
      callback: () => { if (playback.widget === widget) playback.ready = true; },
    });
    return;
  }
  const frame = makeFrame(track.url, true, 'SoundCloud — ' + track.title);
  $('#player').replaceChildren(frame);
  playback.widget = null;
  playback.ready = false;
  sdk().then(Widget => {
    if (!frame.isConnected) return;
    const widget = Widget(frame);
    playback.widget = widget;
    widget.bind(Widget.Events.READY, () => { playback.ready = true; });
    widget.bind(Widget.Events.FINISH, () => {
      if (frame.isConnected) playAt(playback.index + 1);
    });
  }).catch(() => { /* The embedded player has its own controls. */ });
}

function openPlaylistDialog(track) {
  trackForDialog = track;
  const dialog = $('#playlist-dialog');
  const existing = $('#existing-playlist');
  $('#dialog-title').textContent = track ? 'Добавить в плейлист' : 'Создать плейлист';
  existing.replaceChildren(new Option('Новый плейлист', ''), ...library.playlists.map(p => new Option(p.name, p.id)));
  existing.hidden = $('#existing-label').hidden = !track || !library.playlists.length;
  $('#playlist-name').value = '';
  $('#playlist-name').disabled = false;
  $('#dialog-error').hidden = true;
  dialog.showModal();
  (existing.hidden ? $('#playlist-name') : existing).focus();
}

$('#existing-playlist').onchange = event => {
  $('#playlist-name').disabled = Boolean(event.target.value);
};
$('#playlist-dialog form').onsubmit = event => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  const existing = $('#existing-playlist').value;
  let playlist = library.playlists.find(p => p.id === existing);
  if (!playlist) {
    const name = $('#playlist-name').value.trim();
    if (!name) {
      $('#dialog-error').textContent = 'Введите название плейлиста.';
      $('#dialog-error').hidden = false;
      $('#playlist-name').focus();
      return;
    }
    playlist = { id: crypto.randomUUID(), name, tracks: [] };
    library.playlists.push(playlist);
  }
  if (trackForDialog && !playlist.tracks.some(t => t.url === trackForDialog.url)) playlist.tracks.push(trackForDialog);
  view.playlist = playlist.id;
  const saved = saveLibrary();
  $('#playlist-dialog').close();
  if (view.name === 'playlists') render();
  setStatus(saved ? (trackForDialog ? 'Трек в плейлисте «' + playlist.name + '».' : 'Плейлист создан.') : 'Плейлист сохранён только до закрытия приложения.');
};

for (const item of document.querySelectorAll('[data-view]')) {
  item.onclick = () => {
    if (item.dataset.view === 'account') {
      showAccount();
      return;
    }
    if (item.dataset.view === 'discover') {
      showCollection(view.genre);
      return;
    }
    view.task?.abort();
    view.name = item.dataset.view;
    view.loading = false;
    view.message = '';
    render();
  };
}
for (const item of document.querySelectorAll('[data-collection]')) {
  item.onclick = () => showCollection(item.dataset.collection);
}
$('#retry').onclick = () => showCollection(view.genre, true);
$('#search').onsubmit = event => {
  event.preventDefault();
  const query = $('#query').value.trim();
  if (query) runSearch(query);
};
$('#more').onclick = () => {
  if (view.name === 'account') loadAccountSection(account.section, account.selected, true);
  else runSearch(view.search, true);
};
$('#playlist').onchange = event => {
  view.playlist = event.target.value;
  render(true);
};
$('#new-playlist').onclick = () => openPlaylistDialog(null);
$('#previous').onclick = () => playAt(playback.index - 1);
$('#next').onclick = () => playAt(playback.index + 1);


async function api(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'SoundCloud не ответил.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function accountMessage() {
  if (account.error) return account.error;
  if (!account.checked) return 'Проверяем подключение…';
  if (!catalogConfigured) return 'Для входа нужен ключ API, одобренный SoundCloud. Инструкция есть в README архива.';
  if (account.pending) return 'Войдите на странице SoundCloud в браузере. Библиотека загрузится автоматически.';
  if (!account.connected) return 'Подключите аккаунт, чтобы открыть лайки, плейлисты и историю.';
  if (account.busy) return 'Загружаем библиотеку SoundCloud…';
  return account.tracks.length || account.playlists.length ? '' : 'Здесь пока пусто.';
}

function renderAccount(shown) {
  $('#account-pane').hidden = !shown;
  if (!shown) return;
  $('#signin-card').hidden = account.connected;
  $('#signin-heading').textContent = account.pending ? 'Ждём подтверждения' : 'Вход в SoundCloud';
  $('#signin-state').textContent = accountMessage();
  $('#signin-actions').hidden = !account.pending;
  $('#connect').hidden = account.pending;
  $('#connect').disabled = !catalogConfigured || account.busy;
  $('#copy-login').disabled = !account.loginUrl;
  $('#cancel-login').disabled = account.busy;
  $('#api-help').hidden = !account.checked || catalogConfigured;
  if (!account.pending) {
    $('#login-link').hidden = true;
    $('#login-link').value = '';
  }
  $('#disconnect').hidden = !account.connected;
  $('#disconnect').disabled = account.busy;
  $('#account-sections').hidden = !account.connected;
  $('#account-back').hidden = !account.selected;
  for (const button of document.querySelectorAll('[data-account-section]')) {
    button.setAttribute('aria-pressed', String(button.dataset.accountSection === account.section));
  }
  const playlists = $('#account-playlists');
  playlists.hidden = !account.playlists.length || Boolean(account.selected);
  playlists.replaceChildren(...account.playlists.map(playlist => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'remote-playlist';
    button.textContent = playlist.title;
    if (Number.isInteger(playlist.count)) {
      const count = document.createElement('span');
      count.textContent = playlist.count;
      button.append(count);
    }
    button.onclick = () => loadAccountSection(account.section, playlist);
    row.append(button);
    return row;
  }));
}

async function accountState(autoOpen = false) {
  try {
    const data = await api('/api/status');
    catalogConfigured = data.configured;
    const wasPending = account.pending;
    account.pending = data.pending;
    account.loginUrl = data.authorization_url || '';
    account.connected = data.connected;
    account.error = data.error || '';
    if (account.connected && (autoOpen || wasPending)) {
      showAccount();
      return;
    }
    if (account.pending) setTimeout(accountState, 700);
  } catch (error) {
    account.error = error.message;
    if (account.pending) setTimeout(accountState, 1000);
  } finally {
    account.checked = true;
    if (view.name === 'account') render();
  }
}

function showAccount() {
  view.task?.abort();
  view.name = 'account';
  view.loading = false;
  render();
  if (!account.connected) return;
  api('/api/profile').then(profile => {
    if (!account.connected) return;
    account.username = profile.username || '';
    if (view.name === 'account') render();
  }).catch(() => {});
  loadAccountSection(account.section, account.selected);
}

async function loadAccountSection(section, playlist = null, append = false) {
  if (!account.connected) return;
  const signal = beginTask();
  const next = append ? account.next : null;
  account.section = section;
  account.selected = playlist;
  account.error = '';
  account.busy = true;
  if (!append) {
    account.next = null;
    account.tracks = [];
    account.playlists = [];
  }
  render();
  const query = new URLSearchParams({ section: playlist ? 'playlist' : section });
  if (playlist) query.set('urn', playlist.urn);
  if (next) query.set(next.key, next.value);
  try {
    const data = await api('/api/library?' + query, { signal });
    signal.throwIfAborted();
    if (Array.isArray(data.playlists)) {
      const lists = append ? [...account.playlists, ...data.playlists] : data.playlists;
      account.playlists = [...new Map(lists.map(item => [item.urn, item])).values()];
    } else {
      const tracks = data.tracks.map(item => normalizeTrack(item, true));
      account.tracks = uniqueTracks(append ? [...account.tracks, ...tracks] : tracks);
    }
    account.next = data.next;
  } catch (error) {
    if (!signal.aborted) {
      account.error = error.message;
      if (error.status === 401) {
        account.connected = false;
        account.username = '';
        account.tracks = [];
        account.playlists = [];
        account.selected = null;
        account.next = null;
        stopAccountPlayback();
      }
    }
  } finally {
    if (!signal.aborted) {
      account.busy = false;
      render(true);
    }
  }
}

function stopAccountPlayback() {
  if (!playback.fromAccount) return;
  $('#player').replaceChildren();
  $('#now-playing').hidden = true;
  document.body.classList.remove('has-player');
  Object.assign(playback, { queue: [], index: -1, widget: null, ready: false, fromAccount: false });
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
async function disconnectAccount() {
  view.task?.abort();
  account.busy = true;
  render();
  try {
    const data = await api('/api/disconnect', { method: 'POST' });
    Object.assign(account, {
      connected: false, pending: false, username: '', selected: null, tracks: [], playlists: [],
      next: null, loginUrl: '', error: data.revoked ? '' : 'Локальная сессия закрыта. Не удалось подтвердить отзыв доступа в SoundCloud.',
    });
    $('#copy-login').textContent = 'Скопировать ссылку';
    stopAccountPlayback();
  } catch (error) {
    account.error = error.message;
  } finally {
    account.busy = false;
    if (view.name === 'account') render();
  }
}
$('#disconnect').onclick = disconnectAccount;
$('#cancel-login').onclick = disconnectAccount;
for (const button of document.querySelectorAll('[data-account-section]')) {
  button.onclick = () => loadAccountSection(button.dataset.accountSection);
}
$('#account-back').onclick = () => loadAccountSection(account.section);

showCollection(view.genre);
accountState(true);
