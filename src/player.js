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
const resolvedBookmarks = new Map();
const library = readLibrary();
const view = {
  name: 'discover', genre: 'electronic', playlist: library.playlists[0]?.id,
  search: '', results: [], next: null, message: '', loading: false, task: null,
};
const account = {
  checked: false, connected: false, pending: false, username: '', section: 'likes',
  tracks: [], playlists: [], next: null, selected: null, error: '', busy: false, loginUrl: '',
};
let catalogConfigured = false;
let playlistPicker;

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
    access: ['playable', 'preview', 'blocked'].includes(raw.access) ? raw.access : null,
    private: raw.private === true || new URL(url).searchParams.has('secret_token'),
    title: raw.title,
    artist: String(raw.artist || raw.user?.username || 'SoundCloud'),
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

async function collectionTracks(key, signal) {
  if (cache.has(key)) return cache.get(key);
  const url = 'https://soundcloud.com/' + collections[key].slug;
  const data = await api('/api/resolve?' + new URLSearchParams({ url }), { signal });
  signal.throwIfAborted();
  const tracks = uniqueTracks((data.tracks || []).map(normalizeTrack));
  cache.set(key, tracks);
  return tracks;
}

function beginTask() {
  view.task?.abort();
  $('#playlist-result').hidden = true;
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
      const data = await api('/api/catalog?' + params, { signal });
      signal.throwIfAborted();
      const tracks = data.tracks.map(normalizeTrack);
      view.results = uniqueTracks(append ? [...view.results, ...tracks] : tracks);
      view.next = data.next;
      if (!append) await resolveBookmarks(view.results, signal);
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

function listedTracks() {
  switch (view.name) {
    case 'discover': return cache.get(view.genre) || [];
    case 'account': return account.tracks;
    case 'wave': {
      if (!wave) return [];
      const order = playbackOrder();
      const position = order.indexOf(playback.queue[playback.index]);
      return order.slice(Math.max(0, position - 3), position + 25);
    }
    case 'favorites': return library.favorites;
    case 'playlists': return selectedPlaylist()?.tracks || [];
    case 'search': return view.results;
    default: return [];
  }
}

function visibleTracks() {
  return listedTracks().map(track => resolvedBookmarks.get(track.url) ?? track).filter(isFullTrack);
}

async function resolveBookmarks(tracks, signal) {
  for (const bookmark of tracks.filter(track => track.access === null)) {
    signal.throwIfAborted();
    if (resolvedBookmarks.has(bookmark.url)) continue;
    const data = await api('/api/resolve?' + new URLSearchParams({ url: bookmark.url }), { signal })
      .catch(error => {
        if (error.status === 404) return {};
        throw error;
      });
    signal.throwIfAborted();
    const track = normalizeTrack(data.track);
    const confirmed = track && isFullTrack(track) ? { ...track, url: bookmark.url }
      : data.tracks?.length ? { ...bookmark, playable: true, access: 'playable' }
      : null;
    resolvedBookmarks.set(bookmark.url, confirmed);
    if (confirmed) render(true);
  }
}

async function showLocalLibrary(name) {
  const signal = beginTask();
  view.name = name;
  view.message = '';
  const tracks = listedTracks();
  view.loading = catalogConfigured && tracks.some(track => track.access === null && !resolvedBookmarks.has(track.url));
  render();
  if (!view.loading) return;
  try {
    await resolveBookmarks(tracks, signal);
  } catch (error) {
    if (!signal.aborted) view.message = error.message;
  } finally {
    if (!signal.aborted) {
      view.loading = false;
      render(true);
    }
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

function favoriteButton(track, tracks, index) {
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
  play.title = 'Воспроизвести ' + track.title;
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
    if (view.name === 'wave') {
      playAt(playback.queue.findIndex(item => item.url === track.url));
      return;
    }
    stopWave();
    playback.fromAccount = view.name === 'account';
    playback.queue = [...tracks];
    playAt(index);
  };

  const length = document.createElement('span');
  length.className = 'duration';
  length.textContent = durationText(track.duration);
  const like = favoriteButton(track, tracks, index);
  like.disabled = track.private;
  if (track.private) like.title = 'Приватный трек остаётся в библиотеке SoundCloud';
  const inPlaylist = view.name === 'playlists';
  const more = action(inPlaylist ? '−' : '+', inPlaylist ? 'Удалить из плейлиста на ПК' : 'Добавить в плейлист SoundCloud');
  more.onclick = () => {
    if (!inPlaylist) {
      openSoundCloudPlaylist(track);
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
  const myWave = view.name === 'wave';
  for (const item of document.querySelectorAll('[data-view]')) {
    if (item.dataset.view === view.name) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  $('#genres').hidden = !discover;
  renderAccount(myAccount);
  for (const button of document.querySelectorAll('[data-collection]')) {
    button.setAttribute('aria-pressed', String(button.dataset.collection === view.genre));
  }
  const waveButton = $('#start-wave');
  waveButton.hidden = !myWave;
  waveButton.disabled = wave?.busy || !account.checked;
  waveButton.textContent = !account.connected ? 'Войти в SoundCloud' : wave ? 'Обновить волну' : 'Включить волну';
  $('#playlist-pane').hidden = !playlists || !library.playlists.length;
  if (playlists) {
    const select = $('#playlist');
    select.replaceChildren(...library.playlists.map(playlist => new Option(playlist.name, playlist.id)));
    select.value = view.playlist || '';
  }
  $('#heading').textContent = discover ? 'Обзор' : playlists ? 'Плейлисты' : search ? 'Поиск'
    : myAccount ? 'Мой SoundCloud' : myWave ? 'Моя волна' : 'Избранное';
  $('#subtitle').textContent = discover ? collections[view.genre].name + ' · SoundCloud'
    : playlists ? selectedPlaylist()?.name || 'Моя медиатека'
    : search ? (catalogConfigured ? 'Каталог SoundCloud' : 'Моя медиатека') + ' · ' + view.search
    : myAccount ? account.selected?.title || account.username || 'Библиотека аккаунта'
    : myWave ? 'Похожие треки по вашим лайкам и плейлистам'
    : 'Моя медиатека';

  const empty = listedTracks().length ? 'В этом списке нет доступных полных треков.'
    : discover ? 'В подборке нет доступных полных треков.' : playlists ? 'Здесь пока нет треков на ПК.'
    : search ? 'Треки не найдены.' : 'Отметьте трек сердцем, и он появится здесь.';
  setStatus(myAccount ? (account.connected ? accountMessage() : '')
    : myWave ? waveMessage()
    : view.message || (view.loading ? (search ? 'Идёт поиск…' : 'Загружаем треки SoundCloud…') : tracks.length ? '' : empty));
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

function playlistMessage(message) {
  $('#playlist-message').textContent = message;
  $('#playlist-message').hidden = !message;
}

function openSoundCloudPlaylist(track) {
  if (!account.connected) {
    if (catalogConfigured) account.error = 'Войдите в SoundCloud, чтобы добавлять треки в свои плейлисты.';
    showAccount();
    return;
  }
  playlistPicker = { track, controller: new AbortController(), next: null, saving: false };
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
    let urn = picker.track.urn;
    if (!urn) {
      const data = await api('/api/resolve?' + new URLSearchParams({ url: picker.track.url }), { signal });
      urn = data.track?.urn;
      if (!urn) throw new Error('SoundCloud не нашёл эту запись в каталоге.');
    }
    const result = await api('/api/playlist-tracks', {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(isNew ? { title } : { playlist: option.value }), track: urn }),
    });
    signal.throwIfAborted();
    dialog.close();
    if (result.added && view.name === 'account' && (account.selected?.urn === option.value ||
        (isNew && account.section === 'playlists' && !account.selected))) {
      loadAccountSection(account.section, account.selected);
    }
    const status = $('#playlist-result');
    status.textContent = result.added ? 'Трек добавлен в «' + (isNew ? title : option.text) + '» в SoundCloud.'
      : 'Трек уже есть в «' + option.text + '» в SoundCloud.';
    status.hidden = false;
  } catch (error) {
    if (!signal.aborted) playlistMessage(error.message);
  } finally {
    picker.saving = false;
    controls.forEach(control => { control.disabled = false; });
    updatePlaylistChoice();
  }
};

for (const item of document.querySelectorAll('[data-view]')) {
  item.onclick = () => {
    if (item.dataset.view === 'account') {
      showAccount();
      return;
    }
    if (item.dataset.view === 'wave') {
      showWave();
      return;
    }
    if (item.dataset.view === 'discover') {
      showCollection(view.genre);
      return;
    }
    showLocalLibrary(item.dataset.view);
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
  showLocalLibrary('playlists');
};
$('#start-wave').onclick = startWave;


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

function libraryPage(section, signal, urn, next) {
  const query = new URLSearchParams({ section });
  if (urn) query.set('urn', urn);
  if (next) query.set(next.key, next.value);
  return api('/api/library?' + query, { signal });
}

function accountMessage() {
  if (account.error) return account.error;
  if (!account.checked) return 'Проверяем подключение…';
  if (!catalogConfigured) return 'Для входа нужен ключ API, одобренный SoundCloud. Инструкция есть в README архива.';
  if (account.pending) return 'Войдите на странице SoundCloud в браузере. Библиотека загрузится автоматически.';
  if (!account.connected) return 'Подключите аккаунт, чтобы открыть лайки, плейлисты и историю.';
  if (account.busy) return 'Загружаем библиотеку SoundCloud…';
  if (account.tracks.length || account.playlists.length) return '';
  const playlists = account.section === 'playlists' || account.section === 'liked-playlists';
  return playlists && !account.selected ? 'Здесь пока нет плейлистов.' : 'На этой странице нет доступных полных треков.';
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
    if (account.connected !== data.connected) {
      cache.clear();
      resolvedBookmarks.clear();
    }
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
    if (view.name === 'account' || view.name === 'wave') render();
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
  try {
    const data = await libraryPage(playlist ? 'playlist' : section, signal, playlist?.urn, next);
    signal.throwIfAborted();
    if (Array.isArray(data.playlists)) {
      const lists = append ? [...account.playlists, ...data.playlists] : data.playlists;
      account.playlists = [...new Map(lists.map(item => [item.urn, item])).values()];
    } else {
      const tracks = data.tracks.map(normalizeTrack);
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
    cache.clear();
    resolvedBookmarks.clear();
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

render();
accountState(true).then(() => {
  if (view.name === 'discover' && !view.task) showCollection(view.genre);
});
