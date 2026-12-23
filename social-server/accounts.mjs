import {createHash, randomBytes, randomUUID, scrypt, timingSafeEqual} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import {ApiError, exactFields, fail} from './common.mjs';
import {emailKey, inboxKey, mailbox} from './verification.mjs';
import {createAdmin} from './admin.mjs';
import {createDirect} from './direct.mjs';

const derive = promisify(scrypt);
const newNickname = /^[A-Za-z]{4,32}$/;
const legacyNickname = /^[a-zA-Zа-яА-ЯёЁ0-9_.-]{3,32}$/;
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
const digest = value => createHash('sha256').update(value).digest('hex');

function passwordBytes(password) {
  if (typeof password !== 'string' || /[\p{Cs}]/u.test(password)
      || [...password].length < 8 || [...password].length > 128) fail(400, 'invalid_password');
  return Buffer.from(password);
}

export function createAccounts(path, now, verification, createBilling) {
  function publicUser({id, username, sc_urn, sc_name, vape_lifetime, vape_until, is_admin}) {
    const user = {id, username, soundcloud: sc_urn ? {urn: sc_urn, username: sc_name} : null};
    if (is_admin === 1 && sc_urn) user.admin = true;
    if (vape_lifetime === 1) {
      // Older previews only understand timed plans. This compatibility value
      // is never stored, used for billing or consulted to expire the grant.
      user.vape = {lifetime:true, mode:'off', serverTime:now(), until:Date.UTC(9999,11,31),
        priceRub:199, days:30};
    } else if (vape_until && vape_until > now()) {
      user.vape = {managed:true, mode:'off', serverTime:now(), until:vape_until, priceRub:199, days:30};
    }
    return user;
  }

  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON;');
  db.exec([
    'CREATE TABLE IF NOT EXISTS users (',
    ' id TEXT PRIMARY KEY, username TEXT NOT NULL, login TEXT NOT NULL UNIQUE,',
    ' salt BLOB NOT NULL, hash_v1 BLOB NOT NULL, sc_urn TEXT UNIQUE, sc_name TEXT);',
    'CREATE TABLE IF NOT EXISTS sessions (',
    ' digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,',
    ' expires_at INTEGER NOT NULL);',
    'CREATE INDEX IF NOT EXISTS sessions_account ON sessions(user_id);',
    'CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);',
  ].join(' '));

  // An existing account with no email keeps its old login, session and link.
  // A new registration always inserts a verified, unique mailbox key.
  const columns = db.prepare('PRAGMA table_info(users)').all().map(column => column.name);
  if (!columns.includes('email_key')) {
    db.exec('ALTER TABLE users ADD COLUMN email_key TEXT');
  }
  // Keep old login keys independent of the additional signup reservation.
  // Previous hashes cannot be reversed. Reconcile them after a valid login.
  if (!columns.includes('inbox_key')) {
    db.exec('ALTER TABLE users ADD COLUMN inbox_key TEXT');
  }
  // Operator-only grant on the existing account. Reusing its name cannot inherit it.
  if (!columns.includes('vape_lifetime')) {
    db.exec('ALTER TABLE users ADD COLUMN vape_lifetime INTEGER NOT NULL DEFAULT 0 CHECK(vape_lifetime IN (0,1))');
  }
  for (const column of ['is_admin','blocked','admin_version','vape_until']) {
    if (!columns.includes(column)) {
      const rule = ['is_admin','blocked'].includes(column) ? ' IN (0,1)' : '>=0';
      db.exec('ALTER TABLE users ADD COLUMN ' + column + ' INTEGER NOT NULL DEFAULT 0 CHECK(' + column + rule + ')');
    }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users(email_key) WHERE email_key IS NOT NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_inbox_key ON users(inbox_key) WHERE inbox_key IS NOT NULL');
  const byLogin = db.prepare('SELECT * FROM users WHERE login=?');
  const byEmail = db.prepare('SELECT * FROM users WHERE email_key=?');
  const recoveryOwner = db.prepare('SELECT id,salt FROM users WHERE email_key=?');
  const replacePassword = db.prepare('UPDATE users SET salt=?, hash_v1=? WHERE id=? AND email_key=? AND salt=?');
  const revokeAll = db.prepare('DELETE FROM sessions WHERE user_id=?');
  const reserved = db.prepare('SELECT 1 FROM users WHERE inbox_key=? OR email_key=? OR email_key=? LIMIT 1');
  const reserveExisting = db.prepare('UPDATE OR IGNORE users SET inbox_key=? WHERE id=? AND inbox_key IS NULL');
  const byId = db.prepare('SELECT * FROM users WHERE id=?');
  const manual = db.prepare('SELECT vape_until FROM users WHERE id=? AND vape_until>?');
  const bySession = db.prepare('SELECT id,username,sc_urn,sc_name,vape_lifetime,vape_until,is_admin FROM users JOIN sessions '
    + 'ON user_id=id WHERE digest=? AND expires_at>? AND blocked=0');
  const insertUser = db.prepare('INSERT INTO users (id, username, login, salt, hash_v1, email_key, inbox_key) VALUES (?,?,?,?,?,?,?)');
  const addSession = db.prepare('INSERT INTO sessions VALUES (?,?,?)');
  const limitSessions = db.prepare('DELETE FROM sessions WHERE user_id=? AND rowid NOT IN '
    + '(SELECT rowid FROM sessions WHERE user_id=? ORDER BY rowid DESC LIMIT 10)');
  const revoke = db.prepare('DELETE FROM sessions WHERE digest=?');
  const clean = db.prepare('DELETE FROM sessions WHERE expires_at<=?');
  const remove = db.prepare('DELETE FROM users WHERE id=?');
  const scOwner = db.prepare('SELECT id FROM users WHERE sc_urn=?');
  const updateLink = db.prepare('UPDATE users SET sc_urn=?, sc_name=? WHERE id=?');
  const dummySalt = randomBytes(16);
  const dummyHash = randomBytes(32);
  const creatingInboxes = new Set(), creatingNames = new Set(), resetting = new Set();
  const waiting = new Set();
  let hashJobs = 0;

  // Only requests that already proved their mailbox may wait. Transfer a
  // slot directly to the oldest waiter, so a new login cannot steal that slot.
  function waitForSlot() {
    return new Promise((resolve, reject) => {
      const resume = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        waiting.delete(resume);
        reject(new ApiError(503, 'busy'));
      }, 5000);
      waiting.add(resume);
    });
  }

  async function hash(password, salt, {loginLimit, confirmed = false} = {}) {
    const data = passwordBytes(password);
    try {
      if (hashJobs < 2) hashJobs++;
      else if (confirmed && waiting.size < 4) await waitForSlot();
      else fail(503, 'busy');
      try {
        // Only actual jobs consume the shared login budget.
        loginLimit?.('login-total', 8, 10_000);
        // hash_v1 fixes all scrypt parameters. Each worker needs about 32 MiB.
        return await derive(data, salt, 32, {N: 32768, r: 8, p: 3, maxmem: 40 * 1024 * 1024});
      } finally {
        const next = waiting.values().next().value;
        if (next) {
          waiting.delete(next);
          next();
        } else hashJobs--;
      }
    } finally {
      data.fill(0);
    }
  }

  function authorize(header) {
    const token = /^Bearer ([\w-]{43})$/.exec(header ?? '')?.[1];
    if (!token) fail(401, 'unauthorized');
    const key = digest(token);
    const row = bySession.get(key, now());
    if (!row) fail(401, 'unauthorized');
    return {user: publicUser(row), key};
  }

  async function verifyOwner(header, password) {
    const {user} = authorize(header);
    if (!user.admin) fail(403,'forbidden');
    const row = byId.get(user.id);
    const candidate = await hash(password,row.salt);
    try {
      if (!timingSafeEqual(candidate,row.hash_v1)) fail(403,'admin_password');
      // Re-read the session after scrypt so logout, password reset or
      // role removal cancels an in-flight unlock.
      const current = authorize(header).user;
      if (!current.admin || current.id !== user.id) fail(403,'forbidden');
    } finally { candidate.fill(0); }
  }

  async function signIn(input, register, limit, checkInvite) {
    const legacy = !register && Object.hasOwn(input ?? {}, 'username');
    if (register) {
      if (Object.hasOwn(input ?? {}, 'username') && !Object.hasOwn(input, 'email')) {
        fail(400, 'email_required');
      }
      exactFields(input, 'username', 'password', 'email', 'challenge', 'code');
    } else exactFields(input, legacy ? 'username' : 'email', 'password');
    const {username, password} = input;
    if ((register || legacy) && (typeof username !== 'string' ||
        !(register ? newNickname : legacyNickname).test(username))) {
      fail(400, 'invalid_username');
    }
    const login = username?.toLowerCase();
    const address = legacy ? null : mailbox(input.email);
    const email = legacy ? null : emailKey(address);
    const inbox = legacy ? null : inboxKey(address);
    let existing, consume;
    function checkAvailable() {
      if (reserved.get(inbox, inbox, email)) {
        consume();
        fail(409, 'email_taken');
      }
      if (byLogin.get(login)) fail(409, 'username_taken');
    }
    if (register) {
      consume = verification.verify(address, input.challenge, input.code);
      checkAvailable();
      // Collapse simultaneous submissions before starting another scrypt job.
      if (creatingInboxes.has(inbox)) fail(503, 'busy');
      if (creatingNames.has(login)) fail(409, 'username_taken');
      creatingInboxes.add(inbox);
      creatingNames.add(login);
    } else {
      limit(legacy ? 'login:nick:' + login : 'login:mail:' + inbox, 12, 15 * 60_000);
      existing = legacy ? byLogin.get(login) : byEmail.get(email);
      if (legacy && existing?.email_key != null) existing = undefined;
    }
    let salt, hashValue;
    try {
      salt = register ? randomBytes(16) : existing?.salt ?? dummySalt;
      hashValue = await hash(password, salt, register ? {confirmed:true} : {loginLimit:limit});
    } finally {
      if (register) {
        creatingInboxes.delete(inbox);
        creatingNames.delete(login);
      }
    }
    // The host may have closed the room while the password was being derived.
    if (register) checkInvite?.();
    if (!register && (!timingSafeEqual(hashValue, existing?.hash_v1 ?? dummyHash) || !existing)) {
      fail(401, 'invalid_credentials');
    }
    const id = register ? randomUUID() : existing.id;
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now() + sessionLifetime;
    db.exec('BEGIN IMMEDIATE');
    try {
      // Another request may have registered or deleted this account during scrypt.
      if (register) {
        checkAvailable();
        consume();
        insertUser.run(id, username, login, salt, hashValue, email, inbox);
      } else if (!legacy && existing.inbox_key == null) {
        reserveExisting.run(inbox, id);
      }
      const row = byId.get(id);
      // Do not mint a new session if a password reset committed during scrypt.
      if (!row || (!register && !timingSafeEqual(row.salt, existing.salt))) fail(401, 'invalid_credentials');
      if (row.blocked) fail(403, 'account_blocked');
      if (!register && row.admin_version !== existing.admin_version) fail(409, 'account_changed');
      addSession.run(digest(token), id, expiresAt);
      limitSessions.run(id, id);
      db.exec('COMMIT');
      return {token, expiresAt, user: publicUser(row)};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function requestRecovery(input, ip) {
    exactFields(input, 'email');
    return verification.requestRecovery(input.email, ip, key => recoveryOwner.get(key));
  }

  async function resetPassword(input) {
    exactFields(input, 'email', 'challenge', 'code', 'password');
    const address = mailbox(input.email);
    const {owner, consume} = verification.verifyRecovery(address, input.challenge, input.code);
    if (resetting.has(owner.id)) fail(503, 'busy');
    resetting.add(owner.id);
    try {
      const salt = randomBytes(16);
      const value = await hash(input.password, salt, {confirmed:true});
      db.exec('BEGIN IMMEDIATE');
      try {
        consume();
        // A re-created account or a later password revision is a different target.
        if (replacePassword.run(salt, value, owner.id, emailKey(address), owner.salt).changes !== 1) {
          fail(400, 'code_expired');
        }
        revokeAll.run(owner.id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      direct.wake(owner.id);
      return owner.id;
    } finally {
      resetting.delete(owner.id);
    }
  }

  async function deleteUser(header, password) {
    const {user} = authorize(header);
    const row = byId.get(user.id);
    const candidate = await hash(password, row.salt);
    if (!timingSafeEqual(candidate, row.hash_v1)) fail(401, 'invalid_credentials');
    authorize(header);
    // Wake current correspondents before the cascade removes both inboxes.
    direct.profileChanged(user.id);
    remove.run(user.id);
  }

  function link(id, profile) {
    if (profile) {
      const owner = scOwner.get(profile.urn);
      if (owner && owner.id !== id) fail(409, 'soundcloud_in_use');
    }
    updateLink.run(profile?.urn ?? null, profile?.username ?? null, id);
    return {user: publicUser(byId.get(id))};
  }

  const subscriptions = createBilling?.(db);
  const admin = createAdmin(db,now,verifyOwner,subscriptions);
  const direct = createDirect(db,path,now,subscriptions);
  return {
    authorize, signIn, requestRecovery, resetPassword, deleteUser, link,
    subscriptions, admin, direct,
    manualUntil: id => manual.get(id,now())?.vape_until ?? 0,
    revoke: key => { admin.lock(key); return revoke.run(key); },
    expire: () => { admin.expire(); direct.expire(); return clean.run(now()); },
    close: () => { direct.close(); db.close(); },
  };
}
