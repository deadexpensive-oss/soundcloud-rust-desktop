import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const code = readFileSync(new URL('../src/onboarding.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const profile = {username:'artist', waveScope:'a'.repeat(64)};
const member = {id:'one', username:'listener', soundcloud:null};
const linked = {...member, soundcloud:profile};
const disconnected = {configured:true, connected:false};
const connected = {configured:true, connected:true};
const problem = code => Object.assign(new Error(code), {code});
const sent = {challenge:'b'.repeat(32), retryAfter:60, expiresIn:600};
const email = 'listener@example.test';

async function screen(responses, returning = false) {
  const nodes = new Map(), tasks = new Set(), calls = [], events = [];
  function $(key) {
    if (!nodes.has(key)) nodes.set(key, {
      value:'', hidden:false, validity:{valid:true}, focus(){}, setAttribute(){}, removeAttribute(){},
      querySelector:$, querySelectorAll:() => [$('first'),$('second')],
      reset() { for (const field of ['email','name','code','password','invite']) $('#welcome-' + field).value = ''; },
    });
    return nodes.get(key);
  }
  const document = {body:{dataset:{login:'required'}}};
  const window = {location:{reload:() => events.push('reload')}, scrollTo(){},
    dispatchEvent: event => events.push(event.type)};
  const request = async (route, data) => {
    calls.push([route, data]);
    const response = responses[route];
    if (response instanceof Error) throw response;
    if (!response) throw Error('Unexpected call to ' + route);
    return typeof response === 'function' ? response(data) : response;
  };
  runInNewContext(code + '\nstartSoundwaveLogin(options);', {
    window, document, $, Event, catalogConfigured:false, account:{}, view:{},
    localStorage:{getItem:() => returning ? '1' : null, setItem(){}},
    options:{request, errors:{soundcloud_mismatch:'Профили не совпадают', invalid_username:'invalid_username',
      password_mismatch:'password_mismatch'}, inviteOnly:false,
      onUser:value => events.push(value.id)},
    api: request, setTimeout(fn){ tasks.add(fn); return fn; }, clearTimeout(fn){tasks.delete(fn);},
    showOverview:() => events.push('catalog'), stopPlayback:() => events.push('stop'),
    setWaveProfile:value => events.push(value), renderProfile(){}, coverUrl:() => '',
  });
  await tick();
  return {
    $, tasks, events, calls, access:window.soundwaveAccess, mode:() => document.body.dataset.login,
    async send() {
      $('#welcome-email').value = email;
      $('#welcome-form').onsubmit({preventDefault(){}});
      await tick();
    },
    async sign(username = 'listener', otp = '001234') {
      $('#welcome-name').value = username;
      $('#welcome-code').value = otp;
      $('#welcome-password').value = 'test-password';
      $('#welcome-form').onsubmit({preventDefault(){}});
      await tick();
    },
    async poll() {
      assert.equal(tasks.size, 1);
      const [fn] = tasks;
      tasks.delete(fn);
      await fn();
    },
  };
}

test('first run requires verified email, nickname, password and a separately confirmed SoundCloud link', async () => {
  const responses = {me:{user:null}, 'registration-code':sent, register:{user:member}, '/api/status':disconnected,
    '/api/login':{pending:true, authorization_url:'https://example.test/'},
    '/api/profile':profile, link:{user:linked}};
  const s = await screen(responses);
  assert.equal(s.$('#welcome-submit').textContent, 'Получить код');
  assert.equal(s.$('#welcome-invite').disabled, true);
  assert.deepEqual(s.calls.map(([route]) => route), ['me']);
  await s.send();
  assert.deepEqual({...s.calls[1][1]}, {email});
  assert.equal(s.$('#welcome-submit').textContent, 'Создать аккаунт');
  assert.equal(s.$('#welcome-resend').disabled, true);
  assert.equal(s.mode(),'required');
  await s.sign();
  assert.deepEqual({...s.calls[2][1]}, {email,code:'001234',challenge:sent.challenge,
    username:'listener',password:'test-password'});
  assert.equal(s.$('#welcome-password').value, '');
  assert.equal(s.$('#welcome-action').textContent, 'Войти в SoundCloud');
  assert.equal(s.tasks.size, 0);
  await s.$('#welcome-action').onclick();
  assert.deepEqual(s.events, []);
  assert.equal(s.mode(), 'required');
  responses['/api/status'] = connected;
  await s.poll();
  assert.deepEqual(s.calls.map(([route]) => route), ['me','registration-code','register','/api/status',
    '/api/login','/api/status','/api/profile','link']);
  assert.deepEqual(s.events, ['one',profile.waveScope,'catalog','soundwave-ready']);
  assert.equal(s.mode(), 'ready');
  assert.equal(s.tasks.size, 0);
});

test('invalid length, malformed codes and a taken nickname keep the code form open', async () => {
  const s = await screen({me:{user:null}, 'registration-code':sent, register:problem('username_taken')});
  await s.send();
  await s.sign('abc');
  await s.sign('a'.repeat(33));
  for (const name of ['Тест', 'Aвcd', 'Test1', 'Test_', 'With.Dot', 'With-Dash', ' Nick', 'Nick ', 'Nïck']) {
    await s.sign(name);
    assert.equal(s.$('#welcome-error').textContent, 'invalid_username');
    assert.equal(s.$('#welcome-code').value, '001234');
  }
  await s.sign('user','12345');
  assert.equal(s.calls.length,2);
  await s.sign();
  assert.equal(s.$('#welcome-error').textContent, 'username_taken');
  assert.equal(s.$('#welcome-name').readOnly, false);
  assert.equal(s.mode(), 'required');
  s.$('#welcome-edit').onclick();
  assert.equal(s.$('#welcome-password').value, '');
  assert.equal(s.$('#welcome-code').value, '');
  assert.equal(s.tasks.size, 0);
  s.$('#welcome-switch').onclick();
  assert.equal(s.$('#welcome-password').autocomplete, 'current-password');
});

test('wrong code stays locked, mail failure never creates a user, retry allows correct input', async () => {
  const responses = {me:{user:null}, 'registration-code':problem('mail_unavailable'),
    register:problem('invalid_code'), '/api/status':disconnected};
  const s = await screen(responses);
  await s.send();
  assert.equal(s.$('#welcome-error').textContent, 'mail_unavailable');
  assert.equal(s.$('#welcome-code').disabled,true);
  responses['registration-code'] = sent;
  await s.send();
  await s.sign('AbCd');
  assert.equal(s.$('#welcome-code').value,'');
  assert.deepEqual(s.events, []);
  responses.register = {user:member};
  await s.sign('x'.repeat(32));
  assert.equal(s.$('#welcome-action').textContent,'Войти в SoundCloud');
  assert.equal(s.tasks.size,0);
});

test('existing accounts can still use their old nickname, new sign-ins send email', async () => {
  for (const login of [email, 'old']) {
    const s = await screen({me:{user:null},login:{user:member},'/api/status':disconnected},true);
    s.$('#welcome-email').value = login;
    await s.sign();
    assert.deepEqual({...s.calls[1][1]}, {[login === email ? 'email':'username']:login,password:'test-password'});
    assert.equal(s.$('#welcome-action').textContent,'Войти в SoundCloud');
  }
});

test('password recovery requires matching fields, keeps digits including zero and returns to a normal login', async () => {
  const s = await screen({me:{user:null},'password-code':sent,'reset-password':{ok:true},
    login:{user:member},'/api/status':disconnected},true);
  const $ = s.$;
  assert.equal($('#welcome-forgot').hidden,false);
  $('#welcome-email').value=email;
  $('#welcome-password').value='example-old-password';
  $('#welcome-forgot').onclick();
  assert.equal($('#welcome-email').value,email);
  assert.equal($('#welcome-password').value,'');
  assert.equal($('#welcome-password').disabled,true);
  assert.equal($('#welcome-forgot').hidden,true);
  await s.send();
  assert.equal(s.calls[1][0],'password-code');
  assert.deepEqual({...s.calls[1][1]},{email});
  assert.equal($('#welcome-name').disabled,true);
  assert.equal($('#welcome-confirm').disabled,false);
  assert.equal($('#welcome-password').autocomplete,'new-password');
  assert.equal($('#welcome-submit').textContent,'Сменить пароль');
  assert.equal($('#welcome-switch').textContent,'Вернуться ко входу');
  $('#welcome-confirm').value='different-test-password';
  await s.sign();
  assert.equal(s.calls.length,2);
  assert.equal($('#welcome-error').textContent,'password_mismatch');
  $('#welcome-confirm').value='test-password';
  await s.sign();
  assert.equal(s.calls[2][0],'reset-password');
  assert.deepEqual({...s.calls[2][1]},{email,password:'test-password',code:'001234',challenge:sent.challenge});
  assert.equal(s.calls.length,3);
  assert.equal(s.mode(),'required');
  assert.equal(s.tasks.size,0);
  assert.equal($('#welcome-email').value,email);
  for (const field of ['code','password','confirm']) assert.equal($('#welcome-'+field).value,'');
  assert.equal($('#welcome-confirm').disabled,true);
  assert.equal($('#welcome-password').autocomplete,'current-password');
  assert.equal($('#welcome-submit').textContent,'Войти');
  assert.equal($('#welcome-success').hidden,false);
  await s.sign();
  assert.equal(s.calls[3][0],'login');
  assert.equal($('#welcome-action').textContent,'Войти в SoundCloud');
});

test('a failed login after recovery only displays the latest message', async () => {
  const s = await screen({me:{user:null},'password-code':sent,'reset-password':{ok:true},
    login:problem('invalid_credentials')},true);
  const $ = s.$;
  $('#welcome-forgot').onclick();
  await s.send();
  $('#welcome-confirm').value='test-password';
  await s.sign();
  assert.equal($('#welcome-success').hidden,false);
  await s.sign();
  assert.equal($('#welcome-success').hidden,true);
  assert.equal($('#welcome-error').hidden,false);
  assert.equal($('#welcome-password').value,'');
});

test('recovery can switch email or return to sign-in without leaking form values or resending', async () => {
  const s = await screen({me:{user:null},'password-code':sent,'reset-password':problem('invalid_code')});
  const $ = s.$;
  assert.equal($('#welcome-forgot').hidden,true);
  $('#welcome-switch').onclick();
  $('#welcome-email').value='oldusername';
  $('#welcome-forgot').onclick();
  assert.equal($('#welcome-email').value,'');
  await s.send();
  $('#welcome-confirm').value='test-password';
  await s.sign();
  assert.equal($('#welcome-code').value,'');
  assert.equal($('#welcome-error').textContent,'invalid_code');
  $('#welcome-edit').onclick();
  assert.equal($('#welcome-title').textContent,'Восстановить пароль');
  assert.equal($('#welcome-confirm').value,'');
  assert.equal(s.tasks.size,0);
  await s.send();
  $('#welcome-switch').onclick();
  assert.equal($('#welcome-submit').textContent,'Войти');
  assert.equal($('#welcome-forgot').hidden,false);
  assert.equal(s.tasks.size,0);
  assert.deepEqual(s.calls.map(([r])=>r),['me','password-code','reset-password','password-code']);
});

test('cancelling OAuth clears the timer, then account switching returns to sign-in', async () => {
  const s = await screen({me:{user:member}, '/api/status':disconnected,
    '/api/login':{pending:true}, '/api/cancel-login':{}, logout:{}});
  await s.$('#welcome-action').onclick();
  assert.equal(s.tasks.size, 1);
  await s.$('#welcome-cancel').onclick();
  assert.equal(s.tasks.size, 0);
  await s.$('#welcome-logout').onclick();
  assert.equal(s.$('#welcome-submit').textContent, 'Войти');
  assert.equal(s.$('#welcome-identity').hidden, true);
  assert.equal(s.mode(), 'required');
  assert.deepEqual(s.events, []);
});

test('a matching existing session opens the player once and does not poll in the background', async () => {
  const responses = {me:{user:linked}, '/api/status':connected, '/api/profile':profile};
  const s = await screen(responses);
  assert.equal(s.access.ready, true);
  assert.equal(s.access.username, member.username);
  assert.deepEqual(s.calls.map(([route]) => route), ['me','/api/status','/api/profile']);
  assert.equal(s.tasks.size, 0);
  s.access.recheck();
  s.access.recheck();
  await tick();
  assert.equal(s.calls.length, 4);
  assert.equal(s.access.ready, true);
  responses['/api/status'] = disconnected;
  s.access.recheck();
  await tick();
  assert.equal(s.access.ready, false);
  assert.equal(s.mode(), 'required');
  assert.deepEqual(s.events.slice(-2), ['stop','reload']);
});

test('a different SoundCloud identity cannot unlock or overwrite a linked account', async () => {
  const s = await screen({me:{user:linked}, '/api/status':connected,
    '/api/profile':{username:'other',waveScope:'b'.repeat(64)}});
  assert.equal(s.$('#welcome-action').textContent, 'Сменить SoundCloud');
  assert.equal(s.mode(), 'required');
  assert.equal(s.calls.length, 3);
  assert.deepEqual(s.events, []);
});

test('a stored profile still needs consent, and a late link for another user is rejected', async () => {
  const s = await screen({me:{user:member}, '/api/status':connected, '/api/profile':profile,
    link:{user:{...linked,id:'different'}}});
  assert.equal(s.calls.length, 3);
  assert.equal(s.$('#welcome-action').textContent, 'Привязать профиль');
  await s.$('#welcome-action').onclick();
  assert.equal(s.mode(), 'required');
  assert.equal(s.$('#welcome-error').textContent, 'Профили не совпадают');
  assert.deepEqual(s.events, []);
});

test('offline startup offers a retry, expired credentials return to sign-in', async () => {
  const responses = {me:problem('service_unavailable')};
  const s = await screen(responses, true);
  assert.equal(s.$('#welcome-action').textContent, 'Повторить');
  assert.equal(s.tasks.size, 0);
  responses.me = problem('unauthorized');
  await s.$('#welcome-action').onclick();
  assert.equal(s.$('#welcome-submit').textContent, 'Войти');
  assert.equal(s.mode(), 'required');
  assert.deepEqual(s.events, []);
});
