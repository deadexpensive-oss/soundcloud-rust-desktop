import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {Readable} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {createHash, randomBytes, scryptSync} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from './service.mjs';
import {createRooms} from './rooms.mjs';
import {profileTransport} from './soundcloud.mjs';
import {configure, testBind} from './runtime.mjs';

const password = 'зимний день 234';
const account = username => ({username, password});
const login = username => ({email: createHash('sha256').update(username.toLowerCase()).digest('hex') + '@example.test', password});
const auth = ({token}) => ({Authorization: 'Bearer ' + token});
const track = {urn: 'soundcloud:tracks:123', title: 'Пробный трек', artist: 'Первый артист'};

async function fixture(t, options = {}) {
  const outbox = new Map();
  const server = createService({path: ':memory:', upstream: async () => { throw Error('Offline'); },
    sendMail: async ({code, challenge}) => { outbox.set(challenge, code); }, ...options});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function shutdown() {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  t.after(shutdown);
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = async (path, data, headers = {}, status = 200, error) => {
    const response = await fetch(base + '/v1/' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {'Content-Type': 'application/json', ...headers},
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json();
    assert.ok([status].flat().includes(response.status), path + ' returned ' + response.status + ' ' + (result.error ?? ''));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (error) assert.equal(result.error, error);
    return result;
  };
  api.shutdown = shutdown;
  api.base = base;
  api.mailCount = () => outbox.size;
  api.recovery = async email => {
    const result = await api('password-code', {email});
    assert.deepEqual(Object.keys(result).sort(), ['challenge','expiresIn','retryAfter']);
    await new Promise(resolve => setImmediate(resolve));
    const code = outbox.get(result.challenge);
    assert.match(code, /^[0-9]{6}$/);
    return {email, code, challenge:result.challenge};
  };
  api.code = async (email, headers = {}, extra = {}) => {
    const result = await api('registration-code', {email, ...extra}, headers);
    assert.deepEqual(Object.keys(result).sort(), ['challenge','expiresIn','retryAfter']);
    const code = outbox.get(result.challenge);
    assert.match(code, /^\d{6}$/);
    return {email, challenge:result.challenge, code, ...extra};
  };
  api.signup = async (username, headers = {}, extra = {}, status = 200, error, email = login(username).email) =>
    api('register', {...account(username), ...await api.code(email, headers, extra)}, headers, status, error);
  return api;
}

const allUsers = {query:'',filter:'all',page:0};
async function adminFixture(t, shop) {
  const dir = mkdtempSync(join(tmpdir(), 'sw-operator-'));
  const path = join(dir,'test.sqlite');
  let time = Date.now();
  const options = {path,shop,now:()=>time,upstream:async()=>Response.json({id:42,username:'Artist'})};
  const api = await fixture(t, options);
  const db = new DatabaseSync(path);
  let next;
  t.after(async()=>{
    db.close();
    await api.shutdown();
    await next?.shutdown();
    rmSync(dir,{recursive:true,force:true});
  });
  const owner = await api.signup('Owner');
  const target = await api.signup('Listener');
  assert.equal(owner.user.admin,undefined);
  db.prepare('UPDATE users SET is_admin=1 WHERE id=?').run(owner.user.id);
  await api('admin/unlock',{password},auth(owner),403,'forbidden');
  const linked = await api('link',{}, {...auth(owner),'X-SoundCloud-Token':'verified'});
  assert.equal(linked.user.admin,true);
  const unlock = async () => {
    const result = await api('admin/unlock',{password},auth(owner));
    assert.equal(result.expiresAt-result.serverTime,600_000);
    return {...auth(owner),'X-Soundwave-Admin':result.adminToken};
  };
  const restart = async () => {await api.shutdown(); return next = await fixture(t,options);};
  return {api,db,owner,target,unlock,restart,now:options.now,advance:ms=>{time+=ms;}};
}

test('admin access requires the linked role, password and a separate proof for this session only', async t => {
  const {api,db,owner,target,unlock,advance,restart}=await adminFixture(t);
  const route='admin/users';
  await api(route,allUsers,{},401,'unauthorized');
  await api(route,allUsers,auth(target),403,'forbidden');
  await api('admin/unlock',{password},auth(target),403,'forbidden');
  await api('admin/unlock',{password:'not-the-password'},auth(owner),403,'admin_password');
  await api(route,allUsers,auth(owner),403,'admin_locked');
  const otherSession = await api('login',login('Owner'));
  const access = await unlock();
  await api(route,allUsers,{...access,...auth(otherSession)},403,'admin_locked');
  await api(route,allUsers,{...access,'X-Soundwave-Admin':'invalid'},403,'admin_locked');
  await api(route,allUsers,{...access,Origin:'https://example.test'},403,'forbidden');
  await api('me',undefined,access,400,'invalid_request');
  advance(599_999);
  const page = await api(route,allUsers,access);
  assert.equal(page.total,2);
  assert.deepEqual(Object.keys(page.users[0]).sort(),['blocked','id','lifetime','owner','paidUntil','sessions','soundcloud','until','username','version']);
  advance(1);
  await api(route,allUsers,access,403,'admin_locked');
  const second=await unlock();
  await api('admin/lock',{},second);
  await api(route,allUsers,second,403,'admin_locked');
  const third=await unlock();
  db.prepare('UPDATE users SET is_admin=0 WHERE id=?').run(owner.user.id);
  await api(route,allUsers,third,403,'forbidden');
  db.prepare('UPDATE users SET is_admin=1 WHERE id=?').run(owner.user.id);
  const next=await restart();
  await next(route,allUsers,third,403,'admin_locked');
  await next('delete',{password},auth(owner));
  const replacement=await next.signup('Owner');
  assert.equal(replacement.user.admin,undefined);
  await next('admin/unlock',{password},auth(replacement),403,'forbidden');
});

test('admin failed-password limit survives a different session, then expires', async t => {
  const {api,owner,unlock,advance}=await adminFixture(t);
  const first=await unlock();
  await api('admin/lock',{},first);
  const second=await api('login',login('Owner'));
  for (let i=0;i<5;i++) {
    await api('admin/unlock',{password:'incorrect-password'},auth(owner),403,'admin_password');
  }
  const denied=await api('admin/unlock',{password},auth(second),429,'too_many_requests');
  assert.equal(denied.retryAfter,600);
  advance(600_000);
  const fresh=await unlock();
  assert.equal((await api('admin/users',allUsers,fresh)).total,2);
});

test('admin pages and action history return bounded, non-overlapping results', async t => {
  const {api,db,target,unlock}=await adminFixture(t);
  const add=db.prepare('INSERT INTO users (id,username,login,salt,hash_v1) VALUES(?,?,?,zeroblob(16),zeroblob(32))');
  for (let i=0;i<47;i++) {
    const username='Test'+String.fromCharCode(65+Math.floor(i/26),65+i%26);
    add.run('fixture-'+i,username,username.toLowerCase());
  }
  const access=await unlock();
  const ids=new Set();
  for (const [page,expected] of [[0,24],[1,24],[2,1]]) {
    const result=await api('admin/users',{...allUsers,page},access);
    assert.equal(result.users.length,expected);
    assert.equal(result.total,49);
    result.users.forEach(row=>ids.add(row.id));
  }
  assert.equal(ids.size,49);
  assert.equal((await api('admin/users',{...allUsers,query:'%_'},access)).total,0);
  assert.equal((await api('admin/users',{...allUsers,query:'TEsT',page:200},access)).page,1);
  await api('admin/users',{...allUsers,page:-1},access,400,'invalid_request');
  await api('admin/users',{...allUsers,filter:'passwords'},access,400,'invalid_request');
  for (let version=0;version<25;version++) {
    await api('admin/edit',{id:target.user.id,version,action:'extend',days:1},access);
  }
  const first=await api('admin/history',{before:0},access);
  assert.equal(first.events.length,24);
  assert.equal(first.more,true);
  const last=await api('admin/history',{before:first.events.at(-1).seq},access);
  assert.equal(last.events.length,1);
  assert.equal(last.more,false);
  assert.equal(last.events[0].seq,1);
  assert.equal(first.events.at(-1).seq,2);
  assert.equal(last.events[0].target,'Listener');
});

test('admin grants use server time, update room badges, and protect against duplicate edits', async t => {
  const {api,owner,target,unlock,now,advance}=await adminFixture(t);
  const authz=await unlock();
  const {room}=await api('rooms',{},auth(owner));
  await api('rooms/join',{code:room.code},auth(target));
  const members=async ()=>(await api('rooms/current',undefined,auth(owner))).room.members;
  const me=async ()=>(await api('me',undefined,auth(target))).user;
  const make=(action,days,version)=>({action,days,version,id:target.user.id});
  const edit=async (...args)=>(await api('admin/edit',make(...args),authz)).account;
  const input=make('extend',30,0);
  for (const change of [{days:0},{days:3651},{days:1.5},{days:'7'},{action:'promote'},{action:'delete'},{admin:true}]) {
    await api('admin/edit',{...input,...change},authz,400,'invalid_request');
  }
  await api('admin/edit',{...input,id:owner.user.id},authz,403,'protected_account');
  await api('admin/edit',{...input,id:'missing'},authz,404,'account_missing');
  assert.equal((await api('admin/users',{...allUsers,query:'LiST'},authz)).total,1);
  const replies=await Promise.all([1,2].map(()=>api('admin/edit',input,authz,[200,409])));
  assert.equal(replies.filter(r=>r.error==='admin_conflict').length,1);
  const day=86400000;
  assert.equal((await me()).vape.until,now()+30*day);
  assert.deepEqual((await members())[1],{id:target.user.id,username:'Listener',vape:true});
  advance(15_000);
  assert.equal((await edit('extend',7,1)).until,now()+37*day-15_000);
  assert.equal((await edit('lifetime',0,2)).lifetime,true);
  assert.equal((await me()).vape.lifetime,true);
  await api('admin/edit',make('extend',7,3),authz,409,'already_lifetime');
  assert.equal((await edit('set',3,3)).until,now()+3*day);
  assert.equal((await api('admin/users',{...allUsers,filter:'vape'},authz)).total,1);
  assert.equal((await edit('revoke',0,4)).until,0);
  assert.equal((await members())[1].vape,undefined);
  assert.equal((await me()).vape,undefined);
  await edit('extend',1,5);
  const log=await api('admin/history',{before:0},authz);
  assert.equal(log.events.length,6);
  assert.equal(log.events[0].target,'Listener');
  assert.equal(log.events[0].actor,'Owner');
  assert.equal(log.events[0].days,1);
  assert.equal(log.events[0].action,'extend');
  advance(day);
  assert.equal((await me()).vape,undefined);
  assert.equal((await api('admin/users',{...allUsers,filter:'vape'},await unlock())).total,0);
});

test('blocking revokes all devices and room membership, unblocking requires a new login', async t => {
  const {api,target,owner,unlock}=await adminFixture(t);
  const second=await api('login',login('Listener'));
  const {room}=await api('rooms',{},auth(owner));
  await api('rooms/join',{code:room.code},auth(target));
  const authz=await unlock();
  const edit=async (action,version)=>(await api('admin/edit',{id:target.user.id,action,version,days:0},authz)).account;
  const result=await edit('block',0);
  assert.equal(result.sessions,0);
  assert.equal(result.blocked,true);
  for (const user of [target,second]) await api('me',undefined,auth(user),401,'unauthorized');
  assert.equal((await api('rooms/current',undefined,auth(owner))).room.members.length,1);
  await api('login',login('Listener'),{},403,'account_blocked');
  await api('login',{...login('Listener'),password:'invalid-pass'}, {},401,'invalid_credentials');
  assert.equal((await api('admin/users',{...allUsers,filter:'blocked'},authz)).total,1);
  assert.equal((await edit('unblock',1)).blocked,false);
  await api('me',undefined,auth(second),401,'unauthorized');
  const fresh=await api('login',login('Listener'));
  assert.equal((await edit('signout',2)).sessions,0);
  await api('me',undefined,auth(fresh),401,'unauthorized');
  assert.equal((await api('login',login('Listener'))).user.id,target.user.id);
});

test('manual time is separate from billing and never removes a paid subscription', async t => {
  const shop = {mode:'live', merchantLogin:'offline-fixture', password1:randomBytes(20).toString('hex'),
    password2:randomBytes(20).toString('hex')};
  const {api,db,target,unlock,now}=await adminFixture(t,shop);
  const paid=now()+14*86_400_000;
  db.prepare("INSERT INTO vape_orders(invoice,nonce,owner,mode,merchant,amount,created,paid,valid_until) VALUES(1,'sample',?,'live','offline-fixture',199,?,?,?)")
    .run(target.user.id,now(),now(),paid);
  const access=await unlock();
  const edit=(action,days,version)=>api('admin/edit',{id:target.user.id,action,days,version},access);
  await api('admin/edit',{id:target.user.id,action:'set',days:3,version:0},access,409,'paid_period');
  assert.equal((await edit('extend',7,0)).account.until,paid+7*86_400_000);
  await edit('lifetime',0,1);
  assert.equal((await api('me',undefined,auth(target))).user.vape.lifetime,true);
  await edit('revoke',0,2);
  assert.equal((await api('me',undefined,auth(target))).user.vape.until,paid);
  assert.equal((await api('admin/users',{...allUsers,filter:'vape'},access)).total,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM vape_orders').get().n,1);
});

test('a lifetime grant stays with the account, survives restart and never creates orders', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-grant-'));
  const path = join(dir, 'accounts.db');
  let now = Date.now();
  const config = {path, now:() => now,
    upstream:async () => Response.json({id:42, username:'SoundCloud'})};
  const api = await fixture(t, config);
  let next;
  t.after(async () => {
    await api.shutdown();
    await next?.shutdown();
    rmSync(dir, {recursive:true, force:true});
  });
  const owner = await api.signup('Listener');
  const guest = await api.signup('Guest');
  const headers = auth(owner);
  await api('link', {}, {...headers, 'X-SoundCloud-Token':'verified'});
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare('UPDATE users SET vape_lifetime=1 WHERE id=?').run(owner.user.id).changes, 1);
    assert.throws(() => db.prepare('UPDATE users SET vape_lifetime=2 WHERE id=?').run(guest.user.id));
  } finally { db.close(); }
  const status = (await api('me', undefined, headers)).user.vape;
  assert.equal(status.lifetime, true);
  assert.equal(status.mode, 'off');
  assert.ok(status.until > now); // Backward compatible with the original preview.
  assert.equal((await api('me', undefined, auth(guest))).user.vape, undefined);
  const {room} = await api('rooms', {}, headers);
  const joined = await api('rooms/join', {code:room.code}, auth(guest));
  assert.deepEqual(joined.room.members, [
    {id:owner.user.id, username:'Listener', vape:true},
    {id:guest.user.id, username:'Guest'},
  ]);
  await api.shutdown();
  now += 3650 * 86_400_000;
  const shop = {mode:'live', merchantLogin:'offline-fixture', password1:randomBytes(20).toString('hex'),
    password2:randomBytes(20).toString('hex')};
  next = await fixture(t, {...config, shop});
  const again = await next('login', login('Listener'));
  assert.equal(again.user.vape.lifetime, true);
  assert.equal(again.user.vape.mode, 'off');
  await next('vape/checkout', {priceRub:199, days:30, mode:'live', until:0},
    auth(again), 409, 'already_lifetime');
  const check = new DatabaseSync(path, {readOnly:true});
  try {
    assert.equal(check.prepare('SELECT count(*) AS n FROM vape_orders').get().n, 0);
  } finally { check.close(); }
  await next('delete', {password}, auth(again));
  const replacement = await next.signup('Listener');
  assert.notEqual(replacement.user.id, owner.user.id);
  assert.equal(replacement.user.vape.lifetime, undefined);
  assert.equal(replacement.user.vape.until, 0);
});

test('checkout is opt-in, authenticated and tied to a linked profile; callbacks confirm payments', async t => {
  const shop = {mode:'live', merchantLogin:'offline-fixture', password1:randomBytes(20).toString('hex'),
    password2:randomBytes(20).toString('hex')};
  const upstream = async () => Response.json({id:42, username:'SoundCloud'});
  let now = Date.now();
  const api = await fixture(t, {requireLink:true, shop, now:() => now, upstream});
  const member = await api.signup('Listener');
  const headers = auth(member);
  const offer = {priceRub:199, days:30, mode:'live', until:0};
  const call = 'vape/checkout';
  await api(call, offer, {}, 401, 'unauthorized');
  await api(call, offer, headers, 403, 'soundcloud_required');
  await api('link', {}, {...headers, 'X-SoundCloud-Token':'verified'});
  await api(call, {...offer,priceRub:1}, headers, 409, 'offer_changed');
  await api(call, {...offer,owner:member.user.id}, headers, 400, 'invalid_request');
  const {room} = await api('rooms', {}, headers);
  const {checkout} = await api(call, offer, headers);
  assert.equal((await api(call, offer, headers)).checkout, checkout);
  assert.equal(checkout.includes(member.user.id) || checkout.includes('Listener'), false);
  assert.equal(checkout.includes(shop.password1) || checkout.includes(shop.password2), false);
  const url = new URL(checkout);
  assert.equal(url.origin + url.pathname, 'https://auth.robokassa.ru/Merchant/Index.aspx');
  const params = url.searchParams;
  assert.equal(params.has('IsTest') || params.has('Recurring'), false);
  const InvId = params.get('InvId'), Shp_order = params.get('Shp_order');
  const OutSum = '199.000000';
  const sign = str => createHash('sha256').update(str).digest('hex').toUpperCase();
  const receipt = params.get('Receipt');
  assert.equal(params.get('SignatureValue').toUpperCase(),
    sign([shop.merchantLogin,'199.00',InvId,receipt,shop.password1,'Shp_order=' + Shp_order].join(':')));
  const [item] = JSON.parse(decodeURIComponent(receipt)).items;
  assert.match(item.name, /вейп/);
  assert.equal(item.tax, 'none');
  assert.equal(item.quantity * item.sum, offer.priceRub);
  const SignatureValue = sign([OutSum,InvId,shop.password2,'Shp_order=' + Shp_order].join(':'));
  const form = {OutSum,InvId,Shp_order,SignatureValue};
  const notify = body => fetch(api.base + '/billing/robokassa/result', {method:'POST', body});
  const post = data => notify(new URLSearchParams(data));
  const page = await fetch(api.base + '/billing/robokassa/success?' + new URLSearchParams(form));
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.equal(html.includes(InvId) || html.includes(Shp_order) || html.includes(SignatureValue), false);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  const hash = createHash('sha256').update(html.match(/<style>([^]*?)<\/style>/)[1]).digest('base64');
  assert.ok(page.headers.get('content-security-policy').includes("style-src 'sha256-" + hash + "'"));
  assert.doesNotMatch(html, /<script|<iframe|Тестовая оплата/);
  const failPage = await fetch(api.base + '/billing/robokassa/fail?InvId=untrusted');
  const failText = await failPage.text();
  assert.match(failText, /Платёж не завершён/);
  assert.doesNotMatch(failText, /untrusted/);
  assert.equal((await notify(JSON.stringify(form))).status, 400);
  assert.equal((await post({...form,SignatureValue:params.get('SignatureValue')})).status,400);
  assert.equal((await post({...form,IsTest:'1'})).status,400);
  assert.equal((await api('me', undefined, headers)).user.vape.until, 0);
  for (const response of await Promise.all([post(form),post(form)])) {
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'OK' + InvId);
  }
  const until = now + 30 * 86_400_000;
  assert.deepEqual((await api('me', undefined, headers)).user.vape, {...offer, until, serverTime:now});
  const view = (await api('rooms/current', undefined, headers)).room;
  assert.ok(view.revision > room.revision);
  assert.deepEqual(view.members, [{id:member.user.id, username:'Listener', vape:true}]);
  assert.equal((await api('login', login('Listener'))).user.vape.until, until);
  await api(call, offer, headers, 429, 'too_many_requests');
  now += 60_001;
  await api(call, offer, headers, 409, 'offer_changed');
});

test('sandbox checkout is private, signed, and independent of browser return pages', async t => {
  const shop = {mode:'test', merchantLogin:'offline-sandbox', password1:randomBytes(20).toString('hex'),
    password2:randomBytes(20).toString('hex')};
  let now = Date.now(), counter = 0;
  const upstream = async () => Response.json({id:++counter, username:'SoundCloud'});
  const api = await fixture(t, {requireLink:true, shop, now:() => now, upstream});
  const tester = await api.signup('Listener');
  const other = await api.signup('OtherListener');
  shop.testUserId = tester.user.id;
  const offer = {priceRub:199, days:30, mode:'test', until:0};
  for (const account of [tester, other]) {
    await api('link', {}, {...auth(account), 'X-SoundCloud-Token':'verified'});
  }
  const profile = async account => (await api('me', undefined, auth(account))).user;
  assert.equal((await profile(tester)).vape.mode, 'test');
  assert.ok(!(await profile(other)).vape);
  await api('vape/checkout', offer, auth(other), 503, 'payments_off');
  await api('vape/checkout', {...offer,mode:'live'}, auth(tester), 409, 'offer_changed');

  const {checkout} = await api('vape/checkout', offer, auth(tester));
  const params = new URL(checkout).searchParams;
  assert.equal(params.get('IsTest'), '1');
  assert.equal(params.get('OutSum'), '199.00');
  assert.equal(params.has('Recurring'), false);
  assert.ok(checkout.length <= 2048);
  const form = new URLSearchParams({OutSum:'199.000000', InvId:params.get('InvId'),
    Shp_order:params.get('Shp_order'), IsTest:'1'});
  const signature = createHash('sha256').update([form.get('OutSum'), form.get('InvId'),
    shop.password2, 'Shp_order=' + form.get('Shp_order')].join(':')).digest('hex');
  form.set('SignatureValue', signature);
  for (const suffix of ['fail','success']) {
    const page = await fetch(api.base + '/billing/robokassa/' + suffix + '?' + form);
    const body = await page.text();
    assert.equal(page.status, 200);
    assert.match(body, /Тестовая оплата/);
    assert.ok(!body.includes(signature) && !body.includes(form.get('Shp_order')));
    assert.equal((await profile(tester)).vape.until, 0);
  }
  const post = () => fetch(api.base + '/billing/robokassa/result', {method:'POST', body:form});
  form.set('IsTest','0');
  assert.equal((await post()).status,400);
  form.set('IsTest','1');
  const expires = now + 30 * 86_400_000;
  for (let i=0; i<2; ++i) {
    const result = await post();
    assert.equal(result.status,200);
    assert.equal(await result.text(),'OK' + form.get('InvId'));
    assert.equal((await profile(tester)).vape.until,expires);
    assert.ok(!(await profile(other)).vape);
    now += 1_000;
  }
});

test('Private signup requires a valid organizer secret or a live room and never auto-joins', async t => {
  const secret = randomBytes(18).toString('base64url');
  const registrationHash = createHash('sha256').update(secret).digest('hex');
  let time = Date.now();
  const api = await fixture(t, {registrationHash, now: () => time});
  await api('register', account('host'), {}, 403, 'invite_required');
  await api('register', {...account('host'), invite: 'SHORT'}, {}, 403, 'invalid_invite');
  await api('register', {...account('host'), invite: 'x'.repeat(24)}, {}, 403, 'invalid_invite');
  const owner = auth(await api.signup('host', {}, {invite:secret}));
  const {room} = await api('rooms', {}, owner);
  const guest = await api.signup('guest', {}, {invite:room.code});
  assert.equal(guest.user.username, 'guest');
  assert.equal(JSON.stringify(guest).includes(room.code), false);
  assert.equal((await api('rooms/current', undefined, auth(guest))).room, null);
  assert.equal((await api('rooms/current', undefined, owner)).room.members.length, 1);
  await api('rooms/join', {code: room.code}, auth(guest));
  await api('rooms/leave', {}, owner);
  await api('register', {...account('later'), invite: room.code}, {}, 403, 'invalid_invite');
  await api('login', login('guest'));
  const next = await api('rooms', {}, owner);
  time += 120_001;
  await api('register', {...account('absent'), invite: next.room.code}, {}, 403, 'invalid_invite');
});

test('open signup needs no invitation and rooms require the verified SoundCloud profile', async t => {
  const upstream = async (url, options) => {
    assert.equal(url, 'https://api.soundcloud.com/me');
    const user = options.headers.Authorization === 'OAuth verified' ? 123 : 456;
    return Response.json({urn: 'soundcloud:users:' + user, username:'Артист'});
  };
  const api = await fixture(t, {requireLink:true, upstream});
  const user = await api.signup('listener');
  const credentials = auth(user);
  const profile = token => ({...credentials, 'X-SoundCloud-Token':token});
  assert.equal(user.user.soundcloud, null);
  for (const [path, data] of [['rooms', {}], ['rooms/join', {code:'12345678'}],
    ['rooms/current', undefined], ['rooms/sync', {}]]) {
    await api(path, data, credentials, 403, 'soundcloud_required');
  }
  await api('link', {}, credentials, 400, 'invalid_soundcloud_token');
  const linked = await api('link', {}, profile('verified'));
  assert.equal(linked.user.soundcloud.urn, 'soundcloud:users:123');
  await api('link', {}, profile('other'), 409, 'soundcloud_mismatch');
  const second = await api('login', login('listener'));
  assert.deepEqual(second.user, linked.user);
  const {room} = await api('rooms', {}, auth(second));
  assert.equal(room.hostId, user.user.id);
  await api('unlink', {}, credentials);
  await api('rooms/current', undefined, auth(second), 403, 'soundcloud_required');
  await api('link', {}, profile('other'));
  assert.equal((await api('rooms/current', undefined, auth(second))).room, null);
  await api('delete', {password}, credentials);
  await api('me', undefined, auth(second), 401, 'unauthorized');
});

test('Malformed private registration configuration fails closed', () => {
  for (const registrationHash of [null, '', false, 'a'.repeat(63), 'z'.repeat(64)]) {
    assert.throws(() => createService({path: ':memory:', registrationHash}), /signup digest/);
  }
});

test('Registration, case-insensitive login, password check, logout, expiry and cascading deletion', async t => {
  let time = Date.now();
  const api = await fixture(t, {now: () => time});
  const first = await api.signup('Sunset');
  assert.equal(first.user.soundcloud, null);
  assert.deepEqual(Object.keys(first.user).sort(), ['id', 'soundcloud', 'username']);
  assert.equal(first.expiresAt, time + 30 * 86400_000);
  await api.signup('sunset', {}, {}, 409, 'username_taken', 'other@example.test');
  await api('login', {...login('Sunset'), password:'bad-password'}, {}, 401, 'invalid_credentials');
  await api('login', login('notfound'), {}, 401, 'invalid_credentials');
  await api('login', account('Sunset'), {}, 401, 'invalid_credentials');
  const second = await api('login', {...login('sunset'), email:login('sunset').email.toUpperCase()});
  assert.deepEqual(second.user, first.user);
  assert.notEqual(first.token, second.token);
  await api('logout', {}, auth(first));
  await api('me', undefined, auth(first), 401, 'unauthorized');
  await api('me', undefined, auth(second));
  time = first.expiresAt;
  await api('me', undefined, auth(second), 401, 'unauthorized');
  const fresh = await api('login', login('sunset'));
  const other = await api('login', login('sunset'));
  await api('delete', {password: 'bad-password'}, auth(fresh), 401, 'invalid_credentials');
  await api('delete', {password}, auth(fresh));
  await api('me', undefined, auth(fresh), 401, 'unauthorized');
  await api('me', undefined, auth(other), 401, 'unauthorized');
  await api('login', login('sunset'), {}, 401, 'invalid_credentials');
});

test('Concurrent signup cannot create two accounts, duplicated login username stays blocked', async t => {
  const api = await fixture(t);
  const responses = await Promise.all([
    api.signup('Wave', {}, {}, [200, 409]),
    api.signup('WAVE', {}, {}, [200, 409], undefined, 'second@example.test'),
  ]);
  assert.equal(responses.filter(v => v.token).length, 1);
  assert.equal(responses.find(v => v.error).error, 'username_taken');
});

test('one inbox and one name survive case changes, parallel confirms and an account service restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-unique-'));
  const path = join(dir, 'accounts.db');
  let time = Date.now();
  const api = await fixture(t, {path, now:() => time});
  const email = 'first.artist@ya.ru', alias = 'first-artist+waves@yandex.ru';
  const proof = await api.code(email);
  await api('registration-code', {email:alias}, {}, 429, 'too_many_requests');
  const replies = await Promise.all(Array.from({length:6}, (_, i) =>
    api('register', {...account('Track' + String.fromCharCode(97 + i)), ...proof}, {}, [200,400,409,503])));
  const created = replies.filter(result => result.token);
  assert.equal(created.length, 1);
  for (const result of replies.filter(r => !r.token)) {
    assert.ok(['busy','code_expired','email_taken'].includes(result.error));
  }
  const owner = created[0];
  time += 3600_000;
  await api.signup('Other', {}, {}, 409, 'email_taken', alias);
  await api.signup(owner.user.username.toUpperCase(), {}, {}, 409, 'username_taken', 'other@example.test');
  await api('login', {email:alias, password}, {}, 401, 'invalid_credentials');
  assert.equal((await api('login', {email:email.toUpperCase(), password})).user.id, owner.user.id);
  await api.shutdown();
  const next = await fixture(t, {path, now:() => time});
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  await next.signup('Other', {}, {}, 409, 'email_taken', 'first-artist@yandex.by');
  await next.signup(owner.user.username.toLowerCase(), {}, {}, 409, 'username_taken', 'new@example.test');
  assert.equal((await next('me', undefined, auth(owner))).user.id, owner.user.id);
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 1);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally { db.close(); }
});

test('two verified addresses competing for a case-insensitive English nickname keep distinct proofs', async t => {
  const api = await fixture(t);
  const a = await api.code('first@example.test'), b = await api.code('second@example.test');
  const results = await Promise.all([a,b].map((proof, i) =>
    api('register', {...account(i ? 'WAVE' : 'wave'), ...proof}, {}, [200,409])));
  assert.equal(results.filter(r => r.token).length, 1);
  const loser = results.findIndex(r => r.error === 'username_taken');
  assert.notEqual(loser, -1);
  const proof = [a,b][loser];
  for (const username of ['Nick ', 'Ni\u200bck', 'Hiya\n', 'Иван', 'Wаve', 'wave_']) {
    await api('register', {...account(username), ...proof}, {}, 400, 'invalid_username');
  }
  const retry = await api('register', {...account('AnotherNick'), ...proof});
  assert.notEqual(retry.user.id, results[1-loser].user.id);
});

test('new nicknames contain only 4-32 ASCII letters and invalid names do not consume the code', async t => {
  const api = await fixture(t);
  const proof = await api.code('names@example.test');
  for (const username of ['ab1d','1234','test.dot','one-two','one_two','аbcD','Füll','Ａlice','Ника']) {
    await api('register', {...account(username), ...proof}, {}, 400, 'invalid_username');
  }
  const result = await api('register', {...account('AbCd'), ...proof});
  assert.equal(result.user.username, 'AbCd');
});

test('global outbound budget is shared and does not interfere with room sessions or issued codes', async t => {
  let time = Date.now();
  const api = await fixture(t, {now:() => time, trustProxy:true});
  const from = id => ({'X-Real-IP':'192.0.2.' + id});
  const first = await api.code('one@example.test', from(1));
  for (let i=2; i<=12; i++) await api.code('fixture' + i + '@example.test', from(i));
  const limited = await api('registration-code', {email:'last@example.test'}, from(13), 429, 'too_many_requests');
  assert.equal(limited.retryAfter, 60);
  const user = await api('register', {...account('Home'), ...first}, from(1));
  assert.equal((await api('me', undefined, {...from(1), ...auth(user)})).user.id, user.user.id);
  time += 60_000;
  await api.code('last@example.test', from(13));
});

test('separate connections to one SQLite file agree on mailbox and nickname uniqueness', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-unique-db-'));
  const path = join(dir, 'accounts.db');
  const left = await fixture(t, {path}), right = await fixture(t, {path});
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const result = await Promise.all([
    left.signup('First', {}, {}, [200,409], undefined, 'account+tag@example.test'),
    right.signup('Second', {}, {}, [200,409], undefined, 'account@example.test'),
  ]);
  assert.equal(result.filter(r => r.token).length, 1);
  assert.equal(result.find(r => r.error)?.error, 'email_taken');
  const nick = await Promise.all([
    left.signup('Music', {}, {}, [200,409], undefined, 'one@example.test'),
    right.signup('MUSIC', {}, {}, [200,409], undefined, 'two@example.test'),
  ]);
  assert.equal(nick.filter(r => r.token).length, 1);
  assert.equal(nick.find(r => r.error)?.error, 'username_taken');
});

test('six different verified signups share two password workers without retyping their codes', async t => {
  const api = await fixture(t);
  const forms = [];
  for (const suffix of 'abcdef') {
    forms.push({...account('Queue' + suffix), ...await api.code('queue' + suffix + '@example.test')});
  }
  const results = await Promise.all(forms.map(form => api('register', form)));
  assert.equal(new Set(results.map(r => r.user.id)).size, 6);
  assert.deepEqual(results.map(r => r.user.username), forms.map(form => form.username));
  const later = await api('login', {email:forms[0].email, password});
  assert.equal(later.user.id, results[0].user.id);
});

test('bounded password work leaves time for sessions and confirmed registration', async t => {
  let time = Date.now();
  const api = await fixture(t, {now:() => time});
  const user = await api.signup('Budget');
  for (let i=0; i<10; i++) {
    await api('login', {...login('invalid'), password:''}, {}, 400, 'invalid_password');
  }
  for (let i=0; i<8; i++) await api('login', login('Budget'));
  const limited = await api('login', login('Budget'), {}, 429, 'too_many_requests');
  assert.equal(limited.retryAfter, 10);
  assert.equal((await api('me', undefined, auth(user))).user.id, user.user.id);
  await api.signup('Next');
  time += 10_000;
  assert.equal((await api('login', login('Budget'))).user.id, user.user.id);
});

test('email proof is compulsory, private, expires, and cannot be reused or moved to another mailbox', async t => {
  let time = Date.now();
  const api = await fixture(t, {now:() => time});
  const email = 'first@example.test';
  await api('register', account('abcd'), {}, 400, 'email_required');
  await api('register', {...account('abcd'), email}, {}, 400, 'invalid_request');
  const first = await api.code(email);
  await api('registration-code', {email}, {}, 429, 'too_many_requests');
  await api('login', {email, password}, {}, 401, 'invalid_credentials');
  await api('register', {...account('abcd'), ...first, email:'other@example.test'}, {}, 400, 'code_expired');
  time += 60_000;
  const second = await api.code(email);
  await api('register', {...account('abcd'), ...first}, {}, 400, 'code_expired');
  time += 600_000;
  await api('register', {...account('abcd'), ...second}, {}, 400, 'code_expired');
  const proof = await api.code(email);
  for (const username of ['abc', 'a'.repeat(33)]) {
    await api('register', {...account(username), ...proof}, {}, 400, 'invalid_username');
  }
  const registered = await api('register', {...account('Wave'), ...proof});
  assert.equal(registered.user.username, 'Wave');
  assert.equal(JSON.stringify(registered).includes(email), false);
  await api('register', {...account('again'), ...proof}, {}, 400, 'code_expired');
  time += 60_000;
  await api.signup('other', {}, {}, 409, 'email_taken', email.toUpperCase());
  time += 3600_000; // The previous ten submissions exhausted this IP's hourly limit.
  const max = await api.signup('A'.repeat(32));
  assert.equal(max.user.username.length, 32);
});

test('a password reset ends sessions and the room, preserves the SoundCloud link and never signs the user in', async t => {
  const api = await fixture(t, {upstream:async () => Response.json({id:123,username:'Artist'})});
  const {email} = login('Owner');
  const owner = await api.signup('Owner');
  const linked = await api('link', {}, {...auth(owner), 'X-SoundCloud-Token':'local'});
  const second = await api('login', login('Owner'));
  const guest = await api.signup('Guest');
  const {room} = await api('rooms', {}, auth(owner));
  await api('rooms/join', {code:room.code}, auth(guest));
  const proof = await api.recovery(email);
  assert.deepEqual(await api('me', undefined, auth(owner)), linked);
  await api('reset-password', {...proof,password:'short'}, {}, 400, 'invalid_password');
  const next = 'much-longer-test-password';
  const reset = await api('reset-password', {...proof,password:next});
  assert.deepEqual(reset, {ok:true});
  for (const session of [owner,second]) await api('me', undefined, auth(session), 401, 'unauthorized');
  assert.equal((await api('rooms/current', undefined, auth(guest))).room, null);
  await api('reset-password', {...proof,password}, {}, 400, 'code_expired');
  await api('login', login('Owner'), {}, 401, 'invalid_credentials');
  const current = await api('login', {email,password:next});
  assert.deepEqual(current.user, linked.user);
});

test('recovery sends nothing for a missing account, uses the login address and never accepts a registration proof', async t => {
  const api = await fixture(t);
  const email = 'alex+original@example.test';
  const signup = await api.code(email);
  const user = await api('register', {...account('Alex'), ...signup});
  const unknown = 'alex@example.test';
  const fake = await api('password-code', {email:unknown});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.mailCount(), 1);
  assert.deepEqual(Object.keys(fake).sort(), ['challenge','expiresIn','retryAfter']);
  await api('reset-password', {email:unknown,challenge:fake.challenge,code:'000000',password}, {}, 400, 'invalid_code');
  await api('password-code', {email}, {}, 429, 'too_many_requests');
  await api('reset-password', {...signup,password}, {}, 400, 'code_expired');
  const newAddress = await api.code('elsewhere@example.test');
  await api('reset-password', {...newAddress,password}, {}, 400, 'code_expired');
  assert.equal((await api('me', undefined, auth(user))).user.id,user.user.id);
});

test('recovery code is purpose-bound, has five tries, and replacement and timeout invalidate it', async t => {
  let time = Date.now();
  const api = await fixture(t, {now:() => time});
  const {email} = login('Foggy');
  await api.signup('Foggy');
  const first = await api.recovery(email);
  await api('register', {...account('Other'), ...first}, {}, 400, 'code_expired');
  await api('reset-password', {...first,email:'other@example.test',password}, {}, 400, 'code_expired');
  const wrong = first.code === '000000' ? '000001' : '000000';
  for (let i=1;i<=5;i++) {
    const result = await api('reset-password', {...first,code:wrong,password}, {}, 400,
      i < 5 ? 'invalid_code' : 'code_expired');
    if (i<5) assert.equal(result.attemptsLeft, 5-i);
  }
  await api('reset-password', {...first,password}, {}, 400, 'code_expired');
  time += 60_000;
  const second = await api.recovery(email);
  time += 60_000;
  const third = await api.recovery(email);
  await api('reset-password', {...second,password}, {}, 400, 'code_expired');
  time += 600_000;
  await api('reset-password', {...third,password}, {}, 400, 'code_expired');
  await api('login', login('Foggy'));
});

test('a recovery request never survives deletion and recreation of the same address', async t => {
  let time = Date.now();
  const api = await fixture(t, {now:() => time});
  const {email} = login('First');
  const old = await api.signup('First');
  const proof = await api.recovery(email);
  await api('delete', {password}, auth(old));
  time += 60_000;
  const current = await api.signup('Second', {}, {}, 200, undefined, email);
  await api('reset-password', {...proof,password:'another-test-value'}, {}, 400, 'code_expired');
  assert.equal((await api('login', {email, password})).user.id,current.user.id);
});

test('concurrent resets and login cannot give an old credential a valid session', async t => {
  const api = await fixture(t);
  const {email} = login('Parallel');
  await api.signup('Parallel');
  const proof = await api.recovery(email);
  const values = ['new-first-password','new-second-password'];
  const [resetA,resetB,loginAttempt] = await Promise.all([
    ...values.map(value => api('reset-password',{...proof,password:value},{},[200,400,503])),
    api('login',{email,password},{},[200,401,503]),
  ]);
  const results = [resetA,resetB];
  assert.equal(results.filter(r => r.ok).length,1);
  if (loginAttempt.token) await api('me',undefined,auth(loginAttempt),401,'unauthorized');
  await api('login',{email,password:values[results.findIndex(r=>r.ok)]});
  await api('login',{email,password:values[results.findIndex(r=>!r.ok)]},{},401,'invalid_credentials');
});

test('five unsuccessful attempts invalidate a challenge even when followed by the correct code', async t => {
  const api = await fixture(t);
  const proof = await api.code('codes@example.test');
  const wrong = proof.code === '000000' ? '000001' : '000000';
  for (let attempt = 1; attempt <= 5; attempt++) {
    const result = await api('register', {...account('user'), ...proof, code:wrong}, {}, 400,
      attempt < 5 ? 'invalid_code' : 'code_expired');
    if (attempt < 5) assert.equal(result.attemptsLeft, 5 - attempt);
  }
  await api('register', {...account('user'), ...proof}, {}, 400, 'code_expired');
});

test('unavailable mail never opens a fallback signup path or leaks delivery errors', async t => {
  for (const sendMail of [undefined, async () => { throw Error('private data'); }]) {
    const api = await fixture(t, {sendMail});
    const result = await api('registration-code', {email:'test@example.test'}, {}, 503, 'mail_unavailable');
    assert.deepEqual(result, {error:'mail_unavailable'});
    await api('register', account('name'), {}, 400, 'email_required');
  }
});

test('upgrade keeps a pre-email 3-letter account, its saved login and its SoundCloud link', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-accounts-'));
  const path = join(dir, 'old.db');
  const salt = randomBytes(16), token = randomBytes(32).toString('base64url');
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL, login TEXT NOT NULL UNIQUE,' +
    'salt BLOB NOT NULL, hash_v1 BLOB NOT NULL, sc_urn TEXT UNIQUE, sc_name TEXT);' +
    'CREATE TABLE sessions (digest TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,' +
    ' expires_at INTEGER NOT NULL);');
  old.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?)').run('legacy', 'Old', 'old', salt,
    scryptSync(password, salt, 32, {N:32768, r:8, p:3, maxmem:40*1024*1024}), 'soundcloud:users:12', 'Artist');
  old.prepare('INSERT INTO sessions VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'),
    'legacy', Date.now()+60_000);
  old.close();
  const api = await fixture(t, {path});
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const prior = await api('me', undefined, auth({token}));
  const current = await api('login', account('old'));
  assert.deepEqual(current.user, prior.user);
  assert.equal(current.user.id, 'legacy');
  assert.equal(current.user.soundcloud.urn, 'soundcloud:users:12');
  await api.signup('old', {}, {}, 400, 'invalid_username');
});

test('Browser credentials, malformed data, oversized bodies, wrong routes, IP spoofing and flooding', async t => {
  let time = Date.now();
  const api = await fixture(t, {now: () => time});
  await api('register', {}, {Origin: 'null'}, 403, 'forbidden');
  await api('register', {}, {Origin: 'https://other.invalid'}, 403, 'forbidden');
  await api('register', {}, {Cookie: 'id=foo'}, 403, 'forbidden');
  await api('register', {}, {'X-SoundCloud-Token': 'fake'}, 400, 'invalid_request');
  await api('login?password=test', {}, {}, 404, 'not_found');
  await api('me', undefined, {}, 401, 'unauthorized');
  await api('register', {test: 'x'.repeat(8192)}, {}, 413, 'invalid_request');
  await api('register', {foo: true}, {}, 400, 'invalid_request');
  const proof = await api.code('name@example.test');
  await api('register', {...account('a bb'), ...proof}, {}, 400, 'invalid_username');
  await api('register', {username: 'abcd', password: 'tiny', ...proof}, {}, 400, 'invalid_password');
  for (let i = 0; i < 7; i++) await api('register', {}, {'X-Real-IP': '192.0.2.' + i}, 400, 'invalid_request');
  await api('register', {}, {}, 429, 'too_many_requests');
  time += 3600_000;
  await api('register', {}, {}, 400, 'invalid_request');
});

test('Link verifies /me only, drops extra profile fields, forbids token reuse and handles upstream errors', async t => {
  const upstream = async (url, {method, headers, redirect, signal}) => {
    assert.equal(url, 'https://api.soundcloud.com/me');
    assert.equal(method, 'GET');
    assert.equal(redirect, 'error');
    assert.ok(signal instanceof AbortSignal);
    if (headers.Authorization === 'OAuth bad') return new Response('', {status: 401});
    if (headers.Authorization === 'OAuth redirect') return Response.redirect('https://other.invalid');
    if (headers.Authorization === 'OAuth missing') return Response.json({username: 'No ID'});
    assert.equal(headers.Authorization, 'OAuth fake.valid');
    return Response.json({id: 123, username: 'Moon', email: 'private@example.invalid', access_token: 'fake.valid'});
  };
  const api = await fixture(t, {upstream});
  const user = await api.signup('alpha');
  const guest = await api.signup('beta');
  const link = (who, token) => ({...auth(who), 'X-SoundCloud-Token': token});
  await api('link', {}, link(user, 'bad'), 403, 'invalid_soundcloud_token');
  await api('link', {}, link(user, 'redirect'), 502, 'soundcloud_unavailable');
  await api('link', {}, link(user, 'missing'), 502, 'soundcloud_unavailable');
  const result = await api('link', {}, link(user, 'fake.valid'));
  assert.deepEqual(result, {user: {...user.user, soundcloud: {urn: 'soundcloud:users:123', username: 'Moon'}}});
  assert.deepEqual(await api('me', undefined, auth(user)), result);
  await api('link', {}, link(guest, 'fake.valid'), 409, 'soundcloud_in_use');
  assert.deepEqual(await api('unlink', {}, auth(user)), {user: user.user});
  await api('link', {}, link(guest, 'fake.valid'));
});

test('A SoundCloud profile quota affects only linking and exposes a bounded retry delay', async t => {
  let upstreamCalls = 0;
  const upstream = profileTransport(undefined, (_options, receive) => {
    const req = new EventEmitter();
    req.end = () => {
      const response = Readable.from([]);
      response.statusCode = 429;
      response.headers = ++upstreamCalls === 1 ? {'retry-after': '34'} : {'x-ratelimit-reset': 'broken'};
      receive(response);
    };
    return req;
  });
  const api = await fixture(t, {upstream});
  const user = auth(await api.signup('testLinkLimit'));
  const headers = {...user, 'X-SoundCloud-Token': 'test.only'};
  const first = await api('link', {}, headers, 429, 'soundcloud_limited');
  assert.equal(first.retryAfter, 34);
  assert.equal((await api('link', {}, headers, 429, 'soundcloud_limited')).retryAfter, 60);
  assert.equal((await api('me', undefined, user)).user.soundcloud, null);
  assert.equal((await api('rooms', {}, user)).room.members.length, 1);
  assert.equal(upstreamCalls, 2);
});

test('Relay substitutes only DNS, keeps TLS validation and never follows a redirect', async t => {
  const requests = [];
  function simulatedHttps(options, receive) {
    requests.push(options);
    const request = new EventEmitter();
    request.end = () => {
      const body = Buffer.from(JSON.stringify({username: 'Online', urn: 'soundcloud:users:11'}));
      const response = Readable.from([body]);
      response.statusCode = requests.length === 1 ? 302 : 200;
      response.headers = {location: 'https://other.invalid'};
      receive(response);
    };
    return request;
  }
  assert.throws(() => profileTransport('other.invalid'));
  const upstream = profileTransport('192.0.2.11', simulatedHttps);
  const api = await fixture(t, {upstream});
  const member = auth(await api.signup('testUser'));
  const headers = {...member, 'X-SoundCloud-Token': 'fake.valid'};
  await api('link', {}, headers, 502, 'soundcloud_unavailable');
  assert.equal(requests.length, 1);
  const result = await api('link', {}, headers);
  assert.equal(result.user.soundcloud.username, 'Online');
  assert.equal(requests.length, 2);
  for (const options of requests) {
    assert.equal(options.hostname, 'api.soundcloud.com');
    assert.equal(options.path, '/me');
    assert.equal(options.protocol, 'https:');
    assert.equal(options.port, 443);
    assert.equal(options.headers.Host, 'api.soundcloud.com');
    assert.equal(options.servername, 'api.soundcloud.com');
    assert.equal(options.headers.Authorization, 'OAuth fake.valid');
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.checkServerIdentity('other.invalid', {subjectaltname: 'DNS:other.invalid'}).code,
      'ERR_TLS_CERT_ALTNAME_INVALID');
    options.lookup(options.hostname, {}, (error, ip, family) => {
      assert.equal(error, null);
      assert.equal(ip, '192.0.2.11');
      assert.equal(family, 4);
    });
  }
});

test('Host controls, stale revisions, no secret URLs, pause, seek, track change and room closure', async t => {
  let time = Date.now();
  const api = await fixture(t, {now: () => time});
  const host = await api.signup('host'), guest = await api.signup('guest');
  const owner = auth(host), member = auth(guest);
  const {room} = await api('rooms', {}, owner);
  const {code} = room;
  assert.match(code, /^[A-Z0-9]{8}$/);
  assert.equal(room.hostId, host.user.id);
  assert.equal(room.track, null);
  assert.equal((await api('rooms/current', undefined, member)).room, null);
  await api('rooms/join', {code: '00000000'}, member, 404, 'room_not_found');
  const joined = await api('rooms/join', {code}, member);
  assert.equal(joined.room.members.length, 2);
  assert.deepEqual(Object.keys(joined.room.members[0]).sort(), ['id', 'username']);
  await api('rooms', {}, member, 409, 'already_in_room');
  const command = {revision: room.revision, track, playing: true, positionMs: 200};
  await api('rooms/sync', command, member, 403, 'not_host');
  const conflict = await api('rooms/sync', command, owner, 409, 'conflict');
  assert.deepEqual(conflict.room, joined.room);
  command.revision = joined.room.revision;
  await api('rooms/sync', {...command, track: {...track, url: 'https://invalid'}}, owner, 400, 'invalid_request');
  await api('rooms/sync', {...command, track: {...track, secret_token: 'x'}}, owner, 400, 'invalid_request');
  await api('rooms/sync', {...command, track: {...track, urn: 'private'}}, owner, 400, 'invalid_track');
  await api('rooms/sync', {...command, track: {...track, title: 'https://example.invalid'}}, owner, 400, 'invalid_track');
  await api('rooms/sync', {...command, positionMs: -1}, owner, 400, 'invalid_request');
  await api('rooms/current?after=1&wait=21', undefined, owner, 400, 'invalid_request');
  await api('rooms/current?wait=1&wait=1', undefined, owner, 400, 'invalid_request');
  const watched = api('rooms/current?after=' + command.revision + '&wait=5', undefined, member);
  await delay(50);
  time += 1000;
  let updated = await api('rooms/sync', command, owner);
  assert.deepEqual(await watched, updated);
  assert.equal(updated.room.playing, true);
  assert.equal(updated.room.updatedAt, time);
  assert.equal(updated.serverTime, time);
  time += 3000;
  updated = await api('rooms/sync', {...command, revision: updated.room.revision,
    positionMs: 42000, playing: false}, owner);
  assert.equal(updated.room.positionMs, 42000);
  assert.equal(updated.room.playing, false);
  updated = await api('rooms/sync', {...command, revision: updated.room.revision,
    track: {...track, urn: 'soundcloud:tracks:456'}}, owner);
  assert.equal(updated.room.track.urn, 'soundcloud:tracks:456');
  const waiting = api('rooms/current?after=' + updated.room.revision + '&wait=5', undefined, member);
  await delay(50);
  await api('logout', {}, owner);
  assert.equal((await waiting).room, null);
  await api('rooms/join', {code}, member, 404, 'room_not_found');
  await api('rooms/sync', command, member, 409, 'not_in_room');
});

test('Revocation during a long poll never returns private state', async t => {
  const api = await fixture(t);
  const member = auth(await api.signup('guest'));
  const {room} = await api('rooms', {}, member);
  const waiting = api('rooms/current?after=' + room.revision + '&wait=5', undefined, member, 401, 'unauthorized');
  await delay(40);
  await api('logout', {}, member);
  await waiting;
});

test('Idle guest leaves after two minutes, idle host closes the whole room', () => {
  let time = 0;
  const rooms = createRooms(() => time);
  const {room} = rooms.create({id: 'a', username: 'Alice'});
  rooms.join({id: 'b', username: 'Bob'}, room.code);
  time = 90_000;
  rooms.waitForChange('a', 0, 0, {});
  time = 120_001;
  rooms.expire();
  assert.equal(rooms.view('b').room, null);
  assert.equal(rooms.view('a').room.members.length, 1);
  rooms.join({id: 'b', username: 'Bob'}, room.code);
  time = 210_001;
  rooms.expire();
  assert.equal(rooms.view('b').room, null);
  assert.equal(rooms.view('a').room, null);
});

test('Private test bind is loopback unless explicitly using a private IPv4 with TLS and no proxy trust', () => {
  // Configuration only. No listener, network probe, certificate or database.
  assert.equal(testBind({SOUNDWAVE_BIND: '0.0.0.0', TRUST_PROXY: '1'}), '127.0.0.1');
  assert.equal(testBind({SOUNDWAVE_BIND: '192.168.10.8'}), '127.0.0.1');
  for (const ip of ['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.255.254']) {
    assert.equal(testBind({SOUNDWAVE_BIND: ip, TRUST_PROXY: '0'}, true), ip);
    assert.throws(() => testBind({SOUNDWAVE_BIND: ip, TRUST_PROXY: '1'}, true), /TRUST_PROXY/);
    assert.throws(() => configure({SOUNDWAVE_BIND: ip}, 'lan'), /SOUNDWAVE_TLS_KEY/);
    assert.throws(() => configure({SOUNDWAVE_BIND: ip, SOUNDWAVE_TLS_KEY: 'test'}, 'lan'), /SOUNDWAVE_TLS_CERT/);
  }
  for (const ip of [undefined, '', '0.0.0.0', '127.0.0.1', '::', '::ffff:192.168.0.1',
    'localhost', '8.8.8.8', '169.254.1.1', '172.15.0.1', '172.32.0.1', '192.169.0.1',
    '100.64.0.1', '10.0.0.1:8790', '10.0.0.256', '010.0.0.1']) {
    assert.throws(() => testBind({SOUNDWAVE_BIND: ip}, true), /RFC1918/);
  }
});

test('No public cleartext binding or partial TLS configuration', () => {
  for (const setting of [{SOUNDWAVE_BIND: '0.0.0.0'}, {SOUNDWAVE_TLS_KEY: 'no.key'}, {SOUNDWAVE_TLS_CERT: 'no.pem'}]) {
    const env = {...process.env};
    for (const key of ['SOUNDWAVE_TLS_KEY', 'SOUNDWAVE_TLS_CERT', 'SOUNDWAVE_BIND', 'PORT']) delete env[key];
    const processResult = spawnSync(process.execPath, ['server.mjs'], {
      env: {...env, ...setting}, timeout: 5000, cwd: new URL('.', import.meta.url), encoding: 'utf8',
    });
    assert.equal(processResult.status, 1);
    assert.match(processResult.stderr, /SOUNDWAVE_BIND needs|Set both SOUNDWAVE_TLS_KEY/);
  }
});

test('100 listeners receive a single revision, the 101st cannot join', {timeout: 180_000}, async t => {
  let time = Date.now();
  const api = await fixture(t, {trustProxy:true, now:() => time});
  const clients = [];
  await api('register', account('missing'), {}, 403, 'forbidden');
  // Model real proxy IPs on the loopback test server. Keep signup work bounded.
  for (let n = 1; n <= 101; n++) {
    time += 6000; // Accounts predate the listening session. Respect the shared outbound budget.
    const ip = {'X-Real-IP': '192.0.2.' + n};
    const suffix = String.fromCharCode(97 + Math.floor(n / 26), 97 + n % 26);
    const identity = await api.signup('member' + suffix, ip);
    clients.push({...ip, ...auth(identity)});
  }
  const owner = clients[0], extra = clients.pop();
  const {room} = await api('rooms', {}, owner);
  await Promise.all(clients.slice(1).map(h => api('rooms/join', {code: room.code}, h)));
  await api('rooms/join', {code: room.code}, extra, 409, 'room_full');
  const current = await api('rooms/current', undefined, owner);
  const {revision, members} = current.room;
  assert.equal(members.length, 100);
  const pending = clients.map(h => api('rooms/current?after=' + revision + '&wait=8', undefined, h));
  await delay(250);
  const sync = await api('rooms/sync', {revision, track, playing: true, positionMs: 2000}, owner);
  const states = await Promise.all(pending);
  for (const result of states) assert.deepEqual(result.room, sync.room);
  await api('rooms/leave', {}, clients[1]);
  const final = await api('rooms/join', {code: room.code}, extra);
  assert.equal(final.room.members.length, 100);
});
