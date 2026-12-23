import {createHash, createHmac, randomBytes, randomInt, timingSafeEqual} from 'node:crypto';
import {domainToASCII} from 'node:url';
import {fail} from './common.mjs';

const lifetime = 600;
const retry = 60;
const attempts = 5;
const yandex = new Set(['yandex.ru', 'yandex.com', 'yandex.by', 'yandex.kz', 'ya.ru']);

// The mailer accepts exactly one mailbox, never display names, lists or headers.
export function mailbox(value) {
  if (typeof value !== 'string' || value.length > 320 || /[\p{C}\s]/u.test(value)) fail(400, 'invalid_email');
  const [local, rawDomain, more] = value.split('@');
  if (more !== undefined || !rawDomain || !local || local.length > 64 ||
      !/^[a-zA-Z0-9_+.'-]+$/.test(local) || /(^\.|\.\.|\.$)/.test(local) ||
      !/^[\p{L}\p{N}\p{M}.-]+$/u.test(rawDomain)) fail(400, 'invalid_email');
  const domain = domainToASCII(rawDomain).toLowerCase();
  const address = local.toLowerCase() + '@' + domain;
  if (address.length > 254 || !domain.includes('.') || /^\d+$/.test(domain.split('.').at(-1)) ||
      !domain.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
    fail(400, 'invalid_email');
  }
  return address;
}

// No mailbox is needed in the database or in a public profile. For gmail.com
// and googlemail.com, dotted names and +tags route to the same personal inbox.
export function emailKey(address) {
  const [name, host] = address.split('@');
  if (host === 'gmail.com' || host === 'googlemail.com') {
    const user = name.split('+', 1)[0].replaceAll('.', '');
    if (!user || !/^[a-z0-9]+$/.test(user)) fail(400, 'invalid_email');
    address = user + '@gmail.com';
  }
  return createHash('sha256').update('soundwave:mail:v1:' + address).digest('hex');
}

// A reservation is deliberately stricter than a login. Tags share a single
// signup slot and send budget, not permission to log in as the other address.
// Yandex treats dots and hyphens as equivalents, but does not ignore them.
export function inboxKey(address) {
  const [name, host] = address.split('@');
  const base = name.split('+', 1)[0];
  if (!base) fail(400, 'invalid_email');
  if (yandex.has(host)) return emailKey(base.replaceAll('-', '.') + '@yandex.ru');
  return emailKey(base + '@' + host);
}

export function createVerification(now, sendMail, limit) {
  const codes = new Map(), pending = new Set();
  const secret = randomBytes(32);
  const mac = (purpose, address, challenge, code) => createHmac('sha256', secret)
    .update(purpose + ':' + address + ':' + challenge + ':' + code).digest();

  function prepare(email, ip, purpose) {
    if (!sendMail) fail(503, 'mail_unavailable');
    const address = mailbox(email);
    const inbox = inboxKey(address);
    const key = purpose + ':' + inbox;
    if (purpose === 'register' && pending.has(key)) fail(503, 'busy');
    limit('send-ip:' + ip, 10, 3600_000);
    limit('send-delay:' + key, 1, retry * 1000);
    if (pending.has(key) || pending.size >= 4 || codes.size >= 1000) fail(503, 'busy');
    limit('send-address:' + inbox, 4, 3600_000);
    limit('send-total', 12, 60_000);
    const challenge = randomBytes(24).toString('base64url');
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const item = {challenge, value:mac(purpose, address, challenge, code),
      expires:now() + lifetime * 1000, remaining:attempts};
    return {key, item, message:{to:address, code, challenge, purpose},
      receipt:{challenge, expiresIn:lifetime, retryAfter:retry}};
  }

  async function send(email, ip) {
    const {key, item, message, receipt} = prepare(email, ip, 'register');
    pending.add(key);
    try {
      await sendMail(message);
      // Only a successful resend replaces the previous working code.
      item.expires = now() + lifetime * 1000;
      codes.set(key, item);
      return receipt;
    } catch {
      fail(503, 'mail_unavailable');
    } finally {
      pending.delete(key);
    }
  }

  // The HTTP response never waits for the mail provider. Unknown mailboxes and
  // delivery failures get an unusable challenge with the same expiry and attempts.
  function requestRecovery(email, ip, findOwner) {
    const {key, item, message, receipt} = prepare(email, ip, 'recovery');
    const owner = findOwner(emailKey(message.to));
    codes.set(key, item);
    pending.add(key);
    setImmediate(async () => {
      try {
        if (owner && codes.get(key) === item) {
          await sendMail(message);
          item.owner = owner;
        }
      } catch {
        // A delivery error must neither confirm registration nor unlock a reset.
      } finally { pending.delete(key); }
    });
    return receipt;
  }

  function validate(purpose, address, challenge, code) {
    const key = purpose + ':' + inboxKey(address);
    const item = codes.get(key);
    if (!item || item.challenge !== challenge || item.expires <= now()) fail(400, 'code_expired');
    if (typeof code !== 'string' || !/^\d{6}$/.test(code) ||
        !timingSafeEqual(mac(purpose, address, challenge, code), item.value) ||
        (purpose === 'recovery' && !item.owner)) {
      if (--item.remaining === 0) {
        codes.delete(key);
        fail(400, 'code_expired');
      }
      fail(400, 'invalid_code', {attemptsLeft:item.remaining});
    }
    // scrypt runs asynchronously. A concurrent signup, resend or timeout
    // during that work must not let an old challenge create another account.
    function consume() {
      if (codes.get(key) !== item || item.expires <= now()) fail(400, 'code_expired');
      codes.delete(key);
    }
    return {consume, owner:item.owner};
  }

  return {
    send, requestRecovery,
    verify: (address, challenge, code) => validate('register', address, challenge, code).consume,
    verifyRecovery: (address, challenge, code) => validate('recovery', address, challenge, code),
    expire() {
      for (const [key, item] of codes) if (item.expires <= now()) codes.delete(key);
    },
  };
}
