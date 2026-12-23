import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from './main.mjs';

const origin = 'https://test.invalid';
const auth = 'OAuth fake-test-token';
const route = (resource, method = 'GET', body = null) => ({ resource, method, body });
function call(request, headers, path = '/v1/catalog') {
  return new Request(origin + path, {
    method: 'POST',
    headers: { authorization: auth, 'Content-Type': 'application/json', ...headers },
    body: typeof request === 'string' ? request : JSON.stringify(request),
  });
}
const ok = () => Response.json({ tracks: [] });

test('fixed upstream for catalog reads, no cookies, query logging or implicit redirects', async () => {
  let seen;
  const handle = createHandler((url, init) => {
    seen = { url, init };
    return Response.json({ tracks: [] }, {
      headers: { 'Set-Cookie': 'unwanted=1', 'x-extra': 'private' },
    });
  });
  for (
    const resource of [
      '/me',
      '/me/likes/tracks?limit=30&linked_partitioning=true&cursor=next%2Fpage',
      '/me/playlists?show_tracks=false',
      '/me/likes/playlists',
      '/me/likes/system-playlists',
      '/me/recently-played/tracks',
      '/me/followings/tracks',
      '/me/followings?limit=30&offset=30',
      '/me/feed?limit=30&access=playable',
      '/me/followings/soundcloud:users:92',
      '/users/soundcloud:users:92',
      '/users/soundcloud:users:92/tracks?limit=100&access=playable&linked_partitioning=true',
      '/users/soundcloud:users:92/playlists?limit=50&show_tracks=false',
      '/users/soundcloud:users:92/reposts/tracks?limit=15',
      '/users/soundcloud:users:92/likes/tracks?limit=30&linked_partitioning=true&access=playable',
      '/playlists/soundcloud:playlists:92/tracks?limit=100&offset=30&linked_partitioning=true',
      '/users/soundcloud:users:92/related?limit=14',
      '/playlists?q=night&show_tracks=false',
      '/me/tracks',
      '/tracks?limit=30&q=%D0%BA%D0%BE%D1%82&access=playable',
      '/tracks?urns=soundcloud%3Atracks%3A2&limit=1',
      '/tracks/123',
      '/tracks/soundcloud:tracks:1/related?access=playable&limit=8',
      '/tracks/soundcloud:tracks:1/streams?secret_token=s-test',
      '/playlists/soundcloud:playlists:2/tracks?limit=5',
      '/playlists/soundcloud:playlists:2?access=playable%2Cpreview%2Cblocked&show_tracks=true',
      '/system-playlists/trending-by-genre:all-genres?access=playable',
      '/system-playlists/soundcloud:system-playlists:personalized:2',
    ]
  ) {
    const response = await handle(call(route(resource), { 'X-Client-Secret': 'do-not-forward' }));
    assert.equal(response.status, 200, resource);
    assert.deepEqual(await response.json(), { tracks: [] });
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(response.headers.get('X-Soundwave-Catalog'), '1');
    assert.equal(response.headers.has('Set-Cookie'), false);
    assert.equal(response.headers.has('x-extra'), false);
    assert.equal(seen.url.href, 'https://api.soundcloud.com' + resource);
    assert.deepEqual(seen.init.headers, { Accept: 'application/json', Authorization: auth });
    assert.equal(seen.init.redirect, 'manual');
    assert.equal(seen.init.method, 'GET');
    assert.equal(seen.init.body, undefined);
  }
});

test('playlist writes, likes and disconnect have strict methods and single submission', async () => {
  const submitted = [];
  const handle = createHandler((url, init) => {
    submitted.push([url.pathname, init.method, init.body && JSON.parse(init.body)]);
    return new Response(null, { status: 204 });
  });
  const tracks = [{ urn: 'soundcloud:tracks:1' }];
  const actions = [
    route('/playlists', 'POST', { playlist: { title: 'Тест', sharing: 'private', tracks } }),
    route('/playlists/soundcloud:playlists:43', 'PUT', { playlist: { tracks } }),
    route('/playlists/soundcloud:playlists:43', 'PUT', { playlist: { tracks: [] } }),
    route('/likes/tracks/soundcloud:tracks:1', 'POST'),
    route('/likes/tracks/soundcloud:tracks:1', 'DELETE'),
    route('/me/followings/soundcloud:users:92', 'PUT'),
    route('/me/followings/soundcloud:users:92', 'DELETE'),
    route('/disconnect', 'POST'),
  ];
  for (const action of actions) {
    const response = await handle(call(action));
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
  }
  assert.deepEqual(submitted, actions.map((a) => [a.resource, a.method, a.body || undefined]));
});

test('empty success and private write responses are acknowledged without a second edit', async () => {
  for (const [status, payload] of [[200, null], [201, 'private response']]) {
    let attempts = 0;
    const handle = createHandler(() => {
      attempts++;
      return new Response(payload, { status });
    });
    const r = await handle(call(route('/likes/tracks/soundcloud:tracks:22', 'POST')));
    assert.equal(r.status, status);
    assert.equal(await r.text(), '{}');
    assert.equal(attempts, 1);
  }
});

test('non-catalog URLs, OAuth exchanges and unrecognized payloads never hit upstream', async () => {
  let attempts = 0;
  const handle = createHandler(() => {
    attempts++;
    return ok();
  });
  for (
    const request of [
      call(route('/me'), { Authorization: '' }),
      call(route('/me'), { Authorization: 'Basic abcdefgh' }),
      call(route('/me'), { 'Content-Type': 'text/plain' }),
      call(route('/me'), { cookie: 'x=test' }),
      call(route('/me'), { Origin: 'https://test.invalid' }),
      call(route('/me'), {}, '/v1/catalog?x=1'),
      call('!'),
      call('x'.repeat(131073)),
      call({ method: 'GET', resource: '/me', extra: 42 }),
      ...[
        '/oauth/token',
        '/me?client_secret=x',
        '/tracks?access=playable&client_id=bad',
        '/tracks?q=x&limit=1000',
        '/playlists?limit=30',
        '/users/soundcloud:users:92/playlists?show_tracks=true',
        '/users/soundcloud:users:92/related?limit=100',
        '/users/soundcloud:users:92/likes/tracks?limit=100',
        '/users/soundcloud:users:92/likes/users',
        '/tracks?q=q&q=b',
        '/me/followings?access=playable',
        '//test.invalid/me',
        '/tracks/../me',
        '/tracks/1/streams/..',
        '/me#foo',
        '/tracks/%2e%2e/me',
        '/tracks/1/streams//host',
        '/tracks/1/streams/file.mp3',
        'https://test.invalid/a',
        '/foo\\bar',
        '/tracks/1/stream',
        '/resolve?url=https%3A%2F%2Ftest.invalid%2Fa',
        '/resolve?url=http://soundcloud.com/a/b',
        '/resolve?url=https://soundcloud.com@other.invalid/a/b',
      ].map((path) => call(route(path))),
      call(route('/me', 'POST')),
      call(route('/me/followings/soundcloud:users:92', 'POST')),
      call(route('/me/followings/soundcloud:users:92', 'PUT', {})),
      call(route('/me/followings/soundcloud:tracks:92', 'DELETE')),
      call(route('/me', 'DELETE')),
      call(route('/me', 'GET', {})),
      call(route('/playlists', 'POST', { playlist: { sharing: 'public', title: 'bad', tracks: [] } })),
      call(route('/playlists/3', 'PUT', { playlist: { title: 'bad', tracks: [] } })),
      call(route('/playlists/3', 'PUT', { playlist: { tracks: [{ urn: 'other:1' }] } })),
    ]
  ) {
    const r = await handle(request);
    assert.ok([400, 404].includes(r.status), String(r.status));
  }
  assert.equal(attempts, 0);
});

test('the client receives an allowed redirect only, never audio or an external redirect', async () => {
  const stream = '/tracks/soundcloud:tracks:42/streams/hls/aac/160';
  const resolve = '/resolve?url=' + encodeURIComponent('https://soundcloud.com/a/b');
  for (
    const [resource, target, expected] of [
      [stream, 'https://playback.media-streaming.soundcloud.cloud/music.m3u8?Policy=test', 302],
      [stream, 'https://cf-media.sndcdn.com/abc.m3u8', 302],
      [resolve, 'https://api.soundcloud.com/tracks/soundcloud:tracks:42', 302],
      [resolve, 'https://evil.invalid/tracks/1', 502],
      [stream, 'https://cf-media.sndcdn.com.other.invalid/music.m3u8', 502],
      [stream, 'https://foo.sndcdn.com:9999/a.m3u8', 502],
      [stream, 'https://foo.sndcdn.com/a.mp3', 502],
      [stream, 'http://foo.sndcdn.com/a.m3u8', 502],
      [stream, 'https://user@foo.sndcdn.com/a.m3u8', 502],
    ]
  ) {
    let count = 0;
    const handle = createHandler(() => {
      count++;
      return new Response(null, { status: 302, headers: { Location: target } });
    });
    const r = await handle(call(route(resource)));
    assert.equal(r.status, expected, target);
    assert.equal(r.headers.get('Location'), expected === 302 ? target : null);
    assert.equal(count, 1);
  }
  for (const payload of [new Response('no', { headers: { 'Content-Type': 'audio/aac' } }), ok()]) {
    const r = await createHandler(() => payload)(call(route(stream)));
    assert.equal(r.status, 502);
  }
});

test('upstream errors never expose raw bodies, no retry, limit sizes and respect track access', async () => {
  for (const code of [401, 403, 404, 409, 410, 412, 422, 429, 451, 500, 503]) {
    const handle = createHandler(() => new Response('private message', { status: code }));
    const r = await handle(call(route('/me')));
    assert.equal(r.status, code);
    assert.equal(await r.text(), '{}');
  }
  for (
    const invalid of [
      () =>
        new Response('The distribution is configured to block access from your country.', {
          status: 403,
        }),
      () =>
        new Response(new Uint8Array(8 * 1024 * 1024 + 1), {
          headers: { 'Content-Type': 'application/json' },
        }),
      () => new Response('html', { headers: { 'Content-Type': 'text/html' } }),
      () => {
        throw Error('do not forward');
      },
    ]
  ) {
    const r = await createHandler(invalid)(call(route('/me')));
    assert.equal(r.status, 502);
    assert.equal(await r.text(), '{}');
  }
});

test('diagnostic is anonymous, rate-limited without blocking the catalog', async () => {
  const captured = [];
  const handle = createHandler((url, init) => {
    captured.push([url.pathname, init.headers.Authorization]);
    return init.headers.Authorization ? ok() : new Response(null, { status: 401 });
  });
  const probe = () => new Request(origin + '/v1/check');
  for (let i = 0; i < 6; i++) assert.equal((await handle(probe())).status, 204);
  assert.equal((await handle(probe())).status, 429);
  assert.equal(captured.length, 6);
  assert.ok(captured.every(([path, auth]) => path === '/me' && !auth));
  assert.equal((await handle(call(route('/me')))).status, 200);
});
