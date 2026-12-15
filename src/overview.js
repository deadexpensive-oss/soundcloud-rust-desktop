'use strict';

let overview;
let updateShelfControls = () => {};

async function showOverview() {
  const signal = beginTask();
  view.name = 'discover';
  view.message = '';
  view.loading = account.connected;
  overview = {
    signal, playlists: [], recent: [], loading: false, error: '',
    pages: ['playlists', 'liked-playlists'].map(section => ({ section, next: undefined })),
  };
  const home = overview;
  $('#playlist-shelf').scrollLeft = 0;
  render();
  renderPlaylistShelf();
  if (!account.connected) return;

  const playlists = loadOverviewPlaylists(home);
  try {
    const data = await libraryPage('history', signal);
    signal.throwIfAborted();
    home.recent = uniqueTracks(data.tracks.map(normalizeTrack)).filter(isFullTrack).slice(0, 12);
  } catch (error) {
    if (!signal.aborted) view.message = error.message;
  } finally {
    if (!signal.aborted) {
      view.loading = false;
      render(true);
      loadPlaylistCover();
    }
  }
  await playlists;
}

async function loadOverviewPlaylists(home) {
  if (home.loading || home.signal.aborted) return;
  const pages = home.pages.filter(page => page.next !== null);
  if (!pages.length) return;
  home.loading = true;
  home.error = '';
  renderPlaylistShelf();
  const requests = pages.map(async page => {
    const data = await libraryPage(page.section, home.signal, null, page.next);
    page.next = data.next ?? null;
    return data.playlists.map(list => ({ ...list, section: page.section }));
  });
  const results = await Promise.allSettled(requests);
  if (home.signal.aborted) return;
  const unique = new Map(home.playlists.map(list => [list.urn, list]));
  for (const result of results) {
    if (result.status === 'rejected') home.error = result.reason.message;
    else for (const list of result.value) {
      if (!unique.has(list.urn)) unique.set(list.urn, list);
    }
  }
  home.playlists = [...unique.values()];
  home.loading = false;
  renderPlaylistShelf();
}

function addPlaylistArtwork(cover, artwork) {
  const url = coverUrl(artwork);
  if (!url || cover.querySelector('img')) return;
  const image = new Image();
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.draggable = false;
  image.onerror = () => image.remove();
  image.src = url;
  cover.append(image);
}

function playlistTile(list, { square = false } = {}) {
  const row = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = square ? 'shelf-card account-playlist-card' : 'shelf-card';
  button.dataset.urn = list.urn;
  button.dataset.saved = String(list.section !== 'playlists');
  button.title = list.title;
  const cover = document.createElement('span');
  cover.className = 'shelf-cover icon';
  cover.textContent = '\uE8F1';
  cover.setAttribute('aria-hidden', 'true');
  const artwork = coverUrl(list.artwork) || playlistCovers.get(list.urn);
  if (!artwork && list.count !== 0 && !playlistCovers.has(list.urn)) button.dataset.needsCover = '';
  addPlaylistArtwork(cover, artwork);
  const title = document.createElement('strong');
  title.textContent = list.title;
  const detail = document.createElement('span');
  detail.className = 'shelf-detail';
  detail.textContent = list.artist || (list.section === 'playlists' ? 'Мой плейлист' : 'Сохранённый плейлист');
  button.append(cover, title, detail);
  button.onclick = () => showAccount(list.section, list);
  row.append(button);
  return row;
}

function renderPlaylistShelf() {
  const shelf = $('#playlist-shelf');
  const status = $('#shelf-status');
  const home = overview;
  const left = shelf.scrollLeft;
  const rows = home.playlists.map(list => playlistTile(list));
  if (account.connected && (!home.loading || home.playlists.length) && home.pages.some(page => page.next !== null)) {
    const row = document.createElement('li');
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'shelf-card shelf-more';
    more.disabled = home.loading;
    more.textContent = home.error ? 'Повторить загрузку' : 'Ещё плейлисты';
    more.onclick = () => loadOverviewPlaylists(home);
    row.append(more);
    rows.push(row);
  }
  shelf.replaceChildren(...rows);
  shelf.hidden = !rows.length;
  shelf.scrollLeft = left;
  status.textContent = !account.checked ? '' : !account.connected
    ? 'Войдите в SoundCloud, чтобы открыть свою медиатеку.'
    : home.error || (home.loading && !home.playlists.length ? 'Загружаем плейлисты…'
      : !home.playlists.length ? 'Здесь пока нет плейлистов.' : '');
  status.hidden = !status.textContent;
  $('#shelf-signin').hidden = !account.checked || account.connected;
  updateShelfControls();
  observePlaylistCovers(shelf);
}

function connectHorizontalScroll(shelf, previous, next) {
  function update() {
    const max = shelf.scrollWidth - shelf.clientWidth;
    previous.disabled = shelf.scrollLeft < 1;
    next.disabled = shelf.scrollLeft >= max - 1;
  }
  function move(direction) {
    shelf.scrollBy({ left: direction * shelf.clientWidth });
    update();
  }
  previous.onclick = () => move(-1);
  next.onclick = () => move(1);
  shelf.addEventListener('scroll', update, { passive: true });
  new ResizeObserver(update).observe(shelf);
  let drag;
  let suppressClick = false;
  shelf.addEventListener('pointerdown', event => {
    suppressClick = false;
    if (event.button !== 0 || event.pointerType !== 'mouse' || shelf.scrollWidth <= shelf.clientWidth) return;
    drag = { id: event.pointerId, x: event.clientX, left: shelf.scrollLeft, moving: false };
  });
  shelf.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    const delta = event.clientX - drag.x;
    if (!drag.moving && Math.abs(delta) > 5) {
      drag.moving = true;
      shelf.setPointerCapture(event.pointerId);
      shelf.classList.add('dragging');
    }
    if (drag.moving) shelf.scrollLeft = drag.left - delta;
  });
  function endDrag(event) {
    if (drag?.id !== event.pointerId) return;
    suppressClick = drag.moving;
    drag = null;
    shelf.classList.remove('dragging');
  }
  window.addEventListener('pointerup', endDrag);
  shelf.addEventListener('pointercancel', endDrag);
  shelf.addEventListener('lostpointercapture', endDrag);
  shelf.addEventListener('dragstart', event => event.preventDefault());
  shelf.addEventListener('click', event => {
    if (!suppressClick || !event.detail) return;
    event.stopPropagation();
    suppressClick = false;
  }, true);
  update();
  return update;
}

function animateHalftone() {
  const canvas = $('#wave-halftone');
  const context = canvas.getContext('2d');
  if (!context) return;
  const source = new Image();
  source.src = '/wave-hero.jpg';
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const cols = 102;
  const rows = 51;
  const dots = [];
  const light = new Float32Array(cols);
  let visible = false;
  let timer;
  let time = 0;

  function draw() {
    for (let x = 0; x < cols; x++) light[x] = Math.sin(x * 0.095 - time) * 0.28 + 0.9;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#eceeed';
    context.beginPath();
    for (const { col, x, y, tone } of dots) {
      const radius = Math.min(2.15, tone * light[col] * 2.45);
      context.moveTo(x + radius, y);
      context.arc(x, y, radius, 0, Math.PI * 2);
    }
    context.fill();
  }

  function syncMotion() {
    clearInterval(timer);
    if (!dots.length) return;
    if (reduce.matches) {
      time = 0;
      draw();
    } else if (visible && !document.hidden && !$('#update-dialog').open) {
      timer = setInterval(() => {
        time += 0.11;
        draw();
      }, 125);
    }
  }

  source.onload = () => {
    const sampler = document.createElement('canvas');
    sampler.width = cols;
    sampler.height = rows;
    const sampling = sampler.getContext('2d');
    sampling.drawImage(source, 0, 0, cols, rows);
    const pixels = sampling.getImageData(0, 0, cols, rows).data;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const tone = pixels[(row * cols + col) * 4] / 255;
        if (tone > 0.08) dots.push({ col, x: col * 5 + 2.5, y: row * 5 + 2.5, tone: Math.sqrt(tone) });
      }
    }
    draw();
    syncMotion();
  };
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    syncMotion();
  }).observe(canvas);
  document.addEventListener('visibilitychange', syncMotion);
  $('#update-dialog').addEventListener('toggle', syncMotion);
  reduce.addEventListener('change', syncMotion);
}

document.addEventListener('DOMContentLoaded', () => {
  updateShelfControls = connectHorizontalScroll($('#playlist-shelf'), $('#shelf-previous'), $('#shelf-next'));
  $('#shelf-signin').onclick = () => showAccount();
  animateHalftone();
});
