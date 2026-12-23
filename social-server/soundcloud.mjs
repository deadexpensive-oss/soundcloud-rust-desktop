import {request} from 'node:https';
import {isIP} from 'node:net';
import {Readable} from 'node:stream';
import {checkServerIdentity} from 'node:tls';

const host = 'api.soundcloud.com';

// The relay can replace DNS only. HTTP Host, TLS SNI and certificate checks
// always refer to SoundCloud. The native HTTPS client never follows redirects.
export function profileTransport(ip, send = request) {
  const family = ip ? isIP(ip) : 0;
  if (ip && !family) throw new Error('Invalid SOUNDWAVE_CATALOG_IP');
  return (url, {method, headers, signal}) => new Promise((resolve, reject) => {
    if (url !== 'https://api.soundcloud.com/me' || method !== 'GET') {
      throw new Error('Invalid SoundCloud endpoint');
    }
    const req = send({
      protocol: 'https:', hostname: host, port: 443, servername: host, path: '/me',
      method, signal, agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
      headers: {Host: host, Accept: 'application/json', Authorization: headers.Authorization},
      ...(ip ? {
        family,
        lookup: (_name, options, done) => options.all
          ? done(null, [{address: ip, family}]) : done(null, ip, family),
      } : {}),
    }, response => {
      if (response.statusCode !== 200) {
        const reset = Number(response.headers['x-ratelimit-reset']);
        const wait = Number(response.headers['retry-after']);
        response.destroy();
        resolve({ok: false, status: response.statusCode,
          retryAfter: wait > 0 ? wait : reset - Math.floor(Date.now() / 1000)});
        return;
      }
      resolve({ok: true, status: 200, body: Readable.toWeb(response)});
    });
    req.once('error', reject);
    req.end();
  });
}
