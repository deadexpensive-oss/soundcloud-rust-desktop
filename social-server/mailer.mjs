import {readFileSync} from 'node:fs';

// Keep the secret in a systemd credential. The web app stores only its verifier.
// No redirect may receive the POST body, even if it stays on a Google origin.
export function googleMailer(deployment, key, transport = fetch, now = Date.now) {
  if (!/^[\w-]{30,180}$/.test(deployment) || !/^[\w-]{43}$/.test(key)) throw Error('Invalid mail settings');
  const endpoint = 'https://script.google.com/macros/s/' + deployment + '/exec';
  let limitedUntil = 0;
  return async function deliver(message) {
    if (now() < limitedUntil) throw Error('Mail service unavailable');
    const signal = AbortSignal.timeout(18_000);
    let response = await transport(endpoint, {
      method:'POST', redirect:'manual', signal,
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({...message, key, time:now()}),
    });
    if (response.status === 302 || response.status === 303) {
      await response.body?.cancel();
      const location = new URL(response.headers.get('location'));
      if (location.origin !== 'https://script.googleusercontent.com' || location.pathname !== '/macros/echo'
          || location.username || location.password) throw Error('Unexpected mail redirect');
      response = await transport(location, {method:'GET', redirect:'error', signal});
    }
    if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
      await response.body?.cancel();
      throw Error('Mail service unavailable');
    }
    const result = await response.json();
    // Avoid repeatedly contacting Apps Script after the sender reports a
    // depleted quota. The probe still cannot send email.
    if (result?.status === 'limited') limitedUntil = now() + 5 * 60_000;
    const ready = message.purpose === 'recovery' ? 'ready-recovery' : 'ready';
    if (result?.status !== (message.probe ? ready : 'sent')) throw Error('Mail delivery failed');
  };
}

export function configuredMailer(env) {
  const path = env.SOUNDWAVE_MAIL_KEY_FILE, deployment = env.SOUNDWAVE_MAIL_DEPLOYMENT;
  if (path === undefined && deployment === undefined) return undefined;
  if (!path || !deployment) throw Error('Incomplete mail configuration');
  return googleMailer(deployment, readFileSync(path, 'utf8').trim());
}
