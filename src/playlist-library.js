'use strict';

const playlistGridSection = 'playlist-library';
const playlistSources = ['playlists', 'liked-playlists', 'liked-system-playlists'];
let playlistPages = new Map();
let playlistCovers = new Map();
let activeCoverRequest = false;
let observedPlaylistShelf = null;
const visibleCoverCards = new Set();
const playlistCoverObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const card = entry.target;
    if (!observedPlaylistShelf?.contains(card)) continue;
    if (entry.isIntersecting) {
      addPlaylistArtwork(card.querySelector('.shelf-cover'), playlistCovers.get(card.dataset.urn));
      visibleCoverCards.add(card);
    } else visibleCoverCards.delete(card);
  }
  loadPlaylistCover();
}, { rootMargin: '90px' });

function stopObservingPlaylistCovers() {
  observedPlaylistShelf = null;
  visibleCoverCards.clear();
  playlistCoverObserver.disconnect();
}

function observePlaylistCovers(shelf) {
  stopObservingPlaylistCovers();
  observedPlaylistShelf = shelf;
  for (const card of shelf.querySelectorAll('[data-needs-cover]')) playlistCoverObserver.observe(card);
}

function resetPlaylistLibrary() {
  playlistPages = new Map();
  playlistCovers = new Map();
  stopObservingPlaylistCovers();
  $('#playlist-scope').value = 'all';
  $('#playlist-filter').value = '';
}

function playlistGridOpen() {
  return view.name === 'account' && account.section === playlistGridSection && account.connected;
}

async function readPlaylistGrid(signal, append) {
  const scope = $('#playlist-scope').value;
  const sections = scope === 'own' ? playlistSources.slice(0, 1)
    : scope === 'saved' ? playlistSources.slice(1) : playlistSources;
  const pages = sections.map(section => {
    if (!playlistPages.has(section)) playlistPages.set(section, { section, lists: [], seen: new Set(), next: undefined, failed: false });
    return playlistPages.get(section);
  });
  const pending = pages.filter(page => page.next !== null && (append || page.next === undefined || page.failed));
  const results = await Promise.allSettled(pending.map(page => libraryPage(page.section, signal, null, page.next)));
  signal.throwIfAborted();
  let error, connectionError = false;
  for (const [index, result] of results.entries()) {
    const page = pending[index];
    page.failed = result.status === 'rejected';
    if (page.failed) {
      if (result.reason.status === 401) throw result.reason;
      if (result.reason.connection) connectionError = true;
      error ||= result.reason.message;
      continue;
    }
    const { playlists, next } = result.value;
    page.lists.push(...playlists.map(playlist => ({ ...playlist, section: page.section })));
    page.next = nextCursor(next, page.seen);
  }
  const lists = new Map();
  const previous = append ? account.playlists : [];
  const displayed = new Set(previous.map(list => list.urn));
  for (const page of pages) {
    for (const list of page.lists) {
      if (!displayed.has(list.urn) && !lists.has(list.urn)) lists.set(list.urn, list);
    }
  }
  return {
    // Newer items from another source must not shift cards the listener is looking at.
    playlists: previous.concat([...lists.values()].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0))),
    next: pages.some(page => page.next !== null),
    error, connectionError,
  };
}

function renderAccountPlaylistGrid(append = false) {
  const panel = $('#playlist-library');
  panel.hidden = !playlistGridOpen();
  if (panel.hidden) {
    if (observedPlaylistShelf === $('#account-playlists')) stopObservingPlaylistCovers();
    return;
  }
  const query = $('#playlist-filter').value.trim().toLocaleLowerCase();
  const matching = account.playlists.filter(list =>
    !query || (list.title + ' ' + (list.artist || '')).toLocaleLowerCase().includes(query));
  const shelf = $('#account-playlists');
  if (!append) shelf.replaceChildren();
  const cards = matching.slice(shelf.childElementCount).map(list => playlistTile(list, { square: true }));
  shelf.append(...cards);
  if (!append || shelf !== observedPlaylistShelf) observePlaylistCovers(shelf);
  else for (const row of cards) {
    const card = row.querySelector('[data-needs-cover]');
    if (card) playlistCoverObserver.observe(card);
  }
  const status = $('#playlist-filter-status');
  status.hidden = !query || Boolean(matching.length) || !account.playlists.length;
  status.textContent = account.next ? 'В загруженных плейлистах совпадений пока нет.' : 'Совпадений нет.';
}

async function loadPlaylistCover() {
  if (activeCoverRequest || !observedPlaylistShelf || !account.connected) return;
  if (view.loading || (view.name === 'discover' ? overview?.loading : !playlistGridOpen() || account.busy)) return;
  const signal = view.task?.signal;
  if (!signal || signal.aborted) return;
  const card = [...visibleCoverCards].find(item => item.isConnected && !playlistCovers.has(item.dataset.urn));
  if (!card) return;
  const { urn } = card.dataset;
  const covers = playlistCovers;
  activeCoverRequest = true;
  try {
    const data = await libraryPage('playlist-cover', signal, urn);
    covers.set(urn, data.artwork);
    if (covers === playlistCovers) {
      for (const visible of visibleCoverCards) {
        if (visible.dataset.urn === urn) addPlaylistArtwork(visible.querySelector('.shelf-cover'), data.artwork);
      }
    }
  } catch {
    if (!signal.aborted) covers.set(urn, null);
  } finally {
    activeCoverRequest = false;
    loadPlaylistCover();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  $('#playlist-filter').oninput = () => renderAccountPlaylistGrid();
  $('#playlist-scope').onchange = () => loadAccountSection(playlistGridSection);
});

// Only cards from /me/playlists are editable. A playlist reached through
// search, an artist or a saved list is never promoted by its display name.
function isMyPlaylist(item) {
  return account.connected && item?.section === 'playlists' &&
    /^soundcloud:playlists:[1-9]\d{0,19}$/.test(item.urn) && Boolean(item.title?.trim());
}

document.addEventListener('DOMContentLoaded', () => {
  const dialog = $('#playlist-delete-dialog');
  const cancel = $('#playlist-delete-cancel'), confirm = $('#playlist-delete-confirm');
  const problem = $('#playlist-delete-error');
  let pending = null, busy = false;

  function fail(text) {
    problem.textContent = text;
    problem.hidden = false;
  }
  function ask(item) {
    if (busy || dialog.open || !isMyPlaylist(item)) return;
    pending = {playlist:item.urn, title:item.title, scope:waveScope};
    $('#playlist-delete-name').textContent = item.title;
    problem.hidden = true;
    cancel.disabled = false;
    confirm.disabled = !waveScope;
    dialog.showModal();
    cancel.focus({preventScroll:true});
    if (!waveScope) {
      const expected = pending;
      Promise.resolve(loadProfile()).then(() => {
        if (pending !== expected || !dialog.open) return;
        if (!waveScope) return fail('Не удалось проверить профиль. Открой плейлист заново.');
        expected.scope = waveScope;
        confirm.disabled = false;
      });
    }
  }
  $('#playlist-delete').onclick = () => ask(account.selected);
  for (const shelf of [$('#account-playlists'),$('#playlist-shelf')]) {
    shelf.addEventListener('contextmenu', event => {
      const card = event.target.closest('.shelf-card');
      if (!card || card.dataset.saved !== 'false') return;
      const lists = shelf.id === 'account-playlists' ? account.playlists : overview?.playlists;
      const item = lists?.find(entry => entry.urn === card.dataset.urn);
      if (!isMyPlaylist(item)) return;
      event.preventDefault();
      ask(item);
    });
  }
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => { if (!dialog.open) pending = null; };
  cancel.onclick = () => { if (!busy) dialog.close(); };
  confirm.onclick = async () => {
    if (!dialog.open || !pending || busy) return;
    const request = pending;
    if (!account.connected || !request.scope || request.scope !== waveScope) {
      confirm.disabled = true;
      return fail('Профиль изменился. Открой плейлист заново.');
    }
    busy = cancel.disabled = confirm.disabled = true;
    confirm.textContent = 'Удаляем…';
    problem.hidden = true;
    try {
      const reply = await api('/api/playlists/delete', {
        method:'POST', ownerScope:request.scope,
        headers:{'Content-Type':'application/json'}, body:JSON.stringify(request),
      });
      if (!reply?.deleted) throw Error('SoundCloud не подтвердил удаление.');
      if (dialog.open && pending === request) dialog.close();
      if (!account.connected || request.scope !== waveScope) return;
      const keep = item => item.urn !== request.playlist;
      account.playlists = account.playlists.filter(keep);
      playlistPages.delete('playlists');
      playlistPages.delete('liked-playlists');
      playlistCovers.delete(request.playlist);
      if (overview) overview.playlists = overview.playlists.filter(keep);
      libraryChangedForWave();
      if (view.name === 'discover') renderPlaylistShelf();
      else if (playlistGridOpen() || view.name === 'account' && account.selected?.urn === request.playlist) {
        loadAccountSection(playlistGridSection);
      }
    } catch (error) {
      if (dialog.open && pending === request) fail(error.message || 'Проверь список плейлистов в SoundCloud.');
    } finally {
      busy = cancel.disabled = false;
      confirm.textContent = 'Удалить';
      // A lost response may follow a committed deletion. Reopen to retry.
      confirm.disabled = true;
    }
  };
});
