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
  let error;
  for (const [index, result] of results.entries()) {
    const page = pending[index];
    page.failed = result.status === 'rejected';
    if (page.failed) {
      if (result.reason.status === 401) throw result.reason;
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
    error,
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
