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
  const document = Object.assign(new EventTarget(), {body:{dataset:{login:'required'}},hidden:false});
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
    window, document, $, Event, catalogConfigured:false, routeArtwork:false, preferredCoverHost:'', account:{}, view:{},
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
    $, tasks, events, calls, document, access:window.soundwaveAccess, mode:() => document.body.dataset.login,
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

test('a saved split proxy can repair a timed-out account only after explicit, successful health check',async()=>{
  for (const result of ['ok','error','limited']) {
    let selected={mode:'http',port:10809};
    const s=await screen({
      me:()=>{if(!selected.account) throw problem('service_timeout');return {user:linked};},
      '/api/network':opts=>{if(opts.method==='POST') selected=JSON.parse(opts.body); return {selected};},
      '/api/network/account':opts=>{
        assert.deepEqual(JSON.parse(opts.body),{mode:'http',port:10809,account:true});
        return {account:{result}};
      },
      '/api/status':connected, '/api/profile':profile,
    });
    assert.match(s.$('#welcome-action').textContent,/через прокси/);
    assert.deepEqual(s.calls.map(([r])=>r),['me','/api/network']);
    await s.$('#welcome-action').onclick();
    assert.equal(!!selected.account,result==='ok');
    assert.equal(s.access.ready,result==='ok');
    assert.equal(s.calls.filter(([r])=>r==='me').length,result==='ok'?2:1);
    assert.equal(s.calls.some(([r])=>r==='login'),false);
  }
});

test('unlinking from settings resets the session only after the service accepts',async()=>{
  const data={me:{user:linked},'/api/status':connected,'/api/profile':profile,unlink:problem('offline')};
  const s=await screen(data);
  assert.equal(s.access.ready,true);
  await assert.rejects(s.access.unlinkSoundCloud(),{code:'offline'});
  assert.equal(s.access.ready,true);
  assert.equal(s.events.includes('reload'),false);
  data.unlink={user:member};
  await s.access.unlinkSoundCloud();
  assert.deepEqual(s.events.slice(-2),['stop','reload']);
  await s.access.unlinkSoundCloud();
  assert.equal(s.calls.filter(([route])=>route==='unlink').length,2);
});

function unavailable(status = 451) {
  return {me:{user:linked}, '/api/status':connected,
    '/api/profile':Object.assign(Error('catalog'), {status}),
    '/api/network':options => options.method === 'POST'
      ? {selected:JSON.parse(options.body)} : {selected:{mode:'direct'},relay:true},
    '/api/profile/relay':profile};
}

test('on a formerly direct route, a configured Windows proxy is offered before the relay and only saved for a matching account',async()=>{
  for (const outcome of [profile,{...profile,waveScope:'b'.repeat(64)},Object.assign(Error('no Windows'),{status:504})]) {
    const s=await screen({...unavailable(504),'/api/profile/windows':outcome,
      '/api/network':opts=>opts.method === 'POST' ? {selected:JSON.parse(opts.body)}
        : {selected:{mode:'direct'},relay:true,windowsProxy:true}});
    assert.equal(s.$('#welcome-action').textContent,'Проверить и включить авто');
    assert.equal(s.calls.some(([r])=>r.includes('/profile/')),false);
    await s.$('#welcome-action').onclick();
    assert.equal(s.calls.filter(([r])=>r==='/api/profile/windows').length,1);
    assert.equal(s.calls.some(([r])=>r==='/api/profile/relay'),false);
    const writes=s.calls.filter(([r,opts])=>r==='/api/network' && opts.method==='POST');
    assert.equal(writes.length,outcome===profile?1:0);
    if (outcome===profile) {
      assert.deepEqual(JSON.parse(writes[0][1].body),{mode:'system'});
      assert.equal(s.mode(),'ready');
    } else assert.equal(s.mode(),'required');
  }
});

test('a blocked profile offers a one-shot relay check and saves the route only after success', async () => {
  const s = await screen(unavailable());
  assert.equal(s.mode(),'required');
  assert.equal(s.$('#welcome-action').textContent, 'Подключиться через soundwave');
  assert.equal(s.$('#welcome-retry').hidden, false);
  assert.deepEqual(s.calls.map(([r])=>r), ['me','/api/status','/api/profile','/api/network']);
  await s.$('#welcome-action').onclick();
  assert.deepEqual(s.calls.slice(-3).map(([r])=>r), ['/api/status','/api/profile/relay','/api/network']);
  assert.equal(s.calls.at(-2)[1].method,'POST');
  assert.deepEqual(JSON.parse(s.calls.at(-1)[1].body), {mode:'relay'});
  assert.equal(s.mode(),'ready');
  assert.deepEqual(s.events,['one',profile.waveScope,'catalog','soundwave-ready']);
});

test('a listener with direct-only Zapret can recover without switching modes or saving the wrong profile', async () => {
  for (const outcome of [profile,{...profile,waveScope:'b'.repeat(64)},Object.assign(Error('offline'),{status:504})]) {
    const s = await screen({...unavailable(451),'/api/profile/relay':outcome,
      '/api/network':options=>options.method==='POST' ? {selected:JSON.parse(options.body)} : {relay:true,selected:{mode:'zapret'}}});
    assert.equal(s.$('#welcome-action').textContent,'Проверить и включить резерв');
    assert.match(s.$('#welcome-text').textContent,/403/);
    assert.equal(s.calls.some(([key])=>key==='/api/profile/relay'),false);
    await s.$('#welcome-action').onclick();
    const saves = s.calls.filter(([key,options])=>key==='/api/network'&&options.method==='POST');
    assert.equal(s.calls.filter(([key])=>key==='/api/profile/relay').length,1);
    assert.equal(saves.length,outcome===profile ? 1 : 0);
    if (outcome===profile) assert.deepEqual(JSON.parse(saves[0][1].body),{mode:'zapretauto'});
    assert.equal(s.mode(),outcome===profile ? 'ready' : 'required');
  }
});

test('already enabled Zapret fallback never loops into a second switch',async()=>{
  for (const status of [451,504,429]) {
    const s = await screen({...unavailable(status),'/api/network':{relay:true,selected:{mode:'zapretauto'}}});
    assert.equal(s.$('#welcome-action').textContent,'Повторить');
    assert.equal(s.calls.some(([key])=>key==='/api/profile/relay'),false);
    assert.equal(s.tasks.size,0);
  }
});

test('timeouts, mismatched profiles and expired sessions cannot commit the relay selection', async () => {
  for (const result of [{...profile,waveScope:'b'.repeat(64)}, {}, ...[401,504].map(status => Object.assign(Error('test'),{status}))]) {
    const s = await screen({...unavailable(504),'/api/profile/relay':result});
    await s.$('#welcome-action').onclick();
    assert.equal(s.mode(),'required');
    assert.equal(s.calls.some(([r,data])=>r==='link'||r==='/api/network' && data.method==='POST'),false);
    assert.deepEqual(s.events,[]);
  }
});

test('retry and manual settings can recheck via the current route without extra requests', async () => {
  for (const retry of [true,false]) {
    const responses = unavailable();
    const s = await screen(responses);
    responses['/api/profile'] = profile;
    if (retry) await s.$('#welcome-retry').onclick();
    else await s.access.networkChanged();
    assert.equal(s.mode(),'ready');
    const calls = s.calls.length;
    await s.access.networkChanged();
    assert.equal(s.calls.length,calls);
    assert.deepEqual(s.calls.slice(-2).map(([r])=>r),['/api/status','/api/profile']);
  }
});

test('limits without a usable reset time and a preselected relay do not change route or start a timer', async () => {
  for (const status of [429,451]) {
    const s = await screen({...unavailable(status), '/api/network':{selected:{mode:'relay'},relay:true}});
    assert.equal(s.mode(),'required');
    assert.equal(s.$('#welcome-action').textContent,'Повторить');
    assert.equal(s.$('#welcome-retry').hidden,true);
    assert.equal(s.tasks.size,0);
    assert.equal(s.calls.length,status===429?3:4);
  }
});

test('one bounded retry of the real profile never changes route and never posts link', async () => {
  const limited = Object.assign(Error('limited'), {status:429,retryAfter:5});
  for (const outcome of [limited,profile]) {
    const responses = {me:{user:linked}, '/api/status':connected, '/api/profile':limited};
    const s = await screen(responses);
    assert.match(s.$('#welcome-text').textContent,/через 5 с/);
    assert.equal(s.$('#welcome-network').hidden,false);
    assert.equal(s.access.canCheckProfile,false);
    responses['/api/profile'] = outcome;
    await s.poll();
    assert.equal(s.tasks.size,0);
    assert.equal(s.mode(),outcome===profile ? 'ready' : 'required');
    assert.deepEqual(s.calls.map(([route])=>route),['me','/api/status','/api/profile','/api/status','/api/profile']);
    assert.equal(s.access.canCheckProfile,true);
  }
});

test('a backgrounded login waits for visibility, and logout cancels that retry', async () => {
  for (const logout of [false,true]) {
    const responses = {me:{user:linked},'/api/status':connected,logout:{},
      '/api/profile':Object.assign(Error('limited'), {status:429,retryAfter:2})};
    const s = await screen(responses);
    s.document.hidden = true;
    await s.poll();
    assert.equal(s.calls.length,3);
    if (logout) await s.$('#welcome-logout').onclick();
    responses['/api/profile'] = profile;
    s.document.hidden = false;
    s.document.dispatchEvent(new Event('visibilitychange'));
    await tick();
    s.document.dispatchEvent(new Event('visibilitychange'));
    await tick();
    assert.equal(s.calls.filter(([key])=>key==='/api/profile').length,logout ? 1 : 2);
    assert.equal(s.mode(),logout ? 'required' : 'ready');
    assert.equal(s.tasks.size,0);
  }
});

test('a later network save retries the failed read but never the form or link', async () => {
  const replies = {me:problem('service_unavailable'),'/api/network':{selected:{mode:'system'}},
    '/api/status':connected,'/api/profile':profile};
  const s = await screen(replies);
  assert.equal(s.$('#welcome-network').hidden,false);
  assert.equal(s.access.signedIn,false);
  replies.me = {user:null};
  await s.access.networkChanged();
  s.$('#welcome-email').value = email;
  s.$('#welcome-password').value = 'typed-but-not-sent';
  await s.access.networkChanged();
  assert.equal(s.$('#welcome-email').value,email);
  assert.equal(s.$('#welcome-password').value,'typed-but-not-sent');
  assert.deepEqual(s.calls.map(([key])=>key),['me','/api/network','me']);
  assert.equal(s.calls[1][1].method,undefined);

  const current = {me:{user:member},'/api/status':disconnected,
    '/api/login':{pending:true,authorization_url:'https://example.test/'},
    '/api/profile':Object.assign(Error('offline'), {status:502})};
  const link = await screen(current);
  await link.$('#welcome-action').onclick();
  current['/api/status'] = connected;
  await link.poll();
  assert.equal(link.access.canCheckProfile,true);
  current['/api/profile'] = profile;
  await link.access.networkChanged();
  assert.equal(link.$('#welcome-action').textContent,'Привязать профиль');
  assert.equal(link.calls.some(([key])=>key==='link'),false);
});

test('a refused or ambiguous upstream link does not claim the user has the wrong account', async () => {
  for (const code of ['invalid_soundcloud_token','soundcloud_refused','soundcloud_unavailable','soundcloud_limited']) {
    const s = await screen({me:{user:member}, '/api/status':connected, '/api/profile':profile,link:problem(code)});
    await s.$('#welcome-action').onclick();
    assert.notEqual(s.$('#welcome-title').textContent,'Другой профиль SoundCloud');
    assert.equal(s.mode(),'required');
    assert.equal(s.calls.filter(([key])=>key==='link').length,1);
    assert.equal(s.calls.some(([key])=>key==='/api/disconnect'),false);
    assert.equal(s.tasks.size,0);
  }
});

test('a relay outage offers the Windows reserve only by consent and only for a matching profile',async()=>{
  const failure = Object.assign(Error('no connection'),{status:504});
  for(const outcome of [profile,failure,{...profile,waveScope:'b'.repeat(64)}]){
    const s = await screen({...unavailable(504),'/api/profile/windows':outcome,
      '/api/network':options=>options.method==='POST' ? {selected:JSON.parse(options.body)} : {relay:true,selected:{mode:'relay'}}});
    assert.equal(s.$('#welcome-action').textContent,'Проверить и включить резерв');
    assert.equal(s.calls.filter(([key])=>key==='/api/profile/windows').length,0);
    await s.$('#welcome-action').onclick();
    assert.equal(s.calls.filter(([key])=>key==='/api/profile/windows').length,1);
    const saves=s.calls.filter(([key,data])=>key==='/api/network'&&data.method==='POST');
    if(outcome===profile){
      assert.equal(s.mode(),'ready');
      assert.equal(saves.length,1);
      assert.deepEqual(JSON.parse(saves[0][1].body),{mode:'relaybackup'});
    }else{
      assert.equal(s.mode(),'required');
      assert.equal(saves.length,0);
    }
  }
});

test('a selected Windows backup is never tried repeatedly by the welcome page',async()=>{
  const s = await screen({...unavailable(504),'/api/network':{selected:{mode:'relaybackup'},relay:true}});
  assert.equal(s.$('#welcome-action').textContent,'Повторить');
  assert.equal(s.tasks.size,0);
  assert.equal(s.calls.some(([key])=>key==='/api/profile/windows'),false);
});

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
