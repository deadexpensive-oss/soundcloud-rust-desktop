// Encrypted at rest on the service. This is not end-to-end encryption.
// Keep the server key out of the SQLite file, its WAL and database exports.
import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {closeSync,constants,fstatSync,openSync,readFileSync,writeFileSync} from 'node:fs';
import {fail} from './common.mjs';

function loadKey(path, existing) {
  if (!path || path === ':memory:') return randomBytes(32);
  const file = path + '.messages.key';
  // Validate the same file descriptor we read from. A restored key must
  // remain a private regular file, never a link to a different secret.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = openSync(file,flags);
  } catch (error) {
    // Never silently rotate a key after a database is restored.
    if (error.code !== 'ENOENT' || existing) throw error;
    writeFileSync(file, randomBytes(32), {flag:'wx', mode:0o600, flush:true});
    fd = openSync(file,flags);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== 32 || stat.nlink !== 1 ||
        (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid()))) {
      throw Error('Message key unavailable');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function context({left_id, right_id, sender, nonce, stamp}) {
  return Buffer.from(JSON.stringify(['soundwave.dm.v1',left_id,right_id,sender,nonce,stamp]));
}

export function messageStore(path, db) {
  let key;
  function decrypt(row) {
    if (!key) fail(503,'chat_unavailable');
    const data = Buffer.from(row.body);
    try {
      const decipher = createDecipheriv('aes-256-gcm',key,data.subarray(0,12),{authTagLength:16});
      decipher.setAAD(context(row));
      decipher.setAuthTag(data.subarray(12,28));
      return Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8');
    } catch { fail(503,'chat_unavailable'); }
  }
  try {
    const sample = db.prepare('SELECT * FROM dm_messages ORDER BY seq DESC LIMIT 1').get();
    key = loadKey(path, !!sample);
    if (sample) decrypt(sample);
  } catch {
    // Login, music and rooms must keep working if an operator restores the
    // database without its matching key. Do not mix in new ciphertext.
    key?.fill(0);
    key = undefined;
    console.error('Direct messages disabled. Check the message key and file permissions.');
  }
  function encrypt(row,text) {
    if (!key) fail(503,'chat_unavailable');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',key,iv,{authTagLength:16});
    cipher.setAAD(context(row));
    const data = Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]);
  }
  return {encrypt,decrypt,enabled:()=>!!key,close:()=>key?.fill(0)};
}
