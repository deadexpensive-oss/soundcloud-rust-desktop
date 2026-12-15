import assert from 'node:assert/strict';
import {createCipheriv, createHash, randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {createHandler as makeHandler} from './yandex.js';
import {spec} from './yandex-gateway.mjs';

const env = {SOUNDCLOUD_CLIENT_ID: 'test-id', SOUNDCLOUD_CLIENT_SECRET: 'test-only'};
const tokens = {access_token: 'access', refresh_token: 'refresh', expires_in: 3600};
const verifier = 'x'.repeat(43);

function seal({SOUNDCLOUD_CLIENT_ID: id, SOUNDCLOUD_CLIENT_SECRET: secret}) {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const enc = createCipheriv('aes-256-gcm', key, nonce);
  enc.setAAD(Buffer.from(id));
  const box = Buffer.concat([nonce, enc.update(secret), enc.final(), enc.getAuthTag()]);
  const path = '/function/storage/auth/' + createHash('sha256').update(box).digest('hex');
  const config = {SOUNDCLOUD_CLIENT_ID: id, SOUNDWAVE_AUTH_BOX: box.toString('base64')};
  return {config, key, path};
}

function createHandler(env, upstream, now) {
  const {config, key, path} = seal(env);
  return makeHandler(config, upstream, now, async file => {
    assert.equal(file, path);
    return Buffer.from(key);
  });
}

function event(path, input, encoded = false) {
  const body = input === undefined ? '' : JSON.stringify(input);
  return {
    version: '2.0',
    rawPath: '/v1/' + path,
    rawQueryString: '',
    headers: {'Content-Type': 'application/json; charset=utf-8'},
    requestContext: {http: {method: input === undefined ? 'GET' : 'POST', sourceIp: '192.0.2.1'}},
    isBase64Encoded: encoded,
    body: encoded ? Buffer.from(body).toString('base64') : body,
  };
}

test('gateway exposes just three routes to a private function', () => {
  const fn = 'a'.repeat(20);
  const invoker = 'b'.repeat(20);
  const gateway = spec(fn, invoker);
  const methods = {};
  for (const [path, definition] of Object.entries(gateway.paths)) {
    methods[path] = Object.keys(definition);
    for (const endpoint of Object.values(definition)) {
      const target = endpoint['x-yc-apigateway-integration'];
      assert.equal(target.type, 'cloud_functions');
      assert.equal(target.payload_format_version, '2.0');
      assert.equal(target.function_id, fn);
      assert.equal(target.service_account_id, invoker);
    }
  }
  assert.deepEqual(methods, {'/v1/config': ['get'], '/v1/exchange': ['post'], '/v1/refresh': ['post']});
  assert.equal(gateway['x-yc-apigateway'].rateLimit.allRequests.rpm, 2);
  assert.equal(spec(fn, invoker, 180)['x-yc-apigateway'].rateLimit.allRequests.rpm, 180);
  assert.throws(() => spec(fn, invoker, 0));
  assert.throws(() => spec(fn, ''));
});

test('Yandex config is public, credentials and any extra upstream fields stay private', async () => {
  const handler = createHandler(env);
  const result = await handler(event('config'));
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(result.body), {
    client_id: env.SOUNDCLOUD_CLIENT_ID, redirect_uri: 'http://127.0.0.1:8765/callback',
  });
  assert.equal((await makeHandler({})(event('config'))).statusCode, 503);
});

test('a different client, key or changed ciphertext stops authentication without disclosure', async () => {
  const {config, key} = seal(env);
  const changed = Buffer.from(config.SOUNDWAVE_AUTH_BOX, 'base64');
  changed[13] ^= 1;
  for (const [settings, bytes] of [
    [{...config, SOUNDCLOUD_CLIENT_ID: 'other'}, key],
    [config, randomBytes(32)],
    [{...config, SOUNDWAVE_AUTH_BOX: changed.toString('base64')}, key],
  ]) {
    let called = false;
    const handler = makeHandler(settings, () => { called = true; }, Date.now, () => Buffer.from(bytes));
    const response = await handler(event('refresh', {refresh_token: 'old'}));
    assert.equal(response.statusCode, 503);
    assert.deepEqual(JSON.parse(response.body), {error: 'auth_unavailable'});
    assert.equal(called, false);
  }
});

test('temporary key read errors are recoverable and warm invocations reuse a single read', async () => {
  const {config, key} = seal(env);
  let reads = 0;
  const handler = makeHandler(config, undefined, Date.now, () => {
    if (++reads === 1) throw Error('temporary error');
    return Buffer.from(key);
  });
  assert.equal((await handler(event('config'))).statusCode, 503);
  const requests = Array.from({length: 5}, () => handler(event('config')));
  for (const response of await Promise.all(requests)) assert.equal(response.statusCode, 200);
  assert.equal(reads, 2);
});

test('Yandex OAuth passes PKCE and refresh to the fixed upstream once each', async () => {
  const calls = [];
  const handler = createHandler(env, (url, init) => {
    calls.push({url, fields: Object.fromEntries(init.body), redirect: init.redirect});
    return Response.json({...tokens, extra: env.SOUNDCLOUD_CLIENT_SECRET});
  });
  for (const request of [
    event('exchange', {code: 'auth-code', code_verifier: verifier}),
    event('refresh', {refresh_token: 'previous'}, true),
  ]) {
    request.headers.host = 'untrusted.invalid';
    const result = await handler(request);
    assert.equal(result.statusCode, 200);
    assert.equal(result.isBase64Encoded, false);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(result.body), tokens);
  }
  assert.equal(calls.length, 2);
  for (const {url, fields, redirect} of calls) {
    assert.equal(url, 'https://secure.soundcloud.com/oauth/token');
    assert.equal(redirect, 'manual');
    assert.equal(fields.client_secret, env.SOUNDCLOUD_CLIENT_SECRET);
  }
  assert.equal(calls[0].fields.code_verifier, verifier);
  assert.equal(calls[1].fields.refresh_token, 'previous');
});

test('Yandex rejects malformed gateway events before sending anything upstream', async () => {
  let upstreamCalls = 0;
  const handler = createHandler(env, () => { upstreamCalls++; });
  const valid = event('refresh', {refresh_token: 'old'});
  const encoded = event('refresh', {refresh_token: 'old'}, true);
  for (const [input, expected] of [
    [undefined, 404], [{...valid, version: '1.0'}, 404],
    [event('guest', {}), 404], [event('config', {}), 405], [event('exchange'), 405],
    [{...valid, rawQueryString: 'q=1'}, 404],
    [{...valid, queryStringParameters: {q: '1'}}, 404],
    [{...valid, rawPath: '/v1/a/../refresh'}, 404],
    [{...valid, headers: {}}, 400],
    [{...valid, requestContext: {http: {method: 'POST'}}}, 400],
    [{...valid, body: 'я'.repeat(4097)}, 400],
    [{...encoded, body: encoded.body + '#'}, 400],
    [event('refresh', {refresh_token: 'x'.repeat(9000)}, true), 400],
    [event('refresh', {refresh_token: 'a', client_secret: 'b'}), 400],
  ]) {
    assert.equal((await handler(input)).statusCode, expected);
  }
  assert.equal(upstreamCalls, 0);
});

test('Yandex limits token requests by gateway IP and releases the limit after a minute', async () => {
  let time = 0;
  const handler = createHandler(env, () => Response.json(tokens), () => time);
  const request = event('refresh', {refresh_token: 'old'});
  for (let i = 0; i < 12; i++) {
    request.headers['x-forwarded-for'] = '192.0.2.' + (10 + i);
    assert.equal((await handler(request)).statusCode, 200);
  }
  assert.equal((await handler(event('exchange', {code: 'x', code_verifier: verifier}))).statusCode, 429);
  assert.equal((await handler(event('config'))).statusCode, 200);
  const other = event('refresh', {refresh_token: 'other'});
  other.requestContext.http.sourceIp = '2001:db8::1';
  assert.equal((await handler(other)).statusCode, 200);
  time += 60_000;
  assert.equal((await handler(request)).statusCode, 200);
});
