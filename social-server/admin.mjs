import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {exactFields, fail} from './common.mjs';

const day = 86_400_000, unlockMs = 10 * 60_000, pageSize = 24;
const tokenDigest = token => createHash('sha256').update(token).digest();
const actions = new Set(['extend', 'set', 'lifetime', 'revoke', 'block', 'unblock', 'signout']);
const filters = new Set(['all', 'vape', 'blocked']);

// The role is assigned out of band to one account ID. The client cannot
// promote users, change login credentials, or write payment records.
export function createAdmin(db, now, verifyOwner, subscriptions) {
  db.exec([
    'CREATE UNIQUE INDEX IF NOT EXISTS sole_admin ON users(is_admin) WHERE is_admin=1;',
    'CREATE TABLE IF NOT EXISTS admin_history (',
    ' seq INTEGER PRIMARY KEY AUTOINCREMENT, stamp INTEGER NOT NULL,',
    ' actor TEXT REFERENCES users(id) ON DELETE SET NULL, target TEXT REFERENCES users(id) ON DELETE SET NULL,',
    ' action TEXT NOT NULL, days INTEGER NOT NULL, previous_until INTEGER NOT NULL, next_until INTEGER NOT NULL);',
    'CREATE INDEX IF NOT EXISTS admin_history_target ON admin_history(target);',
  ].join(' '));
  const record = db.prepare('INSERT INTO admin_history(stamp,actor,target,action,days,previous_until,next_until) VALUES(?,?,?,?,?,?,?)');
  const prune = db.prepare('DELETE FROM admin_history WHERE seq<=?');
  const history = db.prepare('SELECT h.seq,h.stamp,h.action,h.days,h.previous_until AS previousUntil,'
    + 'h.next_until AS nextUntil,t.username AS target,a.username AS actor FROM admin_history h '
    + 'LEFT JOIN users t ON t.id=h.target LEFT JOIN users a ON a.id=h.actor '
    + 'WHERE h.seq<? ORDER BY h.seq DESC LIMIT ?');
  const change = db.prepare('UPDATE users SET vape_lifetime=?,vape_until=?,blocked=?,admin_version=admin_version+1 '
    + 'WHERE id=? AND is_admin=0 AND admin_version=?');
  const clearSessions = db.prepare('DELETE FROM sessions WHERE user_id=?');
  const fields = 'u.id,u.username,u.sc_name,u.vape_lifetime,u.vape_until,u.is_admin,u.blocked,u.admin_version,'
    + '(SELECT COUNT(*) FROM sessions s WHERE s.user_id=u.id AND s.expires_at>$time) AS sessions';
  const target = db.prepare('SELECT ' + fields + ' FROM users u WHERE u.id=$id');
  const hasOrders = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='vape_orders'").get();
  const paidClause = hasOrders ? " OR EXISTS(SELECT 1 FROM vape_orders o WHERE o.owner=u.id AND o.mode='live' AND o.valid_until>$time)" : '';
  const where = " FROM users u WHERE ($term='' OR instr(u.login,$term)>0) AND "
    + "($group='all' OR ($group='blocked' AND u.blocked=1) OR ($group='vape' AND "
    + '(u.vape_lifetime=1 OR u.vape_until>$time' + paidClause + ')))';
  const count = db.prepare('SELECT COUNT(*) AS total' + where);
  const list = db.prepare('SELECT ' + fields + where + ' ORDER BY u.login LIMIT $size OFFSET $offset');
  const leases = new Map();
  function expire() {
    const time = now();
    for (const [key, lease] of leases) if (lease.expires <= time) leases.delete(key);
  }
  function summary(row, time) {
    const plan = hasOrders && subscriptions?.plan(row.id);
    return {
      id:row.id, username:row.username, soundcloud:row.sc_name || null,
      owner:row.is_admin === 1, blocked:row.blocked === 1, sessions:row.sessions,
      lifetime:row.vape_lifetime === 1, until:row.vape_until > time ? row.vape_until : 0,
      paidUntil:plan && plan.mode !== 'test' ? plan.until : 0, version:row.admin_version,
    };
  }
  function users(input) {
    exactFields(input, 'query', 'filter', 'page');
    const {query, filter, page} = input;
    if (typeof query !== 'string' || query.length > 32 || /[\p{Cc}\p{Cs}]/u.test(query)
        || !filters.has(filter) || !Number.isSafeInteger(page) || page < 0 || page > 1_000_000) {
      fail(400, 'invalid_request');
    }
    const args = {term:query.trim().toLowerCase(), group:filter, time:now()};
    const {total} = count.get(args);
    const selected = Math.min(page, Math.max(0, Math.ceil(total / pageSize) - 1));
    const rows = list.all({...args, size:pageSize, offset:selected * pageSize});
    return {users:rows.map(row => summary(row, args.time)), total, page:selected, pageSize, serverTime:args.time};
  }
  function edit(actor, input, rooms) {
    exactFields(input, 'id', 'version', 'action', 'days');
    const {id, action, days, version} = input;
    const dated = action === 'extend' || action === 'set';
    if (typeof id !== 'string' || id.length < 1 || id.length > 128 || !actions.has(action)
        || !Number.isSafeInteger(version) || version < 0 || !Number.isSafeInteger(days)
        || (dated ? days < 1 || days > 3650 : days !== 0)) fail(400, 'invalid_request');
    const time = now();
    let updated;
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = target.get({time,id});
      if (!current) fail(404, 'account_missing');
      if (actor === id || current.is_admin) fail(403, 'protected_account');
      if (current.admin_version !== version) fail(409, 'admin_conflict');
      const row = summary(current, time);
      let {until, lifetime, blocked} = row;
      switch (action) {
        case 'extend':
          if (lifetime) fail(409, 'already_lifetime');
          until = Math.max(time, until, row.paidUntil) + days * day;
          break;
        case 'set':
          lifetime = false;
          until = time + days * day;
          if (until <= row.paidUntil) fail(409,'paid_period');
          break;
        case 'lifetime':
          if (lifetime) fail(409, 'already_lifetime');
          lifetime = true;
          until = 0;
          break;
        case 'revoke':
          if (!lifetime && !until) fail(409, 'admin_conflict');
          lifetime = false;
          until = 0;
          break;
        case 'block':
        case 'unblock':
          if (blocked === (action === 'block')) fail(409, 'admin_conflict');
          blocked = action === 'block';
          break;
        case 'signout':
          if (!row.sessions) fail(409, 'admin_conflict');
          break;
      }
      if (change.run(+lifetime,until,+blocked,id,version).changes !== 1) fail(409,'admin_conflict');
      if (action === 'block' || action === 'signout') clearSessions.run(id);
      const entry = record.run(time,actor,id,action,days,row.lifetime ? -1 : row.until,lifetime ? -1 : until);
      prune.run(entry.lastInsertRowid - 1000);
      updated = summary(target.get({time,id}), time);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (action === 'block' || action === 'signout') rooms.leave(id);
    else rooms.updateBadge(id,Math.max(updated.until,updated.paidUntil),updated.lifetime);
    return {account:updated,serverTime:time};
  }

  async function handle(route, input, context) {
    const {user,key,bearer,proof,limit,rooms} = context;
    if (!user.admin || !user.soundcloud) fail(403, 'forbidden');
    if (route === 'unlock') {
      exactFields(input, 'password');
      if (proof !== undefined) fail(400,'invalid_request');
      // Reserve a slot before the asynchronous password check. A successful
      // unlock has its own short burst limit but uses no failed-attempt slots.
      limit('admin-unlock:' + user.id, 10);
      const attempts = limit('admin-password:' + user.id, 5, 10 * 60_000);
      await verifyOwner(bearer, input.password);
      attempts.count--;
      const adminToken = randomBytes(32).toString('base64url');
      const serverTime = now(), expiresAt = serverTime + unlockMs;
      leases.set(key,{digest:tokenDigest(adminToken),expires:expiresAt});
      return {adminToken,serverTime,expiresAt};
    }
    const lease = leases.get(key);
    if (!lease || lease.expires <= now() || typeof proof !== 'string' || !/^[\w-]{43}$/.test(proof)
        || !timingSafeEqual(lease.digest,tokenDigest(proof))) fail(403,'admin_locked');
    if (route === 'lock') {
      exactFields(input);
      leases.delete(key);
      return {ok:true};
    }
    if (route === 'users') return users(input);
    if (route === 'history') {
      exactFields(input,'before');
      if (!Number.isSafeInteger(input.before) || input.before < 0) fail(400,'invalid_request');
      const events = history.all(input.before || Number.MAX_SAFE_INTEGER,pageSize + 1);
      return {events:events.slice(0,pageSize),more:events.length > pageSize};
    }
    if (route === 'edit') {
      limit('admin-edit:' + user.id, 30);
      return edit(user.id,input,rooms);
    }
    fail(404,'not_found');
  }
  return {handle, expire, lock:key => leases.delete(key)};
}
