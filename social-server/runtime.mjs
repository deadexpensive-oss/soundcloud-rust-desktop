import {mkdirSync, readFileSync} from 'node:fs';
import {isIP} from 'node:net';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createService} from './service.mjs';
import {profileTransport} from './soundcloud.mjs';
import {configuredMailer} from './mailer.mjs';
import {configuredShop} from './subscriptions.mjs';

export function testBind(env, lan = false) {
  if (!lan) return '127.0.0.1';
  const ip = env.SOUNDWAVE_BIND;
  const [a, b] = isIP(ip) === 4 ? ip.split('.').map(Number) : [];
  if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) {
    throw new Error('SOUNDWAVE_BIND must be an RFC1918 IPv4 address');
  }
  if (env.TRUST_PROXY !== undefined && env.TRUST_PROXY !== '0') {
    throw new Error('TRUST_PROXY is forbidden in LAN mode');
  }
  return ip;
}

export function configure(env, mode = 'server') {
  if (!['server', 'local', 'lan'].includes(mode)) throw new Error('Invalid server mode');
  const privateTest = mode !== 'server';
  const port = Number(env.PORT ?? 8790);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const bind = privateTest ? testBind(env, mode === 'lan') : env.SOUNDWAVE_BIND ?? '127.0.0.1';
  const key = env.SOUNDWAVE_TLS_KEY, cert = env.SOUNDWAVE_TLS_CERT;
  if ((privateTest || key !== undefined || cert !== undefined) && (!key || !cert)) {
    throw new Error('Set both SOUNDWAVE_TLS_KEY and SOUNDWAVE_TLS_CERT');
  }
  const tls = key && {key: readFileSync(key), cert: readFileSync(cert), minVersion: 'TLSv1.2'};
  const trustProxy = !privateTest && env.TRUST_PROXY === '1';
  if (!isIP(bind) || (bind !== '127.0.0.1' && (!tls || trustProxy))) {
    throw new Error('SOUNDWAVE_BIND needs a numeric IP, TLS and TRUST_PROXY disabled');
  }
  if (privateTest && !env.SOUNDWAVE_DB) throw new Error('Set SOUNDWAVE_DB');
  const path = resolve(env.SOUNDWAVE_DB ?? fileURLToPath(new URL('.data/users.sqlite', import.meta.url)));
  const upstream = profileTransport(env.SOUNDWAVE_CATALOG_IP);
  if (!['0', '1', undefined].includes(env.SOUNDWAVE_REQUIRE_LINK)) {
    throw new Error('SOUNDWAVE_REQUIRE_LINK must be 0 or 1');
  }
  const requireLink = env.SOUNDWAVE_REQUIRE_LINK === '1';
  const registrationHash = env.SOUNDWAVE_SIGNUP_SHA256_FILE === undefined
    ? undefined : readFileSync(env.SOUNDWAVE_SIGNUP_SHA256_FILE, 'utf8').trim();
  process.umask(0o077);
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const sendMail = configuredMailer(env);
  const shop = configuredShop(env);
  if (shop?.mode === 'live' && privateTest) throw new Error('Private servers cannot accept live payments');
  const service = createService({path, tls, trustProxy, upstream, registrationHash, requireLink, sendMail, shop});
  return {service, port, bind, tls};
}
