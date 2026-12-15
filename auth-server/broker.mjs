const tokenUrl = 'https://secure.soundcloud.com/oauth/token';
const redirectUri = 'http://127.0.0.1:8765/callback';
export const maxBodyBytes = 8192;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

function respond(body, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function failure(status, error) {
  return respond({error}, status);
}

async function readJson(request) {
  const contentType = request.headers.get('content-type')?.split(';')[0].trim();
  if (contentType !== 'application/json' || !request.body
      || Number(request.headers.get('content-length')) > maxBodyBytes) return null;

  const reader = request.body.getReader();
  const body = new Uint8Array(maxBodyBytes);
  let length = 0;
  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    if (length + value.length > maxBodyBytes) {
      void reader.cancel().catch(() => {});
      return null;
    }
    body.set(value, length);
    length += value.length;
  }
  try {
    const input = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(body.subarray(0, length)));
    return input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  } catch {
    return null;
  }
}
function validToken(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength && /^[!-~]+$/.test(value);
}

export async function handleRequest(request, env, requestUpstream = (...args) => fetch(...args)) {
  const {pathname, search} = new URL(request.url);
  if (search || !['/v1/config', '/v1/exchange', '/v1/refresh'].includes(pathname)) {
    return failure(404, 'not_found');
  }
  if (request.method !== (pathname === '/v1/config' ? 'GET' : 'POST')) {
    return failure(405, 'method_not_allowed');
  }
  const clientId = env.SOUNDCLOUD_CLIENT_ID;
  const clientSecret = env.SOUNDCLOUD_CLIENT_SECRET;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(clientId ?? '') || !clientSecret) {
    return failure(503, 'not_configured');
  }
  if (pathname === '/v1/config') {
    return respond({client_id: clientId, redirect_uri: redirectUri});
  }

  try {
    const input = await readJson(request);
    if (!input) return failure(400, 'invalid_request');
    let fields;
    if (pathname === '/v1/exchange') {
      if (!validToken(input.code, 2048) || typeof input.code_verifier !== 'string'
          || !verifierPattern.test(input.code_verifier) || Object.keys(input).length !== 2) {
        return failure(400, 'invalid_request');
      }
      fields = {
        grant_type: 'authorization_code', redirect_uri: redirectUri,
        code: input.code, code_verifier: input.code_verifier,
      };
    } else {
      if (!validToken(input.refresh_token, 4096) || Object.keys(input).length !== 1) {
        return failure(400, 'invalid_request');
      }
      fields = {grant_type: 'refresh_token', refresh_token: input.refresh_token};
    }

    const response = await requestUpstream(tokenUrl, {
      method: 'POST',
      headers: {Accept: 'application/json'},
      body: new URLSearchParams({...fields, client_id: clientId, client_secret: clientSecret}),
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      if ([400, 401, 403, 429].includes(response.status)) return failure(response.status, 'oauth_rejected');
      console.warn('SoundCloud OAuth upstream status', response.status);
      return failure(502, 'oauth_unavailable');
    }
    const {access_token, refresh_token, expires_in} = await response.json();
    if (!validToken(access_token, 4096) || !validToken(refresh_token, 4096)
        || !Number.isSafeInteger(expires_in) || expires_in <= 0) {
      console.warn('SoundCloud OAuth returned an invalid token response');
      return failure(502, 'oauth_unavailable');
    }
    return respond({access_token, refresh_token, expires_in});
  } catch (error) {
    console.warn('SoundCloud OAuth request failed', error?.name);
    return failure(502, 'oauth_unavailable');
  }
}
