import {createServer} from 'node:http';
import {createServer as createHttpsServer} from 'node:https';
import {createHash, timingSafeEqual} from 'node:crypto';
import {isIP} from 'node:net';
import {createAccounts} from './accounts.mjs';
import {checkoutReturn, createSubscriptions} from './subscriptions.mjs';
import {createRooms} from './rooms.mjs';
import {createVerification} from './verification.mjs';
import {ApiError, exactFields, fail} from './common.mjs';

const postRoutes = new Set([
  '/v1/registration-code', '/v1/password-code', '/v1/reset-password',
  '/v1/register', '/v1/login', '/v1/link', '/v1/unlink', '/v1/logout', '/v1/delete',
  '/v1/rooms', '/v1/rooms/join', '/v1/rooms/leave', '/v1/rooms/sync',
  '/v1/vape/checkout',
  '/v1/admin/unlock', '/v1/admin/lock', '/v1/admin/users', '/v1/admin/edit', '/v1/admin/history',
  '/v1/direct/search', '/v1/direct/inbox', '/v1/direct/history', '/v1/direct/send',
  '/v1/direct/read', '/v1/direct/watch', '/v1/direct/block', '/v1/profile/name',
]);
const getRoutes = new Set(['/health', '/v1/me', '/v1/rooms/current']);

async function readText(stream, maxBytes) {
  let total = 0;
  const chunks = [];
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maxBytes) fail(413, 'invalid_request');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks));
  } catch {
    fail(400, 'invalid_request');
  }
}

async function readJson(stream, maxBytes, allowEmpty = false) {
  const text = await readText(stream, maxBytes);
  if (allowEmpty && !text) return {};
  try { return JSON.parse(text); } catch { fail(400, 'invalid_request'); }
}

async function body(req) {
  const size = Number(req.headers['content-length'] || 0);
  if (size > 8192) fail(413, 'invalid_request');
  if (!size && !req.headers['transfer-encoding']) return {};
  if (req.method === 'GET'
      || req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    fail(400, 'invalid_request');
  }
  return readJson(req.iterator({destroyOnReturn: false}), 8192, true);
}

async function soundCloudProfile(token, upstream) {
  if (typeof token !== 'string' || !/^[a-zA-Z0-9._~+\/=-]{1,4096}$/.test(token)) {
    fail(400, 'invalid_soundcloud_token');
  }
  let profile;
  try {
    const response = await upstream('https://api.soundcloud.com/me', {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: {Accept: 'application/json', Authorization: 'OAuth ' + token},
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) {
        const error = new ApiError(429, 'soundcloud_limited');
        const wait = response.retryAfter;
        error.retryAfter = Number.isSafeInteger(wait) && wait > 0 && wait <= 86400 ? wait : 60;
        throw error;
      }
      if ([400, 401, 403].includes(response.status)) fail(403, 'invalid_soundcloud_token');
      fail(502, 'soundcloud_unavailable');
    }
    profile = await readJson(response.body, 128 * 1024);
  } catch (error) {
    if (error instanceof ApiError && [403, 429].includes(error.status)) throw error;
    fail(502, 'soundcloud_unavailable');
  }

  const username = profile?.username;
  const id = profile?.id;
  const urn = profile?.urn ?? (Number.isSafeInteger(id) || typeof id === 'string'
    ? 'soundcloud:users:' + id : '');
  if (typeof urn !== 'string' || !/^soundcloud:users:[1-9]\d{0,19}$/.test(urn)
      || typeof username !== 'string' || !username.trim() || username.length > 256
      || /[\p{Cc}\p{Cs}]/u.test(username)) fail(502, 'soundcloud_unavailable');
  return {urn, username};
}

function pollOptions(query) {
  const after = query.get('after') ?? '0', wait = query.get('wait') ?? '0';
  if ([...query.keys()].some(k => k !== 'after' && k !== 'wait')
      || query.getAll('after').length > 1 || query.getAll('wait').length > 1
      || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))
      || !/^\d+$/.test(wait) || Number(wait) > 20) fail(400, 'invalid_request');
  return [Number(after), Number(wait)];
}

export function createService({path, tls, trustProxy = false, now = Date.now, upstream = fetch,
  registrationHash, requireLink = false, sendMail, shop}) {
  if (registrationHash !== undefined && (typeof registrationHash !== 'string'
      || !/^[a-f0-9]{64}$/.test(registrationHash))) throw new Error('Invalid signup digest');
  const organizer = registrationHash && Buffer.from(registrationHash, 'hex');
  const verification = createVerification(now, sendMail, limit);
  const accounts = createAccounts(path, now, verification, db => createSubscriptions(db, now, shop));
  const {subscriptions,direct} = accounts;
  function currentPlan(user) {
    if (user.vape?.lifetime) return user.vape;
    const plan = subscriptions.plan(user.id);
    return user.vape?.until > plan.until ? user.vape : plan;
  }
  function roomMember(user) {
    return {...user,vapeUntil:currentPlan(user).until,nameStyle:direct.style(user.id)};
  }
  const rooms = createRooms(now);
  const buckets = new Map(), pendingLinks = new Set();

  function limit(key, max, windowMs = 60_000) {
    let bucket = buckets.get(key);
    const time = now();
    if (!bucket || bucket.reset <= time) {
      if (buckets.size >= 30000) fail(503, 'busy');
      bucket = {reset: time + windowMs, count: 0};
      buckets.set(key, bucket);
    }
    if (++bucket.count > max) {
      const error = new ApiError(429, 'too_many_requests');
      error.retryAfter = Math.ceil((bucket.reset - time) / 1000);
      throw error;
    }
    return bucket;
  }

  async function handle(req, res) {
    // The Rust transport makes native requests. Never accept browser credentials.
    const headers = req.headers;
    if (['origin', 'referer', 'cookie', 'sec-fetch-site']
      .some(key => Object.hasOwn(headers, key))) fail(403, 'forbidden');
    const ip = trustProxy ? headers['x-real-ip'] : req.socket.remoteAddress;
    if (!isIP(ip)) fail(403, 'forbidden');
    limit('ip:' + ip, 6000);
    const scToken = headers['x-soundcloud-token'];
    const [path, ...parts] = req.url.split('?');
    const adminRoute = path.startsWith('/v1/admin/');
    const proof = headers['x-soundwave-admin'];
    if (proof !== undefined && (!adminRoute || req.headersDistinct['x-soundwave-admin']?.length !== 1)) {
      fail(400,'invalid_request');
    }
    if (shop && req.method === 'POST' && path === '/billing/robokassa/result') {
      limit('payment:' + ip, 240);
      if (parts.length || headers.authorization || scToken !== undefined || Number(headers['content-length']) > 8192
          || headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
        fail(400, 'invalid_payment');
      }
      const form = await readText(req.iterator({destroyOnReturn:false}), 8192);
      const {owner, invoice, until} = subscriptions.confirm(new URLSearchParams(form));
      if (until && owner) {
        rooms.updateBadge(owner, Math.max(accounts.manualUntil(owner),subscriptions.plan(owner).until));
        direct.profileChanged(owner);
      }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('OK' + invoice);
      return;
    }
    if ((req.method === 'GET' ? !getRoutes.has(path) : req.method !== 'POST' || !postRoutes.has(path))
        || (parts.length && path !== '/v1/rooms/current')) fail(404, 'not_found');
    if (parts.length > 1 || (path !== '/v1/link' && scToken !== undefined)
        || req.headersDistinct.authorization?.length > 1) fail(400, 'invalid_request');
    // Bound parsing work on unauthenticated endpoints separately from room
    // traffic. Only the socket / explicitly trusted proxy supplies the IP.
    if (path === '/v1/registration-code' || path === '/v1/password-code') limit('mail-requests:' + ip, 12);
    if (path === '/v1/reset-password') limit('reset-requests:' + ip, 15);
    if (path === '/v1/register') limit('register-requests:' + ip, 15);
    if (path === '/v1/login') limit('login-ip:' + ip, 60);
    if (path.startsWith('/v1/direct/') || path === '/v1/profile/name') {
      limit('messaging-ip:'+ip,2400);
      if (path === '/v1/direct/send') limit('msg-send-ip:'+ip,900);
    }
    const input = await body(req);
    if (path === '/health') return {ok: true};
    if (path === '/v1/password-code') return accounts.requestRecovery(input, ip);
    if (path === '/v1/reset-password') {
      const id = await accounts.resetPassword(input);
      rooms.leave(id);
      return {ok:true};
    }
    if (path === '/v1/registration-code' || path === '/v1/register' || path === '/v1/login') {
      const sendCode = path === '/v1/registration-code';
      const register = path === '/v1/register';
      if (register || sendCode) {
        if (register) limit('register:' + ip, 10, 3600_000);
        if (organizer) {
          if (!Object.hasOwn(input ?? {}, 'invite')) fail(403, 'invite_required');
          const {invite, ...data} = input;
          if (typeof invite !== 'string') fail(403, 'invalid_invite');
          const isOrganizer = /^[\w-]{24}$/.test(invite)
            && timingSafeEqual(createHash('sha256').update(invite).digest(), organizer);
          const checkInvite = () => {
            if (!isOrganizer && !rooms.invited(invite)) fail(403, 'invalid_invite');
          };
          checkInvite();
          if (!sendCode) return accounts.signIn(data, true, limit, checkInvite);
          exactFields(data, 'email');
          return verification.send(data.email, ip);
        }
        if (sendCode) {
          exactFields(input, 'email');
          return verification.send(input.email, ip);
        }
      }
      return accounts.signIn(input, register, limit);
    }

    const bearer = headers.authorization;
    const {user, key} = accounts.authorize(bearer);
    const {id} = user;
    limit('user:' + id, 300);
    if (adminRoute) {
      const result = await accounts.admin.handle(path.slice('/v1/admin/'.length),input,{user,key,bearer,proof,limit,rooms});
      if (path === '/v1/admin/edit') direct.profileChanged(result.account.id);
      return result;
    }
    if (path === '/v1/profile/name') {
      limit('name-style:'+id,15);
      const plan = currentPlan(user);
      const result = direct.saveStyle(id,input,plan.lifetime || plan.until>now());
      rooms.updateName(id,result.style);
      return result;
    }
    if (path === '/v1/direct/watch') {
      await direct.wait(id,input,res);
      if (res.destroyed) return;
      // The session could be terminated or the account removed during a wait.
      accounts.authorize(bearer);
      return direct.state(id);
    }
    if (path.startsWith('/v1/direct/')) {
      return direct.handle(path.slice('/v1/direct/'.length),id,input,limit);
    }
    if (requireLink && !user.soundcloud && (path === '/v1/rooms' || path.startsWith('/v1/rooms/'))) {
      fail(403, 'soundcloud_required');
    }
    if (!['/v1/delete', '/v1/rooms/join', '/v1/rooms/sync', '/v1/vape/checkout'].includes(path)) exactFields(input);

    switch (path) {
      case '/v1/me':
        return {user};
      case '/v1/vape/checkout':
        limit('checkout:' + id, 5);
        if (!user.soundcloud) fail(403, 'soundcloud_required');
        if (user.vape?.lifetime) fail(409, 'already_lifetime');
        if (currentPlan(user).managed) fail(409, 'offer_changed');
        return subscriptions.checkout(id, input);
      case '/v1/link': {
        limit('link:' + id, 5);
        if (pendingLinks.has(id) || pendingLinks.size >= 16) fail(503, 'busy');
        pendingLinks.add(id);
        try {
          const profile = await soundCloudProfile(scToken, upstream);
          const current = accounts.authorize(bearer).user.soundcloud;
          if (requireLink && current && profile.urn !== current.urn) fail(409, 'soundcloud_mismatch');
          if (res.destroyed) return;
          return accounts.link(id, profile);
        } finally {
          pendingLinks.delete(id);
        }
      }
      case '/v1/unlink':
        if (pendingLinks.has(id)) fail(503, 'busy');
        accounts.admin.lock(key);
        if (requireLink) rooms.leave(id);
        return accounts.link(id, null);
      case '/v1/logout':
        accounts.revoke(key);
        direct.wake(id);
        rooms.leave(id);
        return {ok: true};
      case '/v1/delete':
        exactFields(input, 'password');
        limit('delete:' + id, 5, 15 * 60_000);
        await accounts.deleteUser(bearer, input.password);
        rooms.leave(id);
        return {ok: true};
      case '/v1/rooms':
        limit('create:' + id, 10);
        return rooms.create(roomMember(user));
      case '/v1/rooms/join':
        exactFields(input, 'code');
        limit('join:' + id, 20);
        limit('join-ip:' + ip, 300);
        if (typeof input.code !== 'string' || !/^[A-Z0-9]{8}$/.test(input.code)) {
          fail(400, 'invalid_request');
        }
        return rooms.join(roomMember(user), input.code);
      case '/v1/rooms/sync':
        limit('sync:' + id, 60);
        return rooms.sync(id, input);
      case '/v1/rooms/leave':
        return rooms.leave(id);
      case '/v1/rooms/current': {
        const [after, wait] = pollOptions(new URLSearchParams(parts[0]));
        await rooms.waitForChange(id, after, wait, res);
        if (res.destroyed) return;
        // A session can expire or be revoked while waiting for the host.
        if (!accounts.authorize(bearer).user.soundcloud && requireLink) fail(403, 'soundcloud_required');
        return rooms.view(id);
      }
    }
  }

  const server = (tls ? createHttpsServer : createServer)({
    ...tls,
    requestTimeout: 10_000, headersTimeout: 8_000, connectionsCheckingInterval: 2000,
    keepAliveTimeout: 5000, maxHeaderSize: 12_288,
  }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      // These two public, static pages have no access to the account, order or
      // query parameters. Only the authenticated server callback grants a plan.
      if (shop && req.method === 'GET' && /^\/billing\/robokassa\/(success|fail)(?:\?|$)/.test(req.url)) {
        checkoutReturn(res, req.url.startsWith('/billing/robokassa/success'), shop.mode === 'test');
        return;
      }
      const result = await handle(req, res);
      if (res.writableEnded || res.destroyed) return;
      // Only return private expiry and offer details on the authenticated
      // account responses. No extra DB reads for room heartbeats or long polls.
      if (result?.user && !result.user.vape?.lifetime) {
        const plan = currentPlan(result.user);
        if (plan.mode !== 'off' || plan.until) result.user.vape = plan;
      }
      if (result?.user?.vape?.until > now()) {
        const style = direct.style(result.user.id);
        if (style) result.user.nameStyle = style;
      }
      if (!res.destroyed) res.end(JSON.stringify(result));
    } catch (error) {
      if (res.destroyed) return;
      if (!req.complete) res.setHeader('Connection', 'close');
      if (error instanceof ApiError) {
        res.statusCode = error.status;
        if (error.status === 429) {
          error.body.retryAfter = error.retryAfter ?? 1;
          res.setHeader('Retry-After', String(error.body.retryAfter));
        }
        res.end(JSON.stringify(error.body));
      } else {
        res.statusCode = 500;
        res.end('{"error":"internal_error"}');
      }
    }
  });
  server.maxConnections = 512;
  const cleanup = setInterval(() => {
    rooms.expire();
    accounts.expire();
    verification.expire();
    const time = now();
    for (const [k, bucket] of buckets) if (bucket.reset <= time) buckets.delete(k);
  }, 10_000).unref();
  server.once('close', () => {
    clearInterval(cleanup);
    accounts.close();
  });
  return server;
}
