// Node.js 22, entry point yandex.handler. The private function only accepts
// the HTTP v2 events produced by the soundwave API Gateway.
const {isIP} = require('node:net');
const {createHash, createDecipheriv} = require('node:crypto');
const {readFile} = require('node:fs/promises');
const broker = import('./broker.mjs');
const paths = new Map([
  ['/v1/config', 'GET'],
  ['/v1/exchange', 'POST'],
  ['/v1/refresh', 'POST'],
]);

function failure(statusCode, error) {
  return {
    statusCode,
    headers: {'cache-control': 'no-store', 'content-type': 'application/json'},
    body: JSON.stringify({error}),
    isBase64Encoded: false,
  };
}

function decodeBody(event, limit) {
  const {body, isBase64Encoded} = event;
  if (typeof body !== 'string' || body.length === 0) return null;
  if (isBase64Encoded === true) {
    if (body.length > Math.ceil(limit / 3) * 4) return null;
    const bytes = Buffer.from(body, 'base64');
    return bytes.length <= limit && bytes.toString('base64') === body ? bytes : null;
  }
  if (isBase64Encoded || body.length > limit || Buffer.byteLength(body) > limit) return null;
  return body;
}

// The function configuration contains only the public ID and a sealed
// secret. A separate service account can read the key from a private,
// read-only bucket. Neither the key nor the secret is in the code archive.
async function credentials(env, readKey) {
  const id = env.SOUNDCLOUD_CLIENT_ID;
  const box = env.SOUNDWAVE_AUTH_BOX;
  if (!id || !box || box.length > 1024) throw new Error('Missing configuration');
  const bytes = Buffer.from(box, 'base64');
  if (bytes.length <= 28 || bytes.toString('base64') !== box) throw new Error('Invalid box');
  const name = createHash('sha256').update(bytes).digest('hex');
  const key = await readKey('/function/storage/auth/' + name);
  try {
    const decrypt = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decrypt.setAAD(Buffer.from(id));
    decrypt.setAuthTag(bytes.subarray(-16));
    const clear = Buffer.concat([decrypt.update(bytes.subarray(12, -16)), decrypt.final()]);
    try {
      return {SOUNDCLOUD_CLIENT_ID: id, SOUNDCLOUD_CLIENT_SECRET: clear.toString('utf8')};
    } finally { clear.fill(0); }
  } finally { key.fill(0); }
}

function createHandler(env, upstream, now = Date.now, readKey = readFile) {
  // Share one read on cold start. A transient mount error can be retried.
  let pending;
  function getCredentials() {
    pending ??= credentials(env, readKey).catch(error => {
      pending = undefined;
      throw error;
    });
    return pending;
  }
  // The gateway enforces the overall rate. This second, per-instance limit
  // uses the address supplied by the gateway, never a forwarded HTTP header.
  const addresses = new Map();
  function admit(address) {
    const time = now();
    if (addresses.size >= 512) {
      for (const [key, state] of addresses) {
        if (state.until <= time) addresses.delete(key);
      }
    }
    let state = addresses.get(address);
    if (!state || state.until <= time) {
      if (!state && addresses.size >= 512) return false;
      state = {count: 0, until: time + 60_000};
      addresses.set(address, state);
    }
    return ++state.count <= 12;
  }

  return async function handler(event) {
    try {
      const path = event?.rawPath;
      const http = event?.requestContext?.http;
      if (event?.version !== '2.0' || !paths.has(path) || event.rawQueryString ||
          Object.keys(event.queryStringParameters ?? {}).length) {
        return failure(404, 'not_found');
      }
      if (http?.method !== paths.get(path)) return failure(405, 'method_not_allowed');
      const {handleRequest, maxBodyBytes} = await broker;
      const options = {method: http.method};
      if (http.method === 'POST') {
        if (!isIP(http.sourceIp)) return failure(400, 'invalid_request');
        if (!admit(http.sourceIp)) return failure(429, 'rate_limited');
        const type = Object.entries(event.headers ?? {}).find(([name]) =>
          name.toLowerCase() === 'content-type')?.[1];
        if (typeof type !== 'string' || type.split(';')[0].trim() !== 'application/json') {
          return failure(400, 'invalid_request');
        }
        options.headers = {'Content-Type': 'application/json'};
        options.body = decodeBody(event, maxBodyBytes);
        if (options.body === null) return failure(400, 'invalid_request');
      }
      const request = new Request('https://soundwave.invalid' + path, options);
      const result = await handleRequest(request, await getCredentials(), upstream);
      return {
        statusCode: result.status,
        headers: Object.fromEntries(result.headers),
        body: await result.text(),
        isBase64Encoded: false,
      };
    } catch {
      return failure(503, 'auth_unavailable');
    }
  };
}

exports.handler = createHandler(process.env);
exports.createHandler = createHandler;
