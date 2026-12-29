'use strict';

// The home rows and the in-app detail pages share the normal playback,
// context menu and account actions. No polling, persistent library or extra player.
const discovery = (() => {
  const sections = new Map();
  const waiting = new Map();
  const recentFollows = new Map();
  const writingFollows = new Set();
  // SoundCloud history can lag behind native playback. Only remember a
  // small number of confirmed listens in this signed-in session.
  let heard = [];
  const previous = [];
  const homeRows = ['releases', 'recommendations', 'charts', 'suggested-playlists'];
  const detailRows = ['popular', 'albums', 'reposts', 'similar-artists'];
  const counts = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  const plurals = new Intl.PluralRules('ru-RU');
  const months = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  let page = null;
  let returnTo;
  let observer;
  let moreObserver;

  function el(tag, name, text) {
    const node = document.createElement(tag);
    if (name) node.className = name;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(name, label, action) {
    const b = el('button', name, label);
    b.type = 'button';
    b.onclick = action;
    return b;
  }

  function person(raw) {
    if (!raw || !/^soundcloud:users:[1-9]\d*$/.test(raw.urn) || !raw.name) return null;
    return { urn: raw.urn, name: String(raw.name), avatar: coverUrl(raw.avatar),
      banner: coverUrl(raw.banner), verified: raw.verified === true,
      followers: Number.isSafeInteger(raw.followers) ? raw.followers : null };
  }

  function byline(text, raw) {
    const artist = person(raw);
    if (!artist) return el('span', '', text);
    const link = button('artist-link', text, () => openArtist(artist));
    link.title = 'Открыть профиль ' + artist.name;
    return link;
  }

  function number(n, forms, compact = true) {
    if (!Number.isSafeInteger(n) || n < 0) return '';
    if (compact && n >= 1000) {
      const million = n >= 1000000;
      return counts.format(n / (million ? 1000000 : 1000)) + (million ? ' млн ' : ' тыс. ') + forms[2];
    }
    const form = plurals.select(n);
    return counts.format(n) + ' ' + forms[form === 'one' ? 0 : form === 'few' ? 1 : 2];
  }

  const followers = n => number(n, ['подписчик', 'подписчика', 'подписчиков']);
  const likesText = n => number(n, ['лайк', 'лайка', 'лайков']);
  const trackCount = n => number(n, ['трек', 'трека', 'треков'], false);

  function dateText(date, short = false) {
    const m = /^(\d{4})(?:[-/](\d\d)[-/](\d\d))?/.exec(date || '');
    if (!m) return '';
    if (short || !m[2]) return m[1];
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return months.format(d).replace(/\s*г\.$/u, '');
  }

  function photo(host, value, size = 0, onError) {
    const url = coverUrl(value);
    if (!url) return;
    const image = new Image();
    image.alt = '';
    image.decoding = 'async';
    image.loading = 'lazy';
    image.draggable = false;
    const high = size ? url.replace(/-(?:large|t500x500)\.(jpg|jpeg|png|webp)$/i, '-t' + size + 'x' + size + '.$1') : url;
    const failed = () => {
      if (image.parentNode !== host) return;
      image.remove();
      onError?.();
    };
    host.append(image);
    setCoverImage(image, high, () => {
      if (image.parentNode !== host) return;
      if (high !== url) setCoverImage(image, url, failed);
      else failed();
    });
  }

  function request(kind, signal, params = {}) {
    return api('/api/explore?' + new URLSearchParams({ kind, ...params }), { signal });
  }

  function songs(data) {
    return uniqueTracks((data?.tracks || []).map(normalizeTrack))
      .filter(track => isFullTrack(track) && !track.private);
  }

  // Detail pages may reuse older data when navigating back. A newer like
  // from the player or the library must win over the saved response.
  function rememberMissingLikes(tracks) {
    rememberTrackLikes(tracks.filter(track => !likes.values.has(track.urn)));
  }

  function sets(data) {
    const items = (data?.playlists || []).filter(item =>
      item?.title && item.count !== 0 && /^soundcloud:playlists:[1-9]\d*$/.test(item.urn));
    return [...new Map(items.map(item => [item.urn, item])).values()];
  }

  function play(list, index = 0, recommendations = false) {
    if (!list[index]) return;
    stopWave();
    playback.fromAccount = account.connected;
    playback.fromRecommendations = recommendations;
    const source = page?.kind === 'set' && page.tracks === list && page.next
      ? { publicSet: true, urn: page.item.urn, next: page.next } : null;
    setPlaybackQueue([...list], source);
    playAt(index);
  }

  function card(item, queue, label) {
    const artist = person(item);
    const song = !artist && item.url;
    const li = el('li', artist ? 'music-card artist-card' : 'music-card');
    const activate = () => {
      if (artist) openArtist(artist);
      else if (song) play(queue, queue.indexOf(item), label === 'recommendation' || label === 'release');
      else openPage({ kind: 'set', item });
    };
    const cover = el('span', 'shelf-cover');
    cover.setAttribute('aria-hidden', 'true');
    photo(cover, artist ? artist.avatar : item.artwork, window.devicePixelRatio > 1.25 ? 300 : 200);
    const b = button(song ? 'music-link song-card' : 'music-link', '', activate);
    const title = artist ? artist.name : item.title;
    b.title = title;
    b.append(cover, el('strong', '', title));
    li.append(b);
    if (artist) {
      const total = followers(artist.followers);
      if (total) li.append(el('span', 'card-caption', total));
    } else {
      if (label !== 'album') {
        const owner = byline(item.artist, item.artistInfo);
        owner.classList.add('card-caption');
        li.append(owner);
      }
      const sub = label === 'playlist' ? trackCount(item.count) :
        label === 'album' ? dateText(item.date) : label === 'release' ? dateText(item.date, true) : '';
      if (sub) li.append(el('small', 'card-caption', sub));
    }
    if (song) {
      rowTracks.set(b, item);
      markPlaybackRow(b, item);
      b.setAttribute('aria-haspopup', 'menu');
      li.oncontextmenu = event => {
        event.preventDefault();
        const rect = b.getBoundingClientRect();
        openTrackMenu(item, b, event.clientX || rect.left, event.clientY || rect.bottom);
      };
    }
    return li;
  }

  function createSection(id, title, type = 'cards') {
    const root = $('#' + id);
    const header = el('header', 'heading shelf-heading');
    const name = el('h2', '', title);
    name.id = id + '-title';
    const extra = el('span', 'section-context');
    const tools = el('div', 'shelf-controls');
    const list = el(type === 'cards' ? 'ul' : 'ol', 'music-list ' + type);
    list.setAttribute('aria-labelledby', name.id);
    list.id = id + '-list';
    const status = el('p', 'music-status');
    status.setAttribute('role', 'status');
    header.append(name, extra, tools);
    root.replaceChildren(header, status, list);
    const part = { root, name, extra, tools, status, list, update: () => {} };
    if (type !== 'rows') {
      function arrow(dir, text) {
        const control = button('secondary', '');
        control.setAttribute('aria-label', text + ' · ' + title);
        control.setAttribute('aria-controls', list.id);
        const icon = el('span', 'glyph g-' + dir);
        icon.setAttribute('aria-hidden', 'true');
        control.append(icon);
        tools.append(control);
        return control;
      }
      part.update = connectHorizontalScroll(list, arrow('left', 'Листать влево'), arrow('right', 'Листать вправо'));
    }
    sections.set(id, part);
    root.hidden = true;
  }

  function fill(id, rows, empty = '') {
    const s = sections.get(id);
    s.status.replaceChildren();
    s.list.replaceChildren(...rows);
    if (!rows.length) s.status.textContent = empty;
    s.root.hidden = !rows.length && !empty;
    s.root.removeAttribute('aria-busy');
    s.update();
  }

  function resetSection(id) {
    const s = sections.get(id);
    waiting.delete(s.root);
    observer.unobserve(s.root);
    s.list.replaceChildren();
    s.list.scrollLeft = 0;
    s.extra.replaceChildren();
    s.status.replaceChildren();
    s.root.hidden = true;
    s.root.removeAttribute('aria-busy');
  }

  function canLoad(root) {
    return !document.hidden && !$('dialog[open]') && root.closest('#detail-page') === (page ? $('#detail-page') : null);
  }

  function refreshVisibility() {
    for (const root of waiting.keys()) {
      observer.unobserve(root);
      if (canLoad(root)) observer.observe(root);
    }
    moreObserver.disconnect();
    if (page?.next && !page.loading && canLoad($('#detail-end'))) moreObserver.observe($('#detail-end'));
  }

  function populate(id, signal, work, lazy = true, preserve = false) {
    const { root, status, list } = sections.get(id);
    root.hidden = false;
    root.setAttribute('aria-busy', 'true');
    status.textContent = preserve && list.children.length ? '' : 'Загрузка…';
    if (!preserve) list.replaceChildren();
    async function run() {
      if (signal.aborted) return;
      waiting.delete(root);
      observer.unobserve(root);
      try {
        await work();
      } catch (error) {
        if (signal.aborted) return;
        root.removeAttribute('aria-busy');
        status.replaceChildren(document.createTextNode(error.message || 'Не удалось загрузить данные. '),
          button('secondary', 'Повторить', () => populate(id, signal, work, false, preserve)));
      }
    }
    if (lazy) {
      waiting.set(root, run);
      if (canLoad(root)) observer.observe(root);
    } else run();
  }

  async function pickSeeds(home) {
    const { signal } = home;
    const selected = new Map();
    function collect(list) {
      for (const track of list) {
        const key = track.artistInfo?.urn || artistKey(track);
        if (!track.urn || track.private || !canRecommend(track) || !key || selected.has(key)) continue;
        selected.set(key, track);
        if (selected.size === 2) break;
      }
    }
    collect([...heard, ...home.recent]);
    if (selected.size < 2) {
      try { collect(songs(await libraryPage('likes', signal))); }
      catch (error) { if (!selected.size || signal.aborted) throw error; }
    }
    if (!selected.size) collect(songs(await libraryPage('following-tracks', signal)));
    return [...selected.values()];
  }

  async function seeds(home) {
    const loading = home.sources ||= pickSeeds(home).catch(error => {
      if (home.sources === loading) home.sources = null;
      throw error;
    });
    return (await loading).filter(canRecommend);
  }

  async function releases(home) {
    const { signal } = home;
    const feed = await request('releases', signal);
    const albums = sets(feed).filter(list => list.album);
    const tracks = songs(feed);
    if (albums.length + tracks.length < 6) {
      try { appendTracks(tracks, songs(await libraryPage('following-tracks', signal))); }
      catch (error) { if (signal.aborted || !tracks.length && !albums.length) throw error; }
    }
    if (!albums.length && !tracks.length) {
      const artists = (await seeds(home)).filter(t => t.artistInfo);
      for (const song of artists) {
        appendTracks(tracks, songs(await request('tracks', signal, { urn: song.artistInfo.urn })).slice(0, 8));
      }
    }
    signal.throwIfAborted();
    const titles = new Set(albums.map(a => waveName(a.artist || '') + '/' + waveName(a.title)));
    const singles = tracks.filter(t => !titles.has(waveName(t.artist) + '/' + waveName(t.title)));
    home.releases = [...albums, ...singles]
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, 32);
    renderReleases(home);
  }

  function renderReleases(home) {
    const items = home.releases.filter(item => !item.url || canRecommend(item)).slice(0,16);
    const queue = items.filter(item => item.url);
    fill('releases', items.map(item => card(item, queue, 'release')));
  }

  function artistContext(id, artists) {
    const host = sections.get(id).extra;
    host.replaceChildren();
    for (const artist of artists) {
      const link = byline(artist.name, artist.urn ? artist : null);
      link.replaceChildren(el('span', 'context-name', artist.name));
      if (artist.avatar) {
        const dot = el('span', 'context-photo');
        photo(dot, artist.avatar);
        link.prepend(dot);
      }
      host.append(link);
    }
  }

  async function recommendations(home, signal) {
    const source = await seeds(home);
    signal.throwIfAborted();
    const responses = await Promise.allSettled(source.map(async track => {
      const cached = home.related?.find(group => group.seed.urn === track.urn && group.tracks.length);
      if (cached) return cached.tracks;
      return songs(await api('/api/related?' + new URLSearchParams({ urn: track.urn }), { signal }));
    }));
    signal.throwIfAborted();
    if (source.length && responses.every(r => r.status === 'rejected')) throw responses[0].reason;
    home.related = source.map((seed, index) => ({
      seed, tracks: responses[index].value || [],
    }));
    refreshRecommendations(home);
  }

  function requestRelated(home) {
    home.relatedController?.abort();
    home.relatedController = new AbortController();
    const signal = AbortSignal.any([home.signal,home.relatedController.signal]);
    populate('recommendations',signal,()=>recommendations(home,signal),true,Boolean(home.related));
  }

  function listened(track) {
    if (!account.connected || !track?.urn || track.private || !canRecommend(track) || heard[0]?.urn===track.urn) return;
    heard = [track,...heard.filter(t=>t.urn!==track.urn)].slice(0,8);
    const home = typeof overview==='undefined' ? null : overview;
    if (!home || home.signal.aborted) return;
    home.sources = null;
    if (home.relatedController) requestRelated(home);
  }

  function interestChanged(home) {
    if (!home || home.signal.aborted) return;
    if (home.chartTracks) renderCharts(home);
    if (home.releases) renderReleases(home);
    home.sources=null;
    refreshRecommendations(home);
    if (home.relatedController) requestRelated(home);
  }

  function refreshRecommendations(home) {
    if (!home?.related || home.signal.aborted) return;
    const groups = home.related.filter(group => canRecommend(group.seed));
    const source = groups.map(group => group.seed);
    const good = groups.map(group => group.tracks);
    const seen = new Set(home.recent.concat(source,heard).map(songKey));
    const tracks = [];
    // Alternate seeds and exclude duplicate uploads of the same song.
    for (let i = 0; i < Math.max(0, ...good.map(g => g.length)); i++) {
      for (const group of good) {
        const track = group[i];
        if (!canRecommend(track) || seen.has(songKey(track))) continue;
        seen.add(songKey(track));
        tracks.push(track);
      }
    }
    const people = source.map(t => t.artistInfo || { name: t.artist });
    const authors = new Set(people.map(a => a.urn));
    const cards = [];
    tracks.splice(12);
    tracks.forEach((track, i) => {
      cards.push(card(track, tracks, 'recommendation'));
      const artist = track.artistInfo;
      if (artist && !authors.has(artist.urn) && i % 3 === 0) {
        cards.push(card(artist));
        authors.add(artist.urn);
      }
    });
    artistContext('recommendations', people);
    fill('recommendations', cards);
    sections.get('recommendations').list.scrollLeft=0;
  }

  async function charts(home) {
    const tracks = [];
    appendTracks(tracks, (await collectionTracks('all-genres', home.signal)).filter(isFullTrack).slice(0, 50));
    home.signal.throwIfAborted();
    if (!tracks.length) {
      cache.delete('all-genres');
      throw new Error('В SoundCloud сейчас нет доступных треков для чарта.');
    }
    rememberMissingLikes(tracks);
    home.chartTracks=tracks;
    renderCharts(home);
  }

  function renderCharts(home) {
    const tracks=home.chartTracks.filter(canRecommend);
    sections.get('charts').extra.textContent = 'SoundCloud · Все жанры';
    fill('charts', tracks.map((track, index) => trackRow(track, index,
      { queue: tracks, rank: home.chartTracks.indexOf(track)+1, recommendations:true })));
  }

  async function suggestions(home) {
    const source = await seeds(home);
    const names = source.map(t => t.artist);
    if (!names.length) {
      const popular = await collectionTracks('all-genres', home.signal);
      if (popular.length) names.push(popular[0].artist);
    }
    const lists = new Map();
    const owned = new Set(home.playlists.map(item => item.urn));
    for (const name of names) {
      const data = await request('playlists', home.signal, { q: name.slice(0, 120) });
      for (const item of sets(data)) {
        if (!item.album && !owned.has(item.urn)) lists.set(item.urn, item);
      }
      if (lists.size >= 10) break;
    }
    home.signal.throwIfAborted();
    fill('suggested-playlists', [...lists.values()].slice(0, 16).map(item => card(item, null, 'playlist')));
  }

  function start(home) {
    if (home.signal.aborted || !account.connected) return;
    $('#home-more').hidden = false;
    populate('releases', home.signal, () => releases(home));
    requestRelated(home);
    populate('charts', home.signal, () => charts(home));
    populate('suggested-playlists', home.signal, () => suggestions(home));
  }

  function notice(message = '') {
    $('#detail-notice').textContent = message;
    $('#detail-notice').hidden = !message;
  }

  function paintHero(p) {
    const data = p.profile || p.item;
    const artist = p.kind !== 'set';
    const title = $('#detail-title');
    title.textContent = artist ? data.name : data.title;
    if (artist && data.verified) {
      const badge = el('span', 'verified', '✓');
      badge.title = 'Подтверждённый профиль';
      title.append(badge);
    }
    const info = $('#detail-info');
    info.replaceChildren();
    if (artist) info.textContent = followers(data.followers);
    else {
      info.append(byline(data.artist, data.artistInfo));
      const summary = [trackCount(data.count), dateText(data.date)].filter(Boolean);
      if (summary.length) info.append(' · ' + summary.join(' · '));
    }
    const art = $('.detail-art');
    const src = [data.banner, data.avatar, p.item.avatar, data.artwork, p.tracks?.[0]?.artwork]
      .find(url => url && !p.missingImages?.has(url));
    art.classList.toggle('has-banner', Boolean(src && src === data.banner));
    if (art.dataset.source !== (src || '')) {
      art.replaceChildren();
      art.dataset.source = src || '';
      photo(art, src, 500, () => {
        if (page !== p || p.controller.signal.aborted) return;
        (p.missingImages ||= new Set()).add(src);
        paintHero(p);
      });
    }
  }

  function setFollowButton(state, busy) {
    const follow = $('#artist-follow');
    follow.disabled = busy;
    follow.setAttribute('aria-pressed', String(state === true));
    $('#follow-label').textContent = busy ? 'Подождите…' : state === true ? 'Вы подписаны'
      : state === null ? 'Проверить подписку' : 'Подписаться';
    follow.title = state === true ? 'Отписаться в SoundCloud' : $('#follow-label').textContent;
  }

  // A list can briefly lag behind a confirmed PUT/DELETE. Don't cache reads
  // between visits, and never let this short-lived reconciliation cross users.
  function pruneFollows() {
    const now = Date.now();
    for (const [urn, change] of recentFollows) if (change.until <= now) recentFollows.delete(urn);
  }

  function mergeFollowings(current, incoming) {
    pruneFollows();
    const artists = new Map();
    for (const change of [...recentFollows.values()].reverse()) {
      if (change.following) artists.set(change.artist.urn, change.artist);
    }
    for (const artist of current) artists.set(artist.urn, artist);
    for (const raw of incoming || []) {
      const artist = person(raw);
      if (artist) artists.set(artist.urn, artist);
    }
    for (const [urn, change] of recentFollows) if (!change.following) artists.delete(urn);
    return [...artists.values()];
  }

  async function checkFollow(p) {
    const { urn } = p.item;
    pruneFollows();
    p.following = recentFollows.get(urn)?.following;
    if (!account.connected || writingFollows.has(urn) || p.following !== undefined) {
      setFollowButton(p.following, writingFollows.has(urn));
      return;
    }
    setFollowButton(null, true);
    const { signal } = p.controller;
    try {
      const state = await request('following', signal, { urn });
      if (page !== p || signal.aborted) return;
      if (typeof state.following !== 'boolean') throw new Error('Нет данных о подписке.');
      p.following = state.following;
      setFollowButton(state.following, false);
    } catch {
      if (page === p && !signal.aborted) setFollowButton(null, false);
    }
  }

  async function toggleFollow() {
    const p = page;
    if (!p || p.kind !== 'artist') return;
    if (!account.connected) return showAccount();
    const { urn } = p.item;
    notice();
    if (writingFollows.has(urn)) return;
    if (typeof p.following !== 'boolean') return checkFollow(p);
    const before = p.following;
    const owner = likes;
    writingFollows.add(urn);
    setFollowButton(before, true);
    try {
      const data = await api('/api/artist-follow', {
        method: 'POST', priority: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urn, following: !before }),
      });
      if (owner !== likes || !account.connected) return;
      if (data.following !== !before) throw new Error('SoundCloud не подтвердил изменение подписки.');
      p.following = data.following;
      const artist = p.profile || p.item;
      recentFollows.delete(urn);
      recentFollows.set(urn, { artist, following: data.following, until: Date.now() + 20000 });
      if (view.name === 'account' && account.section === 'following' && account.followingMode === 'artists') {
        account.followings = mergeFollowings(account.followings, []);
        render(true);
      }
    } catch (error) {
      if (page === p) notice(error.message);
    } finally {
      if (owner === likes) {
        writingFollows.delete(urn);
        if (page?.kind === 'artist' && page.item.urn === urn) {
          page.following = p.following;
          setFollowButton(p.following, false);
        }
      }
    }
  }

  async function pageData(p, kind, signal) {
    if (!p.saved[kind]) {
      const data = await request(kind, signal, { urn: p.item.urn });
      signal.throwIfAborted();
      p.saved[kind] = data;
    }
    return p.saved[kind];
  }

  function setActions(p) {
    const disabled = !p.tracks?.length;
    $('#detail-play').disabled = disabled;
    $('#detail-queue').disabled = disabled;
  }

  function renderSongs(p, appendFrom = 0) {
    const popular = p.kind === 'artist';
    const tracks = p.tracks;
    rememberMissingLikes(tracks.slice(appendFrom));
    const show = popular ? tracks.slice(0, 5) : tracks;
    const rows = show.slice(appendFrom).map((song, i) => trackRow(song, appendFrom + i, {
      queue: tracks, rank: appendFrom + i + 1, artistPage: p.kind !== 'set',
      metric: popular ? likesText(song.likes) || number(song.plays, ['прослушивание', 'прослушивания', 'прослушиваний']) : '',
    }));
    if (appendFrom) sections.get('popular').list.append(...rows);
    else fill('popular', rows, 'Нет доступных полных треков.');
    if (popular && (tracks.length > 5 || p.saved.tracks?.next)) {
      const all = button('secondary all-tracks', 'Все треки', () =>
        openPage({ kind: 'tracks', item: p.profile || p.item, saved: { tracks: p.saved.tracks } }));
      sections.get('popular').extra.replaceChildren(all);
    }
    setActions(p);
    paintHero(p);
    if (!popular && p.next) {
      $('#detail-end').hidden = false;
      refreshVisibility();
    }
  }

  async function primarySongs(p, signal) {
    const data = await pageData(p, p.kind === 'artist' ? 'tracks' : p.kind, signal);
    signal.throwIfAborted();
    if (!p.tracks) {
      p.tracks = songs(data);
      if (p.kind === 'artist') {
        p.tracks.sort((a, b) => (b.likes || 0) - (a.likes || 0) || (b.plays || 0) - (a.plays || 0));
      } else {
        p.seen = new Set();
        p.next = nextCursor(data.next, p.seen);
      }
    }
    renderSongs(p);
  }

  async function moreSongs() {
    const p = page;
    const end = $('#detail-end');
    if (!p?.next || p.loading || !canLoad(end)) return;
    moreObserver.disconnect();
    const signal = p.controller.signal;
    p.loading = true;
    end.textContent = 'Загрузка…';
    try {
      const data = await request(p.kind, signal, { urn: p.item.urn, [p.next.key]: p.next.value });
      signal.throwIfAborted();
      const start = p.tracks.length;
      appendTracks(p.tracks, songs(data));
      p.next = nextCursor(data.next, p.seen);
      p.loading = false;
      end.replaceChildren();
      end.hidden = !p.next;
      renderSongs(p, start);
    } catch (error) {
      if (signal.aborted) return;
      p.loading = false;
      end.replaceChildren(document.createTextNode(error.message), button('secondary', 'Повторить', moreSongs));
    }
  }

  function artistRows(p, signal) {
    populate('albums', signal, async () => {
      const lists = sets(await pageData(p, 'albums', signal)).filter(s => s.album);
      signal.throwIfAborted();
      lists.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
      fill('albums', lists.map(set => card(set, null, 'album')));
    }, !p.saved.albums);
    populate('reposts', signal, async () => {
      const tracks = songs(await pageData(p, 'reposts', signal)).slice(0, 5);
      signal.throwIfAborted();
      rememberMissingLikes(tracks);
      sections.get('reposts').extra.textContent = '↻  ' + p.item.name;
      fill('reposts', tracks.map((track, i) => trackRow(track, i, { queue: tracks, artistPage: true })));
    }, !p.saved.reposts);
    populate('similar-artists', signal, async () => {
      const data = await pageData(p, 'similar', signal);
      signal.throwIfAborted();
      const artists = new Map((data.artists || []).map(person).filter(Boolean).map(a => [a.urn, a]));
      artists.delete(p.item.urn);
      fill('similar-artists', [...artists.values()].map(item => card(item)));
    }, !p.saved.similar);
  }

  function leavePage() {
    page?.controller.abort();
    page = null;
    moreObserver.disconnect();
    detailRows.forEach(resetSection);
    $('#detail-end').hidden = true;
    $('#detail-end').replaceChildren();
    $('#detail-info').replaceChildren();
    $('#detail-title').textContent = '';
    $('.detail-art').replaceChildren();
    delete $('.detail-art').dataset.source;
    closeTrackMenu();
  }

  function openArtist(item) {
    if (item && !(page?.kind === 'artist' && item.urn === page.item.urn)) openPage({ kind: 'artist', item });
  }

  function openPage(p, restoring = false) {
    if (!restoring) {
      if (!page) returnTo = { y: scrollY, focus: document.activeElement };
      else {
        page.y = scrollY;
        page.offsets = detailRows.map(id => [id, sections.get(id).list.scrollLeft]);
        previous.push(page);
        if (previous.length > 4) previous.shift();
      }
    }
    leavePage();
    page = p;
    p.saved ||= {};
    p.controller = new AbortController();
    p.loading = false;
    const { signal } = p.controller;
    const artist = p.kind === 'artist';
    $('#detail-page').hidden = false;
    document.body.classList.add('details-open');
    $('#playlist-result').hidden = true;
    $('#like-status').hidden = true;
    notice();
    paintHero(p);
    setActions(p);
    $('#artist-follow').hidden = !artist;
    $('#artist-likes').hidden = !artist;
    sections.get('popular').name.textContent = artist ? 'Популярные' : p.kind === 'set' ? 'Треки'
      : p.kind === 'artist-likes' ? 'Лайки артиста' : 'Все треки';
    syncListEnd();
    refreshVisibility();
    if (artist) {
      pageData(p, 'artist', signal).then(data => {
        if (signal.aborted) return;
        const profile = person(data.artist);
        if (profile?.urn === p.item.urn) {
          p.profile = profile;
          paintHero(p);
        }
      }).catch(() => {}); // The artist data from the clicked item is still usable.
    }
    populate('popular', signal, () => primarySongs(p, signal), false);
    if (artist) {
      checkFollow(p);
      artistRows(p, signal);
    }
    $('#detail-back').focus({ preventScroll: true });
    window.scrollTo(0, 0);
    if (restoring) requestAnimationFrame(() => {
      if (signal.aborted) return;
      window.scrollTo(0, p.y);
      for (const [id, x] of p.offsets) sections.get(id).list.scrollLeft = x;
    });
  }

  function closeDetails() {
    if (!page) return;
    leavePage();
    previous.length = 0;
    $('#detail-page').hidden = true;
    document.body.classList.remove('details-open');
  }

  function back() {
    if (previous.length) return openPage(previous.pop(), true);
    closeDetails();
    refreshVisibility();
    syncListEnd();
    window.scrollTo(0, returnTo?.y || 0);
    if (returnTo?.focus?.isConnected) returnTo.focus.focus({ preventScroll: true });
    returnTo = null;
  }

  function reset() {
    const wasOpen = Boolean(page);
    closeDetails();
    if (wasOpen) window.scrollTo(0, 0);
    returnTo = null;
    homeRows.forEach(resetSection);
    $('#home-more').hidden = true;
  }

  function clearAccount() {
    heard = [];
    recentFollows.clear();
    writingFollows.clear();
    reset();
  }

  function init() {
    createSection('releases', 'Релизы');
    createSection('recommendations', 'Похоже на');
    createSection('charts', 'Чарты', 'ranked');
    createSection('suggested-playlists', 'Плейлисты');
    createSection('popular', 'Популярные', 'rows');
    createSection('albums', 'Альбомы');
    createSection('reposts', 'Репосты', 'rows');
    createSection('similar-artists', 'Похожие');
    observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting && canLoad(target)) waiting.get(target)?.();
      }
    }, { rootMargin: '0px' });
    moreObserver = new IntersectionObserver(entries => {
      if (entries.at(-1)?.isIntersecting) moreSongs();
    }, { rootMargin: '0px 0px 160px' });
    document.addEventListener('visibilitychange', refreshVisibility);
    for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('toggle', refreshVisibility);
    $('#artist-follow').onclick = toggleFollow;
    $('#artist-likes').onclick = () => {
      if (page?.kind === 'artist') openPage({ kind: 'artist-likes', item: page.profile || page.item });
    };
    $('#detail-back').onclick = back;
    $('#detail-play').onclick = () => play(page.tracks);
    $('#detail-queue').onclick = () => {
      enqueueTracks(page.tracks);
      notice('В очередь добавлено: ' + trackCount(page.tracks.length));
    };
    document.addEventListener('keydown', event => {
      if (!page || event.defaultPrevented || $('dialog[open]') || trackMenu) return;
      if (event.altKey && event.key === 'ArrowLeft' || event.key === 'Escape' && event.target !== $('#query')) {
        event.preventDefault();
        back();
      }
    });
  }

  return { init, start, reset, clearAccount, person, byline, dateText, openArtist, play, refreshRecommendations,
    listened, interestChanged, card, sets, mergeFollowings,
    get active() { return Boolean(page); } };
})();
