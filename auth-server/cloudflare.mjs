import {handleRequest} from './broker.mjs';

export default {
  async fetch(request, env) {
    const {pathname} = new URL(request.url);
    if (request.method === 'POST' && ['/v1/exchange', '/v1/refresh'].includes(pathname)) {
      try {
        const address = request.headers.get('CF-Connecting-IP') || 'unknown';
        const perAddress = await env.AUTH_PER_ADDRESS.limit({key: address});
        if (!perAddress.success) return authError(429, 'rate_limited');
        const perLocation = await env.AUTH_PER_LOCATION.limit({key: 'oauth'});
        if (!perLocation.success) return authError(429, 'rate_limited');
      } catch {
        return authError(503, 'auth_unavailable');
      }
    }
    return handleRequest(request, env);
  },
};

function authError(status, error) {
  return Response.json({error}, {status, headers: {'Cache-Control': 'no-store'}});
}
