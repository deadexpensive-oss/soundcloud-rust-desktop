import assert from 'node:assert/strict';
import {test} from 'node:test';
import {handleRequest} from './broker.mjs';
import worker from './cloudflare.mjs';

const env = {SOUNDCLOUD_CLIENT_ID: 'app-id', SOUNDCLOUD_CLIENT_SECRET: 'test-secret'};
const redirect = 'http://127.0.0.1:8765/callback';
const tokens = {access_token: 'user-access', refresh_token: 'user-refresh', expires_in: 3600};

const request = (path, body) => new Request('https://auth.example.test/v1/' + path,
  body === undefined ? {} : {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });

test('only the OAuth client ID and redirect are public', async () => {
  const response = await handleRequest(request('config'), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {client_id: 'app-id', redirect_uri: redirect});
  assert.equal((await handleRequest(request('config'), {})).status, 503);
});

test('exchanges a PKCE code and refreshes the same user grant through SoundCloud', async () => {
  const verifier = 'x'.repeat(43);
  for (const [path, body, expectedForm] of [
    ['exchange', {code: 'auth-code', code_verifier: verifier},
      {grant_type: 'authorization_code', code: 'auth-code', code_verifier: verifier, redirect_uri: redirect}],
    ['refresh', {refresh_token: 'user-refresh'},
      {grant_type: 'refresh_token', refresh_token: 'user-refresh'}],
  ]) {
    const response = await handleRequest(request(path, body), env, (url, options) => {
      assert.equal(url, 'https://secure.soundcloud.com/oauth/token');
      assert.equal(options.redirect, 'manual');
      assert.deepEqual(Object.fromEntries(options.body), {
        ...expectedForm, client_id: 'app-id', client_secret: 'test-secret',
      });
      return Response.json({...tokens, extra: 'upstream data'});
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), tokens);
  }
});

test('rejects unknown routes and unexpected, malformed or oversized input', async () => {
  let called = false;
  const upstream = () => { called = true; return Response.json(tokens); };
  for (const [probe, status] of [
    [request('guest', {}), 404],
    [request('exchange'), 405],
    [request('exchange', {code: 'x', code_verifier: 'short'}), 400],
    [request('exchange', {code: 'x', code_verifier: 'x'.repeat(43), redirect_uri: 'https://example.test/'}), 400],
    [request('refresh', {refresh_token: 'x'.repeat(9000)}), 400],
  ]) {
    assert.equal((await handleRequest(probe, env, upstream)).status, status);
  }
  assert.equal(called, false);
});

test('does not disclose upstream errors or secrets', async () => {
  const response = await handleRequest(request('refresh', {refresh_token: 'old-token'}), env,
    () => Response.json({error: 'opaque error', detail: 'test-secret'}, {status: 400}));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {error: 'oauth_rejected'});
});

test('Cloudflare protects exchange and refresh with both limits', async () => {
  const keys = [];
  const limited = {
    ...env,
    AUTH_PER_ADDRESS: {limit: async ({key}) => {
      keys.push(key);
      return {success: true};
    }},
    AUTH_PER_LOCATION: {limit: async ({key}) => {
      keys.push(key);
      return {success: false};
    }},
  };
  assert.equal((await worker.fetch(request('config'), limited)).status, 200);
  const refresh = request('refresh', {refresh_token: 'old-token'});
  refresh.headers.set('CF-Connecting-IP', '192.0.2.1');
  assert.equal((await worker.fetch(refresh, limited)).status, 429);
  assert.deepEqual(keys, ['192.0.2.1', 'oauth']);
  assert.equal((await worker.fetch(request('exchange', {}), env)).status, 503);
});
