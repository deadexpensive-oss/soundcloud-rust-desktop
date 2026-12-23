// Optional soundwave catalog backend. No stored credentials, OAuth exchanges,
// redirects to arbitrary hosts, forwarded cookies, audio or public fetch URLs.
const origin = 'https://api.soundcloud.com';
const id = '[1-9][0-9]{0,19}';
const track = '(?:soundcloud:tracks:)?' + id;
const playlist = '(?:soundcloud:playlists:)?' + id;
const likes = new RegExp('^/likes/tracks/soundcloud:tracks:' + id + '$');
const playlistPath = new RegExp('^/playlists/' + playlist + '$');
const playlistTracks = new RegExp('^/playlists/' + playlist + '/tracks$');
const streamPath = new RegExp(
  '^/tracks/' + track + '/streams/(?:[A-Za-z0-9_:-]{1,128}/){0,4}[A-Za-z0-9_:-]{1,128}$',
);
const trackUrn = new RegExp('^soundcloud:tracks:' + id + '$');
const artist = '/users/soundcloud:users:' + id;
const artistTracks = new RegExp('^' + artist + '/tracks$');
const artistAlbums = new RegExp('^' + artist + '/playlists$');
const follow = new RegExp('^/me/followings/soundcloud:users:' + id + '$');
const readable = [
  /^\/me\/feed$/,
  /^\/playlists$/,
  follow,
  new RegExp('^' + artist + '(?:/(?:tracks|playlists|related|reposts/tracks|likes/tracks))?$'),
  /^\/me(?:\/(?:tracks|playlists|likes\/(?:tracks|playlists|system-playlists)|recently-played\/tracks|followings(?:\/tracks)?))?$/,
  new RegExp('^/tracks(?:/' + track + '(?:/related|/streams)?)?$'),
  new RegExp('^/playlists/' + playlist + '(?:/tracks)?$'),
  /^\/system-playlists\/(?:trending-by-genre:[a-z-]+|soundcloud:system-playlists:[a-zA-Z0-9:_-]{1,160})$/,
  /^\/resolve$/,
  streamPath,
];
const headers = {
  'Cache-Control': 'private, no-store',
  'Content-Type': 'application/json',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Soundwave-Catalog': '1',
};

function reply(status, body = '{}', extra = {}) {
  return new Response([204, 205, 304].includes(status) ? null : body, {
    status,
    headers: { ...headers, ...extra },
  });
}

async function bounded(body, limit) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new RangeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function isPermalink(text) {
  if (text.length > 2048) return false;
  const url = new URL(text);
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash &&
    ['soundcloud.com', 'on.soundcloud.com', 'snd.sc'].includes(url.hostname) &&
    url.pathname !== '/' && [...url.searchParams.keys()].every((k) => k === 'secret_token');
}

function validQuery(path, search) {
  const keys = new Set();
  for (const [key, value] of search) {
    if (keys.has(key) || !value || value.length > 2048 || /\p{Cc}/u.test(value)) return false;
    keys.add(key);
    const valid = {
      limit: () => /^([1-9]|[12][0-9]|30)$/.test(value) ||
        (value === '100' && (artistTracks.test(path) || playlistTracks.test(path))) || (value === '50' && artistAlbums.test(path)),
      offset: () => /^[0-9]{1,10}$/.test(value),
      cursor: () => true,
      q: () => (path === '/tracks' || path === '/playlists') && [...value].length <= 160,
      urns: () =>
        path === '/tracks' && value.split(',').length <= 30 &&
        value.split(',').every((t) => trackUrn.test(t)),
      access: () =>
        value === 'playable' || (playlistPath.test(path) && value === 'playable,preview,blocked'),
      show_tracks: () =>
        (path === '/me/playlists' || path === '/playlists' || artistAlbums.test(path))
          ? value === 'false' : playlistPath.test(path) && value === 'true',
      linked_partitioning: () => value === 'true',
      secret_token: () => /^\/(?:tracks|playlists)\//.test(path) && value.length <= 256,
      url: () => path === '/resolve' && isPermalink(value),
    };
    if (!Object.hasOwn(valid, key) || !valid[key]()) return false;
  }
  if (path === '/tracks') return keys.has('q') !== keys.has('urns');
  if (path === '/playlists') return keys.has('q') && keys.has('show_tracks');
  if (path === '/me/followings') return [...keys].every(k => ['limit','offset','cursor'].includes(k));
  if (follow.test(path)) return keys.size === 0;
  if (path === '/resolve') return keys.size === 1 && keys.has('url');
  return true;
}

function only(obj, keys) {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).every((k) => keys.includes(k));
}

function playlistBody(body, create) {
  if (!only(body, ['playlist'])) return false;
  const p = body.playlist;
  if (
    !only(p, create ? ['title', 'sharing', 'tracks'] : ['tracks']) ||
    !Array.isArray(p.tracks) || p.tracks.length > 2000 ||
    !p.tracks.every((t) => only(t, ['urn']) && typeof t.urn === 'string' && trackUrn.test(t.urn))
  ) return false;
  return !create || (p.tracks.length === 1 && p.sharing === 'private' &&
    typeof p.title === 'string' && p.title.trim() && [...p.title].length <= 80);
}

function catalogRequest(data, authorization) {
  if (!only(data, ['method', 'resource', 'body'])) return null;
  const { method, resource, body } = data;
  if (
    typeof resource !== 'string' || resource.length > 12288 || !/^\/[a-z]/.test(resource) ||
    /[\p{Cc}\s\\#]/u.test(resource)
  ) return null;
  const path = resource.split('?', 1)[0];
  const url = new URL(resource, origin);
  if (url.origin !== origin || path !== url.pathname || path.includes('%')) return null;
  let payload;
  if (method === 'GET') {
    if (body != null || !readable.some((re) => re.test(path)) || !validQuery(path, url.searchParams)) {
      return null;
    }
  } else {
    if (url.search) return null;
    if ((method === 'POST' && path === '/playlists') || (method === 'PUT' && playlistPath.test(path))) {
      if (!playlistBody(body, method === 'POST')) return null;
      payload = JSON.stringify(body);
    } else if (
      body != null || !((['POST', 'DELETE'].includes(method) && likes.test(path)) ||
        (['PUT', 'DELETE'].includes(method) && follow.test(path)) ||
        (method === 'POST' && path === '/disconnect'))
    ) return null;
  }
  const headers = { Authorization: authorization, Accept: 'application/json' };
  if (payload) headers['Content-Type'] = 'application/json';
  return { url, method, headers, body: payload };
}

function catalogLocation(url, location) {
  if (!location || location.length > 8192) return null;
  const next = new URL(location, url);
  if (next.protocol !== 'https:' || next.username || next.password || next.port || next.hash) {
    return null;
  }
  if (
    url.pathname === '/resolve' && next.origin === origin &&
    /^\/(?:tracks|playlists)\//.test(next.pathname) && readable.some((re) => re.test(next.pathname))
  ) return next.href;
  if (
    streamPath.test(url.pathname) && next.pathname.endsWith('.m3u8') &&
    (next.hostname === 'playback.media-streaming.soundcloud.cloud' ||
      next.hostname.endsWith('.sndcdn.com'))
  ) return next.href;
  return null;
}

async function catalogReply(r, url, method) {
  const code = r.status;
  if ([301, 302, 303, 307, 308].includes(code)) {
    await r.body?.cancel();
    const location = catalogLocation(url, r.headers.get('Location'));
    return location ? reply(302, null, { Location: location }) : reply(502);
  }
  if (code === 403) {
    // Distinguish a network-wide refusal from a single unavailable track.
    const msg = new TextDecoder().decode(await bounded(r.body, 16384)).toLowerCase();
    return reply(
      msg.includes('distribution is configured to block access from your country') ? 502 : 403,
    );
  }
  // The player only needs the outcome of an edit. A successful empty response
  // must not look like a failed write or prompt the user to repeat the edit.
  if (method !== 'GET' && r.ok) {
    await r.body?.cancel();
    return reply(code);
  }
  if (!r.ok || code === 204 || code === 205 || streamPath.test(url.pathname)) {
    await r.body?.cancel();
    return reply(code >= 400 || code === 204 || code === 205 ? code : 502);
  }
  if (!/^application\/(?:[a-z0-9.+-]+\+)?json\b/i.test(r.headers.get('Content-Type') || '')) {
    await r.body?.cancel();
    return reply(502);
  }
  return reply(code, await bounded(r.body, 8 * 1024 * 1024));
}

// Best-effort, per running instance. No disk, logs or persistent identifier.
function rateLimit() {
  let interval = 0;
  const counts = new Map();
  return (address, probe) => {
    const minute = Math.floor(Date.now() / 60000);
    if (interval !== minute) {
      counts.clear();
      interval = minute;
    }
    const key = (probe ? 'probe:' : 'api:') + address;
    if (counts.size >= 4096 && !counts.has(key)) return false;
    const count = (counts.get(key) || 0) + 1;
    counts.set(key, count);
    return count <= (probe ? 6 : 120);
  };
}

export function createHandler(send = fetch) {
  const allow = rateLimit();
  return async (request, info) => {
    const endpoint = new URL(request.url);
    const probe = endpoint.pathname === '/v1/check' && request.method === 'GET';
    if (
      endpoint.search || (!probe && (endpoint.pathname !== '/v1/catalog' || request.method !== 'POST'))
    ) return reply(404);
    if (request.headers.has('Origin') || request.headers.has('Cookie')) return reply(400);
    if (!allow(info?.remoteAddr?.hostname || 'unknown', probe)) return reply(429);
    let params;
    if (probe) {
      if (request.headers.has('Authorization')) return reply(400);
      params = { url: new URL('/me', origin), method: 'GET', headers: { Accept: 'application/json' } };
    } else {
      const auth = request.headers.get('Authorization') || '';
      if (
        !/^OAuth [A-Za-z0-9._~+/=-]{8,4096}$/.test(auth) ||
        !/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')
      ) return reply(400);
      try {
        const input = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(await bounded(request.body, 128 * 1024)),
        );
        params = catalogRequest(input, auth);
      } catch {
        return reply(400);
      }
      if (!params) return reply(400);
    }
    const { url, ...init } = params;
    try {
      const r = await send(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(probe ? 4500 : 8500),
      });
      if (probe) {
        await r.body?.cancel();
        return reply(r.status === 401 ? 204 : r.status === 429 ? 429 : 502);
      }
      return await catalogReply(r, url, init.method);
    } catch {
      return reply(502);
    }
  };
}

if (import.meta.main) {
  Deno.serve({ onListen() {} }, createHandler());
}
