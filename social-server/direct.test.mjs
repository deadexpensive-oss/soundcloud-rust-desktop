import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash, randomBytes, scryptSync} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync, readFileSync, statSync, existsSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from './service.mjs';

const nonce = () => randomBytes(16).toString('hex');
const query = peer => ({peer,before:0,after:0});
const inbox = {before:0};
const watch = {cursor:''};
const style = {mode:'wave',from:'#bac2ff',to:'#fbe293'};

async function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(),'sw-dm-'));
  const path = join(folder,'users.sqlite');
  let server,base,db,time=Date.now();
  const sessions = new Map();
  let contacted = false;
  async function start() {
    server = createService({path,now:()=>time,upstream:async()=>{contacted=true;throw Error('offline');}});
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    base='http://127.0.0.1:'+server.address().port+'/v1/';
    db=new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys=ON');
  }
  async function stop() {
    const closed=once(server,'close');
    server.close();
    server.closeAllConnections();
    await closed;
    db.close();
  }
  await start();
  t.after(async()=>{
    await stop();
    rmSync(folder,{recursive:true,force:true});
    assert.equal(contacted,false);
  });
  const session = (id,device=id) => {
    const token=randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(createHash('sha256').update(token).digest('hex'),id,time+30*86_400_000);
    sessions.set(device,token);
  };
  function add(id,name,link=false) {
    db.prepare('INSERT INTO users(id,username,login,salt,hash_v1,sc_urn,sc_name) VALUES(?,?,?,zeroblob(16),zeroblob(32),?,?)')
      .run(id,name,name.toLowerCase(),link ? 'soundcloud:users:11':null,link ? 'Private SC profile':null);
    session(id);
  }
  add('alice','Alice',true);
  add('bob','Bobby');
  add('carol','Carol');
  const call = async (device,route,input,status=200,extra={})=>{
    const token=sessions.get(device);
    const response=await fetch(base+route,{
      method:input===undefined?'GET':'POST',
      headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{}),...extra},
      body:JSON.stringify(input),signal:AbortSignal.timeout(6000),
    });
    const data=await response.json();
    assert.equal(response.status,status,route+' ('+(data.error||'ok')+')');
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('cross-origin-resource-policy'),'same-origin');
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.match(response.headers.get('content-security-policy'),/default-src 'none'/);
    return data;
  };
  const msg = (who,peer,text,key=nonce(),status=200)=>call(who,'direct/send',{peer,text,nonce:key},status);
  return {call,msg,session,add,path,get db(){return db;},advance:n=>{time+=n;},get now(){return time;},
    restart:async()=>{await stop(); await start();}};
}

test('direct messages use only the authorized soundwave account, never the SoundCloud identity',async t=>{
  const {call,msg,db}=await fixture(t);
  const routes=['search','inbox','history','send','read','watch','block'];
  for(const name of routes) {
    await call(null,'direct/'+name,{},401);
    await call('alice','direct/'+name,undefined,404);
    await call('alice','direct/'+name+'?peer=alice',{},404);
  }
  await call('alice','direct/search',{query:'Alice'},400,{'X-SoundCloud-Token':'unused'});
  await call('alice','direct/inbox',{before:0,owner:'bob'},400);
  await call('alice','direct/send',{peer:'bob',sender:'carol',text:'Hi',nonce:nonce()},400);
  await call('alice','direct/history',{...query('bob'),owner:'carol'},400);
  await call('alice','direct/read',{peer:'bob',through:-1},400);
  await call('alice','direct/watch',{cursor:'invalid'},400);
  await call('alice','direct/history',query('missing'),404);
  await msg('alice','alice','self',nonce(),400);
  await msg('alice','missing','text',nonce(),404);
  await msg('alice','bob','text','bad',400);
  for(const query of ['','_','%_','Bo%','Sc profile','alice']) {
    assert.deepEqual((await call('alice','direct/search',{query})).people,[]);
  }
  const people=(await call('bob','direct/search',{query:'aLi'})).people;
  assert.deepEqual(people,[{id:'alice',username:'Alice',blocked:false,canWrite:true}]);
  const {message}=await msg('alice','bob','Привет!');
  assert.equal(message.mine,true);
  assert.deepEqual((await call('bob','direct/history',query('alice'))).messages,[{...message,mine:false}]);
  db.prepare('UPDATE users SET is_admin=1,sc_urn=?,sc_name=? WHERE id=?').run('soundcloud:users:33','Fixture','carol');
  assert.equal((await call('carol','me')).user.admin,true);
  assert.deepEqual((await call('carol','direct/history',query('alice'))).messages,[]);
  assert.deepEqual((await call('carol','direct/inbox',inbox)).dialogs,[]);
  await call('carol','admin/messages',{},404);
  assert.deepEqual((await call('carol','direct/history',query('bob'))).messages,[]);
  await call('carol','direct/read',{peer:'bob',through:message.id},400);
  const view=JSON.stringify(await call('bob','direct/inbox',inbox));
  assert.doesNotMatch(view,/soundcloud|private sc|salt|admin|hash|nonce|token|email/i);
});

test('direct sends handle ambiguous retries and stop at both page boundaries',async t=>{
  const {call,msg,db}=await fixture(t);
  for(const text of ['  ','\u200B','\t\n','a\u0000','\ud800','a\u202eb',true,1,'я'.repeat(1001)]) {
    await msg('alice','bob',text,nonce(),400);
  }
  const id=nonce();
  const text='  Привет 🌊\r\n<текст>  ';
  const [a,b]=await Promise.all([msg('alice','bob',text,id),msg('alice','bob',text,id)]);
  assert.deepEqual(a,b);
  assert.equal(a.message.text,'Привет 🌊\n<текст>');
  await msg('alice','bob','Иначе',id,409);
  await msg('alice','carol',text,id,409);
  const second=await msg('bob','alice','🌊'.repeat(1000));
  const other=await msg('carol','bob','Не из диалога');
  const item=await call('bob','direct/inbox',inbox);
  assert.equal(item.unread,2);
  assert.equal(item.dialogs[0].peer.id,'carol');
  assert.equal((await call('bob','direct/inbox',{before:other.message.id})).dialogs[0].last.id,second.message.id);
  for (let i=0;i<24;i++) await msg('alice','bob','строка '+i);
  assert.equal(db.prepare('SELECT count(*) n FROM dm_messages').get().n,27);
  const latest=await call('bob','direct/history',query('alice'));
  assert.equal(latest.messages.length,24);
  assert.equal(latest.more,true);
  assert.equal(latest.unread,25);
  const first=await call('bob','direct/history',{...query('alice'),before:latest.messages[0].id});
  assert.equal(first.more,false);
  assert.deepEqual(first.messages.map(m=>m.id),[a.message.id,second.message.id]);
  const newer=await call('bob','direct/history',{...query('alice'),after:second.message.id});
  assert.deepEqual(newer.messages,latest.messages);
  await call('bob','direct/history',{peer:'alice',after:1,before:4},400);
  await call('bob','direct/read',{peer:'alice',through:other.message.id},400);
  const ack=through=>call('bob','direct/read',{peer:'alice',through});
  assert.equal((await ack(latest.messages[0].id)).remaining,23);
  assert.equal((await ack(a.message.id)).remaining,23);
  assert.deepEqual(await ack(latest.messages.at(-1).id),{unread:1,remaining:0});
  assert.equal((await call('bob','direct/watch',watch)).unread,1);
});

test('direct data are encrypted on disk, survive restarts and disappear when an account is deleted',async t=>{
  const f=await fixture(t);
  const text='Only for Bobby '+nonce();
  await f.msg('alice','bob',text);
  const key=f.path+'.messages.key';
  assert.equal(statSync(key).size,32);
  if(process.platform!=='win32')assert.equal(statSync(key).mode & 0o077,0);
  for(const file of [f.path,f.path+'-wal']) {
    if(existsSync(file))assert.ok(!readFileSync(file).includes(Buffer.from(text)));
  }
  const row=f.db.prepare('SELECT * FROM dm_messages').get();
  assert.ok(!Buffer.from(row.body).includes(Buffer.from(text)));
  await f.restart();
  assert.equal((await f.call('bob','direct/inbox',inbox)).dialogs[0].last.text,text);
  f.db.prepare('UPDATE dm_messages SET stamp=stamp+1').run();
  await f.call('bob','direct/history',query('alice'),503);
  f.db.prepare('DELETE FROM users WHERE id=?').run('alice');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM dm_messages').get().n,0);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
  f.add('new-id','Alice');
  assert.deepEqual((await f.call('bob','direct/inbox',inbox)).dialogs,[]);
  assert.deepEqual((await f.call('new-id','direct/history',query('bob'))).messages,[]);
});

test('direct updates wake on message and read, are private, and re-authorize on logout',async t=>{
  const {call,msg,session}=await fixture(t);
  session('bob','other-device');
  const current=await call('bob','direct/watch',watch);
  const poll=(who,state,expected=200)=>call(who,'direct/watch',{cursor:state.cursor},expected);
  const next=poll('bob',current);
  const other=poll('other-device',current);
  await delay(20);
  const {message}=await msg('alice','bob','wake');
  const result=await next;
  assert.deepEqual(result,await other);
  assert.notEqual(current.cursor,result.cursor);
  assert.equal(result.unread,1);
  assert.deepEqual(Object.keys(result).sort(),['cursor','profile','unread']);
  const receipt=poll('bob',result);
  await call('other-device','direct/read',{peer:'alice',through:message.id});
  const read=await receipt;
  assert.equal(read.unread,0);
  const gone=poll('bob',read,401);
  await delay(25);
  await call('bob','logout',{});
  assert.equal((await gone).error,'unauthorized');
  assert.equal((await call('other-device','direct/watch',watch)).unread,0);
});

test('direct blocking is private, mutual for sending, reversible, and separate from account access',async t=>{
  const {call,msg,db}=await fixture(t);
  const update=blocked=>call('alice','direct/block',{peer:'bob',blocked});
  await call('alice','direct/block',{peer:'carol',blocked:true},404);
  await msg('bob','alice','test');
  const result=await update(true);
  assert.equal(result.peer.blocked,true);
  assert.equal(result.unread,0);
  await msg('alice','bob','test',nonce(),403);
  await msg('bob','alice','test',nonce(),403);
  await msg('bob','carol','can still write');
  assert.equal((await call('bob','direct/search',{query:'Alice'})).people.length,0);
  const data=await call('bob','direct/history',query('alice'));
  assert.equal(data.peer.canWrite,false);
  assert.equal(data.peer.blocked,false);
  assert.equal(data.messages.length,1);
  assert.equal((await update(false)).peer.canWrite,true);
  await msg('bob','alice','sent');
  db.prepare('UPDATE users SET blocked=1 WHERE id=?').run('bob');
  await call('bob','direct/inbox',inbox,401);
  await msg('alice','bob','blocked account',nonce(),403);
  assert.equal((await call('alice','direct/search',{query:'bobb'})).people.length,0);
});

test('direct rate limits bound new contacts and message volume',async t=>{
  const {call,msg,add,advance}=await fixture(t);
  for(let i=0;i<20;i++) {
    add('user'+i,'Contact'+i);
    await msg('alice','user'+i,'one');
  }
  await msg('alice','bob','too many new conversations',nonce(),429);
  advance(3_599_900);
  await call('alice','direct/inbox',inbox);
  for(let i=0;i<45;i++) await msg('alice','user1','repeat');
  await msg('alice','user1','no',nonce(),429);
  assert.equal((await call('user1','direct/inbox',inbox)).unread,46);
});

test('a chat restored without its key fails closed and leaves music accounts usable',async t=>{
  const f=await fixture(t);
  const warning=t.mock.method(console,'error',()=>{});
  await f.msg('alice','bob','old text');
  const key=f.path+'.messages.key';
  renameSync(key,key+'.saved');
  await f.restart();
  assert.equal(warning.mock.callCount(),1);
  assert.equal(existsSync(key),false);
  await f.call('bob','direct/inbox',inbox,503);
  await f.msg('bob','alice','new text',nonce(),503);
  assert.equal((await f.call('bob','me')).user.username,'Bobby');
  assert.ok((await f.call('bob','rooms',{})).room);
  renameSync(key+'.saved',key);
  await f.restart();
  assert.equal((await f.call('bob','direct/inbox',inbox)).dialogs[0].last.text,'old text');
});

test('message API accepts only bounded native requests and returns literal text',async t=>{
  const {call,msg,db}=await fixture(t);
  for (const header of ['Origin','Referer','Cookie','Sec-Fetch-Site']) {
    await call('alice','direct/send',{peer:'bob',nonce:nonce(),text:'test'},403,{[header]:'local-test'});
  }
  await call('alice','direct/inbox',inbox,400,{'Content-Type':'text/plain'});
  await call('alice','direct/inbox',inbox,400,{'X-Soundwave-Admin':'unused'});
  await msg('alice','bob','а'.repeat(4096),nonce(),413);
  await msg('alice','bob','\u0301 \uFE0F',nonce(),400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dm_messages').get().n,0);
  const text='<b>Привет</b> & 🎵';
  await msg('alice','bob',text);
  assert.equal((await call('bob','direct/history',query('alice'))).messages[0].text,text);
  for(let n=0;n<50;n++) await call('alice','direct/search',{query:'bo'});
  await call('alice','direct/search',{query:'bo'},429);
  assert.equal((await call('bob','direct/search',{query:'ali'})).people.length,1);
});

test('a waiting desktop does not keep its access after moderation',async t=>{
  const {call,db,msg}=await fixture(t);
  const password=nonce(),salt=randomBytes(16);
  const hash=scryptSync(password,salt,32,{N:32768,r:8,p:3,maxmem:40*1024*1024});
  db.prepare('UPDATE users SET is_admin=1,salt=?,hash_v1=?,sc_urn=?,sc_name=? WHERE id=?')
    .run(salt,hash,'soundcloud:users:33','Fixture','carol');
  const {adminToken}=await call('carol','admin/unlock',{password});
  const current=await call('bob','direct/watch',watch);
  const pending=call('bob','direct/watch',{cursor:current.cursor},401);
  await delay(25);
  await call('carol','admin/edit',{id:'bob',version:0,action:'block',days:0},200,{'X-Soundwave-Admin':adminToken});
  assert.equal((await pending).error,'unauthorized');
  await msg('alice','bob','no delivery',nonce(),404);
  await call('bob','direct/inbox',inbox,401);
});

test('nickname styling is validated on the server and follows account membership',async t=>{
  const {call,db,now,advance,restart}=await fixture(t);
  const save=(value,status=200)=>call('alice','profile/name',{style:value},status);
  const latest=async()=> (await call('bob','direct/search',{query:'ali'})).people[0];
  const initial=await call('alice','direct/watch',watch);
  await save(style,403);
  await call('alice','profile/name',{style,id:'bob'},400);
  const {room}=await call('alice','rooms',{});
  await call('bob','rooms/join',{code:room.code});
  await call('bob','rooms/leave',{});
  await call('alice','rooms/leave',{});
  db.prepare('UPDATE users SET vape_until=? WHERE id=?').run(now+24*3600000,'alice');
  for(const bad of [{...style,mode:'css'},{...style,from:'red'},{...style,to:'url(http://example.test)'},
    {...style,to:'#123456;'}, {...style,admin:true},'style']) await save(bad,400);
  const created=await call('alice','rooms',{});
  await call('bob','rooms/join',{code:created.room.code});
  for(const mode of ['solid','gradient','wave','shine','pulse']) {
    assert.deepEqual((await save({...style,mode})).style,{...style,mode});
  }
  assert.notEqual((await call('alice','direct/watch',watch)).profile,initial.profile);
  const rich=await latest();
  assert.equal(rich.vape,true);
  assert.equal(rich.nameStyle.mode,'pulse');
  assert.equal(rich.vapeUntil,undefined);
  const listener=await call('bob','rooms/current');
  assert.deepEqual(listener.room.members[0].nameStyle,rich.nameStyle);
  assert.deepEqual((await call('alice','me')).user.nameStyle,rich.nameStyle);
  await restart();
  assert.deepEqual((await latest()).nameStyle,rich.nameStyle);
  advance(24*3600000+1);
  assert.equal((await latest()).nameStyle,undefined);
  assert.equal((await call('alice','me')).user.nameStyle,undefined);
  await save(style,403);
  const current=(await call('alice','rooms',{})).room;
  assert.equal(current.members[0].nameStyle,undefined);
});

test('lifetime and paid style grants work without publishing billing details',async t=>{
  const f=await fixture(t);
  f.db.prepare('UPDATE users SET vape_lifetime=1 WHERE id=?').run('alice');
  await f.call('alice','profile/name',{style});
  assert.deepEqual((await f.call('alice','me')).user.nameStyle,style);
  f.db.exec('CREATE TABLE vape_orders(invoice INTEGER PRIMARY KEY,nonce TEXT UNIQUE,owner TEXT,mode TEXT,merchant TEXT,amount INTEGER,created INTEGER,paid INTEGER,valid_until INTEGER)');
  f.db.prepare('INSERT INTO vape_orders VALUES(1,?,?,?,?,?,?,?,?)').run(nonce(),'bob','live','example',19900,f.now,f.now,f.now+86400000);
  await f.restart();
  await f.call('bob','profile/name',{style});
  await f.msg('bob','alice','test');
  const peer=(await f.call('alice','direct/inbox',inbox)).dialogs[0].peer;
  assert.deepEqual(peer,{id:'bob',username:'Bobby',canWrite:true,blocked:false,vape:true,nameStyle:style});
  f.advance(86400001);
  assert.equal((await f.call('alice','direct/inbox',inbox)).dialogs[0].peer.nameStyle,undefined);
  assert.deepEqual((await f.call('alice','me')).user.nameStyle,style);
  await f.call('alice','profile/name',{style:null});
  assert.equal((await f.call('alice','me')).user.nameStyle,undefined);
});
