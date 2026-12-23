import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {configuredShop, createSubscriptions} from './subscriptions.mjs';
import {createRooms} from './rooms.mjs';

const day = 86_400_000;
const merchant = mode => ({mode, merchantLogin:'fake-merchant',
  password1:randomBytes(20).toString('hex'), password2:randomBytes(20).toString('hex')});
const offer = ({mode, priceRub, days, until}) => ({mode,priceRub,days,until});
const callback = (url, shop, extra = {}) => {
  const data = new URL(url).searchParams;
  const form = {OutSum:'199.00', InvId:data.get('InvId'), Shp_order:data.get('Shp_order'), ...extra};
  const check = [form.OutSum, form.InvId, shop.password2, 'Shp_order=' + form.Shp_order].join(':');
  return new URLSearchParams({...form, SignatureValue:createHash('sha256').update(check).digest('hex')});
};
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY)');
  t.after(() => db.close());
  const addUser = () => {
    const id = randomUUID();
    db.prepare('INSERT INTO users VALUES(?)').run(id);
    return id;
  };
  let time = Date.now();
  return {db, first:addUser(), second:addUser(), now:() => time, advance:ms => {time += ms;}};
}

test('only an explicit configuration with separate credentials enables checkout', t => {
  assert.equal(configuredShop({}), null);
  const dir = mkdtempSync(join(tmpdir(), 'sw-shop-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const path = join(dir,'fixture.json');
  const load = value => {
    writeFileSync(path, value);
    return configuredShop({SOUNDWAVE_ROBOKASSA_FILE:path});
  };
  const valid = merchant('live');
  assert.deepEqual(load(JSON.stringify(valid)),valid);
  for (const bad of [valid.password1, 'null', JSON.stringify(merchant('test')),
    JSON.stringify({...valid,password1:valid.password2}), JSON.stringify({...valid,mode:undefined}),
    JSON.stringify({...valid,merchantLogin:'shop:example'}), JSON.stringify({...valid, testUserId:randomUUID()})]) {
    assert.throws(() => load(bad), {message:'Invalid Robokassa configuration'});
  }
});

test('wrong invoice, amount, order nonce, signature and ambiguous fields never grant access', t => {
  const {db, first, second, now} = fixture(t);
  const shop = merchant('live');
  const billing = createSubscriptions(db,now,shop);
  const a = billing.checkout(first,offer(billing.plan(first))).checkout;
  const b = billing.checkout(second,offer(billing.plan(second))).checkout;
  for (const data of [{OutSum:'0.01'}, {OutSum:'199.01'}, {OutSum:'199e0'}, {Shp_bogus:'a'},
    {InvId:'-1'}, {InvId:new URL(b).searchParams.get('InvId')},
    {Shp_order:new URL(b).searchParams.get('Shp_order')}]) {
    assert.throws(() => billing.confirm(callback(a,shop,data)), {status:400});
  }
  for (const key of ['InvId','OutSum','SignatureValue','Shp_order']) {
    const form = callback(a,shop);
    form.append(key,form.get(key));
    assert.throws(() => billing.confirm(form),{status:400});
  }
  assert.throws(() => billing.confirm(callback(a,merchant('live'))),{status:400});
  assert.equal(billing.plan(first).until,0);
  assert.equal(billing.plan(second).until,0);
  billing.confirm(callback(a,shop));
  assert.equal(billing.plan(second).until,0);
});

test('renewal preserves remaining days, expired plans and deleted users never inherit grants', t => {
  const {db,first,second,now,advance} = fixture(t);
  const shop = merchant('live');
  const billing = createSubscriptions(db,now,shop);
  const buy = () => callback(billing.checkout(first,offer(billing.plan(first))).checkout,shop);
  const initial = buy();
  const start = now();
  billing.confirm(initial);
  advance(10 * day);
  billing.confirm(buy());
  const restored = createSubscriptions(db,now,shop);
  restored.confirm(initial);
  assert.equal(restored.plan(first).until,start + 60 * day);
  assert.equal(createSubscriptions(db,now,null).plan(first).until,start + 60 * day);
  advance(50 * day);
  assert.equal(restored.plan(first).until,0);
  const late = buy();
  db.prepare('DELETE FROM users WHERE id=?').run(first);
  assert.equal(restored.confirm(late).owner,null);
  assert.equal(restored.plan(second).until,0);
});

test('test mode is restricted to one tester and isolated from real orders', t => {
  const {db,first,second,now} = fixture(t);
  const testShop = {...merchant('test'),testUserId:first};
  const testing = createSubscriptions(db,now,testShop);
  assert.equal(testing.plan(second).mode,'off');
  assert.throws(() => testing.checkout(second,offer(testing.plan(first))), {status:503});
  const url = testing.checkout(first,offer(testing.plan(first))).checkout;
  assert.equal(new URL(url).searchParams.get('IsTest'),'1');
  const form = callback(url,testShop);
  testing.confirm(form);
  assert.equal(testing.plan(first).until,now()+30*day);
  const live = createSubscriptions(db,now,{...testShop,mode:'live'});
  assert.throws(() => live.confirm(form),{status:400});
  assert.equal(live.plan(first).until,0);
  assert.equal(createSubscriptions(db,now,null).plan(first).until,0);
});

test('room badges expire without revealing subscription dates or waiting for the host to play', () => {
  let time = 100;
  const rooms = createRooms(() => time);
  const {room} = rooms.create({id:'h',username:'Host',vapeUntil:101});
  assert.deepEqual(room.members,[{id:'h',username:'Host',vape:true}]);
  time = 101;
  rooms.expire();
  const next = rooms.view('h').room;
  assert.deepEqual(next.members,[{id:'h',username:'Host'}]);
  assert.ok(next.revision > room.revision);
});

test('a full room uses one time snapshot per view and receives an in-place badge update', () => {
  let reads = 0;
  const rooms = createRooms(() => { reads++; return 100; });
  const {room} = rooms.create({id:'h', username:'Host'});
  for (let i=1; i<100; i++) {
    rooms.join({id:String(i),username:'Person'+i,vapeUntil:i%2 ? 200 : 0},room.code);
  }
  const before = rooms.view('h').room;
  rooms.updateBadge('42',200);
  reads = 0;
  const after = rooms.view('99').room;
  assert.equal(reads,1);
  assert.equal(after.members.length,100);
  assert.equal(after.members.filter(m => m.vape).length,51);
  assert.ok(after.revision > before.revision);
  assert.equal(after.updatedAt,before.updatedAt);
  assert.equal(JSON.stringify(after).includes('vapeUntil'),false);
});
