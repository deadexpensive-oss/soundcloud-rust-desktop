import {randomBytes} from 'node:crypto';
import {exactFields, fail} from './common.mjs';
import {messageStore} from './message-store.mjs';

const cursor = () => randomBytes(12).toString('hex');
const isCursor = value => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);
const pageSize = 24;
const modes = new Set(['solid','gradient','wave','shine','pulse']);

function validateStyle(value) {
  if (value === null) return null;
  exactFields(value,'mode','from','to');
  if (!modes.has(value.mode) || ![value.from,value.to].every(color =>
    typeof color === 'string' && /^#[\da-f]{6}$/i.test(color))) fail(400,'invalid_name_style');
  return {mode:value.mode,from:value.from.toLowerCase(),to:value.to.toLowerCase()};
}

function messageText(text) {
  if (typeof text !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\p{Cs}]/u.test(text)) {
    fail(400,'invalid_message');
  }
  const clean = text.replace(/\r\n?/g,'\n').trim();
  if (!clean || !/[^\p{Cf}\p{M}\s]/u.test(clean) || [...clean].length > 1000) fail(400,'invalid_message');
  return clean;
}

function position(n) {
  if (!Number.isSafeInteger(n) || n < 0) fail(400,'invalid_request');
  return n;
}

// Revisions contain no account IDs or message data. Each visible desktop
// has at most one pending wait. No per-account timer runs while offline.
function notifications(now) {
  const active = new Map();
  let pending = 0;
  function wake(id,profile=false) {
    const member = active.get(id);
    if (!member) return;
    if (profile) member.profile = cursor();
    member.revision = cursor();
    for (const resolve of member.listeners) resolve();
  }
  function wait(id, input, response) {
    exactFields(input,'cursor');
    if (input.cursor !== '' && !isCursor(input.cursor)) fail(400,'invalid_request');
    let member = active.get(id);
    if (!member) {
      if (active.size >= 4096) fail(503,'busy');
      member = {revision:cursor(),profile:cursor(),listeners:new Set()};
      active.set(id,member);
    }
    member.seen = now();
    if (member.revision !== input.cursor || response.destroyed) return;
    if (member.listeners.size >= 5) fail(429,'too_many_requests');
    // Reserve most of the service's 512 sockets for rooms, sign-in and short requests.
    if (pending >= 192) fail(503,'busy');
    return new Promise(resolve => {
      const finish = () => {
        if (!member.listeners.delete(finish)) return;
        pending--;
        clearTimeout(timeout);
        response.off('close',finish);
        resolve();
      };
      const timeout = setTimeout(finish,18_000);
      pending++;
      member.listeners.add(finish);
      response.once('close',finish);
    });
  }
  function expire() {
    const threshold = now() - 90_000;
    for (const [id,member] of active) {
      if (!member.listeners.size && member.seen < threshold) active.delete(id);
    }
  }
  function state(id) {
    const current = active.get(id);
    return {cursor:current.revision,profile:current.profile};
  }
  return {wake, wait, state, expire};
}

export function createDirect(db,path,now,subscriptions) {
  db.exec([
    'CREATE TABLE IF NOT EXISTS name_styles (',
    ' user_id TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE,',
    ' mode TEXT NOT NULL, "from" TEXT NOT NULL, "to" TEXT NOT NULL);',
    'CREATE TABLE IF NOT EXISTS dm_messages (',
    ' seq INTEGER PRIMARY KEY AUTOINCREMENT,',
    ' left_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE,',
    ' right_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE,',
    ' sender TEXT NOT NULL, nonce TEXT NOT NULL, stamp INTEGER NOT NULL, body BLOB NOT NULL,',
    ' CHECK(left_id < right_id AND sender IN (left_id,right_id)), UNIQUE(sender,nonce));',
    'CREATE INDEX IF NOT EXISTS dm_page ON dm_messages(left_id,right_id,seq);',
    'CREATE INDEX IF NOT EXISTS dm_right ON dm_messages(right_id);',
    'CREATE TABLE IF NOT EXISTS dm_threads (',
    ' owner TEXT NOT NULL REFERENCES users ON DELETE CASCADE,',
    ' peer TEXT NOT NULL REFERENCES users ON DELETE CASCADE,',
    ' last_id INTEGER NOT NULL REFERENCES dm_messages(seq) ON DELETE CASCADE,',
    ' unread INTEGER NOT NULL DEFAULT 0 CHECK(unread>=0), seen INTEGER NOT NULL DEFAULT 0,',
    ' blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1)), PRIMARY KEY(owner,peer));',
    'CREATE INDEX IF NOT EXISTS dm_recent ON dm_threads(owner,last_id DESC);',
    'CREATE INDEX IF NOT EXISTS dm_partner ON dm_threads(peer);',
    'CREATE INDEX IF NOT EXISTS dm_last ON dm_threads(last_id);',
    'CREATE INDEX IF NOT EXISTS dm_unread ON dm_threads(owner,unread) WHERE unread>0;',
  ].join(' '));
  const store = messageStore(path,db);
  const updates = notifications(now);
  const name = db.prepare('SELECT mode,"from","to" FROM name_styles WHERE user_id=?');
  const save = db.prepare('INSERT INTO name_styles(user_id,mode,"from","to") VALUES(?,?,?,?) '
    + 'ON CONFLICT(user_id) DO UPDATE SET mode=excluded.mode,"from"=excluded."from","to"=excluded."to"');
  const clear = db.prepare('DELETE FROM name_styles WHERE user_id=?');
  const fields = 'u.id,u.username,u.blocked AS suspended,u.vape_lifetime,u.vape_until,'
    + 'COALESCE(t.blocked,0) AS hidden,COALESCE(b.blocked,0) AS unavailable';
  const joins = ' LEFT JOIN dm_threads t ON t.owner=$me AND t.peer=u.id '
    + 'LEFT JOIN dm_threads b ON b.owner=u.id AND b.peer=$me ';
  const contact = db.prepare('SELECT '+fields+' FROM users u'+joins+'WHERE u.id=$peer');
  const search = db.prepare('SELECT '+fields+' FROM users u'+joins
    + 'WHERE u.login >= $prefix AND u.login < $end AND u.id<>$me AND u.blocked=0 '
    + 'AND COALESCE(b.blocked,0)=0 ORDER BY u.login LIMIT 12');
  const inbox = db.prepare('SELECT '+fields+',t.unread,m.* FROM dm_threads t '
    + 'JOIN users u ON u.id=t.peer JOIN dm_messages m ON m.seq=t.last_id '
    + 'LEFT JOIN dm_threads b ON b.owner=u.id AND b.peer=$me '
    + 'WHERE t.owner=$me AND t.last_id<$before ORDER BY t.last_id DESC LIMIT 25');
  const thread = db.prepare('SELECT unread,seen,blocked,last_id FROM dm_threads WHERE owner=? AND peer=?');
  const unread = db.prepare('SELECT COALESCE(SUM(unread),0) AS n FROM dm_threads WHERE owner=? AND unread>0');
  const page = 'SELECT * FROM dm_messages WHERE left_id=? AND right_id=? AND seq';
  const earlier = db.prepare(page+'<? ORDER BY seq DESC LIMIT 25');
  const later = db.prepare(page+'>? ORDER BY seq LIMIT 25');
  const duplicate = db.prepare('SELECT * FROM dm_messages WHERE sender=? AND nonce=?');
  const insert = db.prepare('INSERT INTO dm_messages(left_id,right_id,sender,nonce,stamp,body) VALUES(?,?,?,?,?,?)');
  const bump = db.prepare('INSERT INTO dm_threads(owner,peer,last_id,unread) VALUES(?,?,?,?) '
    + 'ON CONFLICT(owner,peer) DO UPDATE SET last_id=excluded.last_id,unread=dm_threads.unread+excluded.unread');
  const receipt = db.prepare('UPDATE dm_threads SET seen=?,unread=? WHERE owner=? AND peer=?');
  const validReceipt = db.prepare('SELECT 1 FROM dm_messages WHERE left_id=? AND right_id=? AND seq=?');
  const remaining = db.prepare('SELECT COUNT(*) AS n FROM dm_messages WHERE left_id=? AND right_id=? AND seq>? AND sender=?');
  const restrict = db.prepare('UPDATE dm_threads SET blocked=?,seen=last_id,unread=0 WHERE owner=? AND peer=?');
  const partners = db.prepare('SELECT peer FROM dm_threads WHERE owner=?');

  function profileChanged(id) {
    updates.wake(id,true);
    for (const {peer} of partners.iterate(id)) updates.wake(peer);
  }
  function style(id) {
    return name.get(id) || null;
  }
  function saveStyle(id,input,entitled) {
    exactFields(input,'style');
    if (!entitled && input.style !== null) fail(403,'vape_required');
    const chosen = validateStyle(input.style);
    if (chosen) save.run(id,chosen.mode,chosen.from,chosen.to);
    else clear.run(id);
    profileChanged(id);
    return {style:chosen};
  }
  function person(row) {
    const result = {id:row.id,username:row.username,blocked:!!row.hidden,
      canWrite:!(row.hidden || row.unavailable || row.suspended)};
    if (!row.suspended && (row.vape_lifetime || row.vape_until>now() || subscriptions?.plan(row.id)?.until>now())) {
      result.vape = true;
      const chosen = style(row.id);
      if (chosen) result.nameStyle = chosen;
    }
    return result;
  }
  function checkPeer(me,peer) {
    if (typeof peer !== 'string' || peer.length>128 || !peer || peer === me) fail(400,'invalid_request');
    const row = contact.get({me,peer});
    if (!row || (row.suspended || row.unavailable) && !thread.get(me,peer)) fail(404,'chat_missing');
    return person(row);
  }
  function message(row,me,small=false) {
    let text = store.decrypt(row);
    if (small) text = [...text.replace(/\s+/gu,' ')].slice(0,100).join('');
    return {id:row.seq,at:row.stamp,mine:row.sender===me,text};
  }
  function contacts(me,input) {
    exactFields(input,'query');
    if (typeof input.query !== 'string' || input.query.length>32) fail(400,'invalid_request');
    const prefix = input.query.trim().toLowerCase();
    if (!/^[a-zа-яё0-9_.-]{2,32}$/.test(prefix)) return {people:[]};
    return {people:search.all({me,prefix,end:prefix+'\uffff'}).map(person)};
  }
  function recent(me,input) {
    exactFields(input,'before');
    const rows = inbox.all({me,before:position(input.before)||Number.MAX_SAFE_INTEGER});
    return {dialogs:rows.slice(0,pageSize).map(row => ({
      peer:person(row),last:message(row,me,true),unread:row.unread,
    })), more:rows.length>pageSize,unread:unread.get(me).n};
  }
  function history(me,input) {
    exactFields(input,'peer','before','after');
    const {peer,before,after} = input;
    position(before);
    position(after);
    if (before && after) fail(400,'invalid_request');
    const selected = checkPeer(me,peer);
    const pair = [me,peer].sort();
    const rows = after ? later.all(...pair,after) : earlier.all(...pair,before||Number.MAX_SAFE_INTEGER);
    const messages = rows.slice(0,pageSize).map(row=>message(row,me));
    if (!after) messages.reverse();
    return {peer:selected,messages,more:rows.length>pageSize,unread:thread.get(me,peer)?.unread||0};
  }

  function send(me,input,limit) {
    exactFields(input,'peer','text','nonce');
    const {peer,nonce} = input;
    if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) fail(400,'invalid_request');
    const text = messageText(input.text);
    const recipient = checkPeer(me,peer);
    if (!recipient.canWrite) fail(403,'chat_restricted');
    const pair = [me,peer].sort();
    const previous = duplicate.get(me,nonce);
    if (previous) {
      if (previous.left_id !== pair[0] || previous.right_id !== pair[1] || store.decrypt(previous) !== text) {
        fail(409,'message_changed');
      }
      return {message:message(previous,me)};
    }
    limit('dm-send:'+me,45);
    limit('dm-volume:'+me,800,3600_000);
    if (!thread.get(me,peer)) limit('dm-new:'+me,20,3600_000);
    limit('dm-writes',1900);
    const stamp = now();
    const body = store.encrypt({left_id:pair[0],right_id:pair[1],sender:me,nonce,stamp},text);
    let id;
    db.exec('BEGIN IMMEDIATE');
    try {
      id = insert.run(...pair,me,nonce,stamp,body).lastInsertRowid;
      bump.run(me,peer,id,0);
      bump.run(peer,me,id,1);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    updates.wake(peer);
    updates.wake(me);
    return {message:{id,at:stamp,mine:true,text}};
  }
  function markRead(me,input) {
    exactFields(input,'peer','through');
    const {peer,through} = input;
    checkPeer(me,peer);
    const pair = [me,peer].sort();
    const t = thread.get(me,peer);
    if (!t || !position(through) || through>t.last_id || !validReceipt.get(...pair,through)) fail(400,'invalid_request');
    if (through>t.seen && t.unread) {
      const left = through === t.last_id ? 0 : remaining.get(...pair,through,peer).n;
      receipt.run(through,left,me,peer);
      updates.wake(me);
    }
    return {unread:unread.get(me).n,remaining:thread.get(me,peer).unread};
  }
  function block(me,input) {
    exactFields(input,'peer','blocked');
    if (typeof input.blocked !== 'boolean') fail(400,'invalid_request');
    const {peer,blocked} = input;
    const person = checkPeer(me,peer);
    if (!thread.get(me,peer)) fail(404,'chat_missing');
    if (person.blocked !== blocked) {
      restrict.run(+blocked,me,peer);
      updates.wake(me);
      updates.wake(peer);
    }
    return {peer:checkPeer(me,peer),unread:unread.get(me).n};
  }
  function handle(route,me,input,limit) {
    if (!store.enabled()) fail(503,'chat_unavailable');
    switch (route) {
      case 'search':
        limit('dm-search:'+me,50);
        return contacts(me,input);
      case 'inbox': return recent(me,input);
      case 'history': return history(me,input);
      case 'send': return send(me,input,limit);
      case 'read': return markRead(me,input);
      case 'block':
        limit('dm-block:'+me,20);
        return block(me,input);
      default: fail(404,'not_found');
    }
  }
  function state(me) {
    if (!store.enabled()) fail(503,'chat_unavailable');
    return {...updates.state(me),unread:unread.get(me).n};
  }
  return {
    handle,style,saveStyle,profileChanged,state,
    wait:updates.wait,wake:updates.wake,expire:updates.expire,
    close:()=>store.close(),
  };
}
