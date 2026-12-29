'use strict';

let overview;
let updateShelfControls = () => {};

async function showOverview(autoRetry = true) {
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

  home.initialPlaylists = loadOverviewPlaylists(home);
  try {
    const data = await libraryPage('history', signal);
    signal.throwIfAborted();
    home.recent = uniqueTracks(data.tracks.map(normalizeTrack)).filter(isFullTrack).slice(0, 12);
  } catch (error) {
    if (!signal.aborted) {
      view.message = error.message;
      if (error.connection) home.connectionError = true;
    }
  }
  await home.initialPlaylists;
  if (!signal.aborted && account.connected) {
    // Both failed sections share one retry, even if some playlists arrived.
    const limited = libraryWaitSeconds() > 0;
    home.sharedError = Boolean(view.message && home.error &&
      (home.connectionError || limited || home.error === view.message));
    if (home.sharedError && home.playlists.length) renderPlaylistShelf();
    view.loading = false;
    render(true);
    loadPlaylistCover();
    // Library calls run serially. No warm-up or discovery requests should
    // continue into a dead route while the listener fixes their connection.
    if (home.connectionError) return;
    if (limited) {
      if (autoRetry && afterLibraryLimit(signal, () => showOverview(false))) {
        view.message = 'SoundCloud ограничил запросы. Повторим загрузку через ' + libraryWaitSeconds() + ' с.';
        render(true);
      }
      return;
    }
    prepareWave(home);
    discovery.start(home);
  }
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
    if (result.status === 'rejected') {
      home.error = result.reason.message;
      if (result.reason.connection) home.connectionError = true;
    }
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
  setCoverImage(image, url);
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
  cover.className = 'shelf-cover';
  cover.setAttribute('aria-hidden', 'true');
  const artwork = coverUrl(list.artwork) || playlistCovers.get(list.urn);
  if (!artwork && list.count !== 0 && !playlistCovers.has(list.urn)) button.dataset.needsCover = '';
  addPlaylistArtwork(cover, artwork);
  const title = document.createElement('strong');
  title.textContent = list.title;
  const owner = list.artist || (list.section === 'playlists' ? 'Мой плейлист' : 'Сохранённый плейлист');
  const detail = discovery.byline(owner, list.artistInfo);
  detail.classList.add('shelf-detail');
  if (square && list.section !== 'playlists') {
    // Keep the text a single ellipsized line. The heart has its own fixed slot.
    const savedTitle = document.createElement('span');
    savedTitle.className = 'shelf-saved-title';
    savedTitle.append(title);
    button.append(cover, savedTitle);
  } else button.append(cover, title);
  button.onclick = () => showAccount(list.section, list);
  row.append(button);
  if (detail.matches('button')) {
    row.className = 'with-owner';
    row.append(detail);
  } else button.append(detail);
  return row;
}

function renderPlaylistShelf() {
  const shelf = $('#playlist-shelf');
  const status = $('#shelf-status');
  const home = overview;
  const left = shelf.scrollLeft;
  const rows = home.playlists.map(list => playlistTile(list));
  if (account.connected && !home.sharedError && (!home.loading || home.playlists.length) && home.pages.some(page => page.next !== null)) {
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
  status.hidden = home.sharedError || !status.textContent;
  $('#shelf-signin').hidden = !account.checked || account.connected;
  $('#home-playlists .shelf-heading').hidden = !account.connected;
  $('#home-playlists .shelf-heading .shelf-controls').hidden = !rows.length;
  updateShelfControls();
  observePlaylistCovers(shelf);
}

function connectHorizontalScroll(shelf, previous, next) {
  function update() {
    // Hidden shelves get a fresh measurement from ResizeObserver on return.
    // Mutating their controls here would invalidate the visible track list.
    const width = shelf.clientWidth;
    if (!width) return;
    const left = shelf.scrollLeft;
    const atStart = left < 1;
    const atEnd = left >= shelf.scrollWidth - width - 1;
    if (previous.disabled !== atStart) previous.disabled = atStart;
    if (next.disabled !== atEnd) next.disabled = atEnd;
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
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let visible = false;
  let frame = null;
  let phase = 0;
  let lastTime = 0;
  let image;
  let step;
  let dots;
  let previous;
  // Align to whole screen refreshes (60 on 60/120 Hz, 72 on 144 Hz).
  // The reference renderer allows a small tolerance for timestamp rounding.
  const minInterval = 1000 / 90 - 0.5;
  const levels = 128;

  // Cache the alpha masks once per dot size. Each frame only copies tiny cells
  // into one reusable buffer, without creating a canvas path for every dot.
  function dotMasks(pitch) {
    const alpha = new Uint8ClampedArray((levels + 1) * pitch * pitch);
    const center = (pitch - 1) / 2;
    for (let n = 1; n <= levels; n++) {
      const radius = pitch * 0.44 * n / levels;
      let pos = n * pitch * pitch;
      for (let y = 0; y < pitch; y++) {
        for (let x = 0; x < pitch; x++) {
          const coverage = radius + 0.5 - Math.hypot(x - center, y - center);
          alpha[pos++] = 255 * Math.min(1, radius * 2) * coverage;
        }
      }
    }
    return alpha;
  }

  function draw() {
    if (!image) return;
    const { width, height, data } = image;
    const stride = 4 * width;
    let cell = 0;
    let changed = false;
    for (let left = 0; left < width; left += step) {
      const x = left + step / 2;
      const u = x / width;
      const angle = 7.6 * u - phase;
      const envelope = Math.sin(Math.PI * u);
      const drift = 0.035 * Math.sin(phase * 0.77 + u * 4.5);
      const y0 = (0.50 + drift + (0.12 + 0.075 * envelope) * Math.sin(angle)) * height;
      const edge = Math.min(1, envelope * 2.45);
      const half = height * (0.205 + 0.085 * envelope) * Math.sqrt(edge * (2 - edge))
        * (1 + 0.18 * Math.cos(angle * 2 + phase * 0.43));
      const highlight = 0.29 * Math.sin(1.48 * angle + phase * 0.93);
      const strength = (0.35 + 0.81 * edge) * (0.87 + 0.13 * Math.cos(angle * 1.7));
      for (let top = 0; top < height; top += step, cell++) {
        const d = (top + step / 2 - y0) / half;
        let level = 0;
        if (Math.abs(d) < 1) {
          const light = 1 - (d - highlight) * (d - highlight) * 0.86;
          const tone = strength * (1 - d * d) * (0.63 + 0.37 * light);
          level = Math.round(levels * Math.min(1, tone));
        }
        // Most dots retain their size across adjacent frames. Keep those
        // pixels, including transparent cells outside the wave, untouched.
        if (previous[cell] === level) continue;
        previous[cell] = level;
        changed = true;
        let source = level * step * step;
        for (let row = 0; row < step; row++) {
          let offset = (top + row) * stride + left * 4 + 3;
          for (let col = 0; col < step; col++, offset += 4) data[offset] = dots[source++];
        }
      }
    }
    if (changed) context.putImageData(image, 0, 0);
  }

  function tick(now) {
    frame = requestAnimationFrame(tick);
    const elapsed = now - lastTime;
    if (elapsed < minInterval) return;
    phase += Math.min(elapsed, 64) * 0.00078;
    lastTime = now;
    draw();
  }

  function stopMotion() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  }

  function syncMotion() {
    if (!image || !visible || document.hidden || $('dialog[open]')) return stopMotion();
    if (reduce.matches) phase = 0;
    draw();
    if (reduce.matches || !document.hasFocus()) return stopMotion();
    if (frame === null) {
      lastTime = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }

  new ResizeObserver(([{ contentRect: { width, height } }]) => {
    if (width < 10 || height < 10) {
      image = previous = null;
      return stopMotion();
    }
    const scale = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    const pitch = Math.round(Math.max(3, Math.min(5, width / 78)) * scale);
    if (image && canvas.width === w && canvas.height === h && step === pitch) return syncMotion();
    canvas.width = w;
    canvas.height = h;
    if (step !== pitch) dots = dotMasks(pitch);
    step = pitch;
    image = context.createImageData(canvas.width - canvas.width % step, canvas.height - canvas.height % step);
    image.data.fill(250);
    previous = new Uint8Array((image.width / step) * (image.height / step)).fill(255);
    syncMotion();
  }).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    syncMotion();
  }).observe(canvas);
  document.addEventListener('visibilitychange', syncMotion);
  window.addEventListener('blur', stopMotion);
  window.addEventListener('focus', syncMotion);
  for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('toggle', syncMotion);
  reduce.addEventListener('change', syncMotion);
}

document.addEventListener('DOMContentLoaded', () => {
  updateShelfControls = connectHorizontalScroll($('#playlist-shelf'), $('#shelf-previous'), $('#shelf-next'));
  $('#shelf-signin').onclick = () => showAccount();
  animateHalftone();
});
