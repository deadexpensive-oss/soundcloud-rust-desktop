import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createVerification, emailKey, inboxKey, mailbox} from './verification.mjs';
import {googleMailer, configuredMailer} from './mailer.mjs';

test('4096 consecutive registration codes are six random decimal digits, preserving leading zeros', async () => {
  const distinct = new Set(), challenges = new Set();
  const to = 'listener@example.test';
  let latest;
  const verification = createVerification(Date.now, async mail => {
    latest = mail;
    distinct.add(mail.code);
    challenges.add(mail.challenge);
  }, () => {});
  for (let i=0; i<4096; i++) {
    const receipt = await verification.send(to, 'local');
    assert.match(latest.code, /^[0-9]{6}$/);
    assert.equal(latest.challenge, receipt.challenge);
    assert.equal(receipt.expiresIn, 600);
    assert.equal(receipt.retryAfter, 60);
    verification.verify(to, receipt.challenge, latest.code)();
  }
  assert.equal(challenges.size, 4096);
  assert.ok(distinct.size > 4000);
  assert.ok([...distinct].some(code => code.startsWith('0')));
});

test('a mailbox must be a single valid destination and aliases cannot evade resend limits', () => {
  for (const invalid of ['', null, 2, 'a', 'a@', 'a@ex', 'a@-abc.test', '.a@ex.test', 'a..b@ex.test',
    'foo@x.test,bar@y.test', 'a@b.test\r\nBcc: other@host.test', 'user@ex..test', 'a@example.test/foo',
    'a@0.0.0.0', 'a@b@c.test', 'a @example.test', 'x'.repeat(65)+'@example.test']) {
    assert.throws(() => mailbox(invalid), /invalid_email/);
  }
  assert.equal(mailbox('First+NEWS@EXAMPLE.TEST'), 'first+news@example.test');
  assert.equal(mailbox('user@пример.рф'), 'user@xn--e1afmkfd.xn--p1ai');
  assert.equal(emailKey(mailbox('First.LAST+news@googlemail.com')), emailKey('firstlast@gmail.com'));
  assert.notEqual(emailKey('first.last@elsewhere.test'), emailKey('firstlast@elsewhere.test'));
});

test('one signup slot per mailbox without equating unrelated login identities', () => {
  const slot = address => inboxKey(mailbox(address));
  assert.equal(slot('First.LaSt+promo@googlemail.com'), slot('firstlast@gmail.com'));
  for (const host of ['yandex.ru','ya.ru','yandex.by','yandex.kz','yandex.com']) {
    assert.equal(slot('First-Last+note@' + host), slot('first.last@yandex.ru'));
  }
  assert.notEqual(slot('firstlast@ya.ru'), slot('first-last@yandex.ru'));
  assert.notEqual(slot('first.last@another.test'), slot('firstlast@another.test'));
  assert.notEqual(slot('alex@mail.ru'), slot('alex@inbox.ru'));
  assert.equal(slot('alex+newsletter@custom.test'), slot('alex@custom.test'));
  assert.notEqual(emailKey('alex+newsletter@custom.test'), emailKey('alex@custom.test'));
  assert.equal(slot('alex@пример.рф'), slot('alex@xn--e1afmkfd.xn--p1ai'));
  assert.throws(() => slot('+tag@custom.test'), /invalid_email/);
});

test('resend and pending delivery share the inbox budget but proof binds the actual recipient', async () => {
  let release, latest, deliveries = 0;
  const service = createVerification(Date.now, async mail => {
    deliveries++;
    latest = mail;
    await new Promise(resolve => { release = resolve; });
  }, () => {});
  const first = 'wave.name@ya.ru', alias = 'wave-name+test@yandex.ru';
  const one = service.send(first, 'local');
  await assert.rejects(service.send(alias, 'other'), /busy/);
  assert.equal(deliveries, 1);
  release();
  await one;
  const old = latest;
  assert.throws(() => service.verify(alias, old.challenge, old.code), /invalid_code/);
  const retry = service.send(alias, 'other');
  release();
  await retry;
  assert.throws(() => service.verify(first, old.challenge, old.code), /code_expired/);
  service.verify(alias, latest.challenge, latest.code)();
});

test('a stale or concurrently consumed registration challenge cannot commit', async () => {
  let sent;
  const email = 'mail@example.test';
  const service = createVerification(Date.now, async m => { sent=m; }, () => {});
  const check = () => service.verify(email, sent.challenge, sent.code);
  await service.send(email, 'test');
  const first = check();
  await service.send(email, 'test');
  assert.throws(first, /code_expired/);
  const finish = check(), second = check();
  finish();
  assert.throws(second, /code_expired/);
});

test('recovery response does not wait on delivery and a failed send never unlocks a reset', async () => {
  let release, sent, time=Date.now();
  const service = createVerification(() => time, async message => {
    sent=message;
    await new Promise(resolve => { release = resolve; });
    throw Error('delivery refused');
  }, () => {});
  const email='person@example.test';
  const receipt = service.requestRecovery(email,'local',() => ({id:'account'}));
  assert.equal(sent,undefined);
  assert.deepEqual(Object.keys(receipt).sort(),['challenge','expiresIn','retryAfter']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.purpose,'recovery');
  assert.throws(() => service.verifyRecovery(email,receipt.challenge,sent.code), /invalid_code/);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => service.verifyRecovery(email,receipt.challenge,sent.code), /invalid_code/);
  time+=600_000;
  service.expire();
  assert.throws(() => service.verifyRecovery(email,receipt.challenge,sent.code), /code_expired/);
});

test('real email template accepts only authenticated requests and sends a fixed message once', () => {
  const source = readFileSync(new URL('./deploy/registration-mail.gs', import.meta.url), 'utf8');
  const key = randomBytes(32).toString('base64url');
  const fingerprint = createHash('sha256').update(key).digest('hex');
  const sent = [], cache = new Map();
  const context = {
    Utilities:{DigestAlgorithm:{SHA_256:'sha256'}, computeDigest:(method, key) => [...createHash(method).update(key).digest()]},
    ContentService:{MimeType:{JSON:'json'},createTextOutput:t => ({setMimeType:() => JSON.parse(t).status})},
    LockService:{getScriptLock:() => ({tryLock:() => true,releaseLock(){}})},
    CacheService:{getScriptCache:() => ({get:k=>cache.get(k),put:(k,v)=>cache.set(k,v)})},
    MailApp:{sendEmail:mail => sent.push(mail), getRemainingDailyQuota:() => 100},
  };
  runInNewContext(source.replace('REPLACE_WITH_SERVER_VERIFIER', fingerprint), context);
  const post = data => context.doPost({postData:{contents:JSON.stringify(data), type:'application/json'}});
  const letter = {key, time:Date.now(), challenge:'a'.repeat(32), code:'001234', to:'abc@example.test'};
  assert.equal(post({...letter,key:'a'.repeat(43)}),'denied');
  assert.equal(post({...letter,code:'12345'}),'denied');
  assert.equal(post({...letter,to:'a@b.test,c@d.test'}),'denied');
  assert.equal(post({...letter,time:Date.now()-200_000}),'denied');
  assert.equal(post({key,probe:true}),'ready');
  assert.equal(post({key,probe:true,purpose:'recovery'}),'ready-recovery');
  assert.equal(post({...letter,purpose:'custom'}),'denied');
  assert.equal(sent.length,0);
  assert.equal(post(letter),'sent');
  assert.equal(post(letter),'duplicate');
  assert.equal(sent.length,1);
  assert.equal(sent[0].to,letter.to);
  assert.ok(sent[0].body.includes(letter.code) && sent[0].htmlBody.includes(letter.code));
  assert.ok(!JSON.stringify(sent[0]).includes(key));
  assert.equal(post({...letter,purpose:'recovery',challenge:'r'.repeat(32)}),'sent');
  assert.equal(sent.length,2);
  assert.match(sent[1].subject,/смены пароля/);
  assert.ok(sent[1].body.includes(letter.code) && sent[1].htmlBody.includes(letter.code));
  assert.ok(!JSON.stringify(sent[1]).includes(key));
  assert.ok(!sent[1].htmlBody.includes('Код регистрации'));
});

test('exhausted sender quota pauses outbound requests and later recovers', async () => {
  let time = Date.now(), calls = 0;
  const deliver = googleMailer('x'.repeat(52), 'y'.repeat(43), async () => {
    return Response.json({status:++calls === 1 ? 'limited' : 'sent'});
  }, () => time);
  await assert.rejects(deliver({}), /Mail delivery failed/);
  time += 299_999;
  await assert.rejects(deliver({}), /unavailable/);
  assert.equal(calls, 1);
  time++;
  await deliver({});
  assert.equal(calls, 2);
});

test('a Google redirect receives only a GET and no credentials, unexpected destinations fail closed', async () => {
  const key = randomBytes(32).toString('base64url');
  const id = 'x'.repeat(52);
  let calls = 0;
  const send = googleMailer(id,key,async (url,options) => {
    if (++calls === 1) {
      assert.equal(options.redirect,'manual');
      assert.equal(JSON.parse(options.body).key,key);
      return Response.redirect('https://script.googleusercontent.com/macros/echo?receipt=x',302);
    }
    assert.equal(options.method,'GET');
    assert.equal(options.body,undefined);
    assert.equal(options.headers,undefined);
    return Response.json({status:'sent'});
  });
  await send({to:'user@example.test',code:'000001'});
  assert.equal(calls,2);
  for (const location of ['https://example.test/mail','http://script.googleusercontent.com/macros/echo',
    'https://script.googleusercontent.com.example.test/macros/echo','https://script.googleusercontent.com/path']) {
    let attempts = 0;
    const malicious = googleMailer(id,key,async () => { attempts++; return Response.redirect(location,302); });
    await assert.rejects(malicious({}), /Unexpected mail redirect/);
    assert.equal(attempts,1);
  }
  assert.equal(configuredMailer({}), undefined);
  assert.throws(() => configuredMailer({SOUNDWAVE_MAIL_DEPLOYMENT:id}), /Incomplete mail/);
});
