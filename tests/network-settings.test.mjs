import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../src/settings.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const limited = {result:'limited', message:'SoundCloud ограничил проверку без входа (429).'};
const error = {result:'error', message:'Нет соединения.'};
const account = {result:'ok', message:'Есть связь.'};

async function panel(mode, ...checks) {
  const calls = [], selections = [], nodes = new Map();
  function $(key) {
    if (!nodes.has(key)) nodes.set(key, {
      dataset:{}, querySelector:$, removeAttribute(){}, setAttribute(){}, scrollIntoView(){},
      click(){ this.onclick(); }
    });
    return nodes.get(key);
  }
  const routes = ['direct','normal','custom','zapret'].map(route => {
    const node = $(route);
    node.dataset.route = route;
    return node;
  });
  const dialog = {open:true, addEventListener(){}, querySelectorAll:() => routes};
  const context = {
    $, dialog, performance, AbortSignal, URL, document:{addEventListener(){}},
    soundwaveAccess:{signedIn:true, canCheckProfile:true},
    routeArtwork:false, preferredCoverHost:'',
    playerFetch: async (url, options) => {
      const selected = options.body && JSON.parse(options.body);
      if (!selected) return Response.json(typeof mode === 'string' ? {selected:{mode},relay:true} : mode);
      selections.push(selected);
      const accountOnly = url === '/api/network/account';
      const checking = accountOnly || url.endsWith('/check');
      calls.push([url === '/api/profile/check' ? 'profile' : accountOnly ? 'account' : checking ? 'check' : 'save', selected.mode]);
      const data = checking ? await checks.shift() : {selected};
      return data instanceof Response ? data : Response.json(data);
    }
  };
  const network = runInNewContext(source + '\nsetupNetworkSettings(dialog, () => {})', context);
  await network.open();
  const check = async () => { $('#network-check').click(); await tick(); };
  const profile = async () => { $('#network-profile-check').click(); await tick(); };
  return {network, check, profile, access:context.soundwaveAccess, calls, selections, $, result:$('#network-result')};
}

test('switching off a local proxy or a relay follows Windows, with no silent relay or leftover port',async()=>{
  for (const mode of ['relay','relaybackup','zapretauto',{selected:{mode:'http',port:1234,account:true},relay:true},
    {selected:{mode:'socks5',port:10808},relay:false}]) {
    const s = await panel(mode, {...account,account});
    s.$('direct').click();
    assert.equal(s.$('#network-target').value,'system');
    assert.equal(s.$('#network-direct').hidden,false);
    assert.equal(s.$('#network-fields').hidden,true);
    await s.check();
    assert.equal(s.network.takeRetry(),false);
    assert.equal(await s.network.save(),true);
    assert.deepEqual(s.selections,[{mode:'system'},{mode:'system'}]);
  }
});

test('explicit direct stays direct, a failed probe can test Windows without saving the draft',async()=>{
  const s = await panel('direct',{...error,account},{...account,account});
  const alternative = s.$('#network-windows-test');
  assert.equal(s.network.changed(),false);
  assert.equal(s.$('#network-target').value,'direct');
  await s.check();
  assert.equal(alternative.hidden,false);
  alternative.click();
  await tick();
  assert.deepEqual(s.calls,[['check','direct'],['check','system']]);
  assert.equal(alternative.hidden,true);
  assert.equal(s.network.changed(),true);
  assert.equal(await s.network.save(),true);
  assert.deepEqual(s.calls.at(-1),['save','system']);
});

test('one recheck after enabling a VPN can resume failed reads once, never on a denial or a quota',async()=>{
  const s = await panel('system',{...account,account},{...limited,account},{...error,account},{...account,account:error});
  assert.equal(s.$('direct').tabIndex,0);
  await s.check();
  assert.equal(s.network.takeRetry(),true);
  assert.equal(s.network.takeRetry(),false);
  for (let i=0;i<3;i++) {
    await s.check();
    assert.equal(s.network.takeRetry(),false);
  }
  assert.deepEqual(s.calls,Array(4).fill(['check','system']));
});

test('a first-time listener can continue signing in after an anonymous rate limit',async()=>{
  const s=await panel('system',{...limited,account});
  s.access.signedIn=s.access.canCheckProfile=false;
  await s.check();
  assert.match(s.result.textContent,/войди в soundwave/);
  assert.equal(s.network.takeRetry(),false);
  assert.deepEqual(s.calls,[['check','system']]);
});

test('a new Zapret selection offers only the built-in catalog route and reports the actual profile path', async () => {
  const s = await panel('system',{...limited,account},{ok:true,backup:true});
  s.$('zapret').click();
  assert.equal(s.$('#network-zapret-row').hidden,false);
  assert.equal(s.$('#network-zapret').checked,true);
  assert.equal(s.$('#network-backup-row').hidden,true);
  await s.check();
  assert.deepEqual(s.selections,[{mode:'zapretauto'}]);
  await s.profile();
  assert.match(s.result.textContent,/резерв soundwave/);
  assert.doesNotMatch(s.result.textContent,/Windows/);
  assert.equal(await s.network.save(),true);
  assert.deepEqual(s.calls,[['check','zapretauto'],['profile','zapretauto'],['save','zapretauto']]);
  assert.equal(s.network.changed(),false);
  s.$('normal').click();
  assert.equal(s.$('#network-zapret-row').hidden,true);
  assert.equal(s.$('#network-backup').checked,false);
});

test('direct-only Zapret stays direct until asked, a draft reserve still needs explicit save',async()=>{
  const s = await panel('zapret',{...error,account},{...limited,account});
  const test = s.$('#network-zapret-test');
  assert.equal(s.$('#network-zapret').checked,false);
  assert.equal(s.network.changed(),false);
  await s.check();
  assert.equal(test.hidden,false);
  test.click();
  await tick();
  assert.equal(test.hidden,true);
  assert.deepEqual(s.calls,[['check','zapret'],['check','zapretauto']]);
  assert.equal(s.network.changed(),true);
  assert.equal(await s.network.save(),true);
  assert.deepEqual(s.calls.at(-1),['save','zapretauto']);
});

test('a saved Zapret reserve stays in the Zapret panel, turning it off invalidates its verification',async()=>{
  const s = await panel('zapretauto',{...limited,account},{...error,account},{result:'ok',account});
  assert.equal(s.$('zapret').tabIndex,0);
  assert.equal(s.$('#network-zapret').checked,true);
  assert.equal(await s.network.save(),false);
  await s.check();
  const backup=s.$('#network-zapret');
  backup.checked=false;
  backup.onchange();
  assert.equal(await s.network.save(),null);
  assert.equal(await s.network.save(),true);
  assert.deepEqual(s.calls,[['check','zapretauto'],['check','zapret'],['check','zapret'],['save','zapret']]);
});

test('no relay in this build means direct Zapret only, even with an experimental gateway',async()=>{
  const s = await panel({selected:{mode:'direct'},relay:false,gateway:'https://gateway.invalid/'}, {...error,account});
  s.$('zapret').click();
  assert.equal(s.$('#network-zapret-row').hidden,true);
  assert.equal(await s.network.save(),null);
  assert.equal(s.$('#network-zapret-test').hidden,true);
  assert.deepEqual(s.calls,[['check','zapret']]);
});

test('a new custom proxy covers both services by default after automatic routes', async () => {
  for (const mode of ['relaybackup','system']) {
    const s = await panel(mode, {...limited,account});
    s.$('custom').click();
    assert.equal(s.$('#network-via-proxy').checked, true);
    await s.check();
    assert.deepEqual(s.selections,[{mode:'http',port:10809,account:true}]);
  }
});

test('a split proxy can repair just the account without hitting SoundCloud again after 429',async()=>{
  for (const mode of ['http','socks5']) {
    const selected={mode,port:7001};
    const s=await panel({selected,relay:true},{...limited,account:{...error,offer:'proxy'}},{account});
    assert.equal(s.$('#network-via-proxy').checked,false);
    await s.check();
    assert.equal(s.$('#network-account-test').hidden,false);
    assert.deepEqual(s.selections,[selected]);
    s.$('#network-account-test').click();
    await tick();
    assert.equal(s.$('#network-account-test').hidden,true);
    assert.equal(s.$('#network-via-proxy').checked,true);
    assert.equal(s.$('#network-account').dataset.result,'ok');
    assert.equal(s.result.dataset.result,'limited');
    assert.deepEqual(s.calls,[['check',mode],['account',mode]]);
    assert.equal(await s.network.save(),true);
    assert.deepEqual(s.selections.at(-1),{...selected,account:true});
  }
});

test('a changed port invalidates account-only repair, and TLS errors never propose alternate routes',async()=>{
  const s=await panel({selected:{mode:'http',port:7001},relay:true},
    {...limited,account:{...error,offer:'proxy'}},{...limited,account:error});
  await s.check();
  const b=s.$('#network-account-test');
  s.$('#network-port').value='7002';
  s.$('#network-port').oninput();
  b.click();
  await tick();
  assert.equal(s.calls.length,1);
  await s.check();
  assert.equal(b.hidden,true);
  assert.equal(s.$('#network-via-proxy').checked,false);
});

test('a SoundCloud proxy can keep the previously working account connection direct', async () => {
  const {check,$,selections,network} = await panel('direct',{...limited,account},{...limited,account});
  $('custom').click();
  await check();
  assert.deepEqual(selections[0],{mode:'http',port:10809});
  assert.equal($('#network-account-row').hidden,false);
  $('#network-via-proxy').checked = true;
  $('#network-via-proxy').onchange();
  assert.equal($('#network-profile-check').hidden,true);
  assert.equal(await network.save(), true);
  assert.deepEqual(selections.slice(1),Array(2).fill({mode:'http',port:10809,account:true}));
  assert.equal(network.changed(),false);
  $('normal').click();
  assert.equal($('#network-account-row').hidden,true);
});

test('checking an authenticated profile is optional and cannot change settings by itself', async () => {
  const {check, profile, calls, $, result, network} = await panel('system',{...limited,account},{ok:true,backup:true});
  $('normal').click();
  await profile();
  assert.equal(calls.length, 0);
  await check();
  assert.match($('#network-account').textContent, /soundwave.*Есть связь/);
  assert.equal($('#network-profile-check').hidden,false);
  assert.match(result.textContent,/Проверь доступ к своему профилю/);
  assert.doesNotMatch(result.textContent,/сохрани/i);
  assert.deepEqual(calls, [['check','relay']]);
  await profile();
  assert.equal(result.dataset.result,'ok');
  assert.match(result.textContent,/Профиль доступен через резерв Windows/);
  assert.equal($('#network-profile-check').hidden,true);
  assert.deepEqual(calls, [['check','relay'],['profile','relay']]);
  assert.equal(await network.save(), true);
  assert.deepEqual(calls.at(-1),['save','relay']);
});

test('the account check is independent, a broken account route prevents a verified save', async () => {
  const {network,calls,$,profile} = await panel('system',{result:'ok',message:'API ответил',account:error});
  $('normal').click();
  assert.equal(await network.save(),null);
  assert.equal($('#network-result').dataset.result,'ok');
  assert.equal($('#network-account').dataset.result,'error');
  assert.equal($('#network-profile-check').hidden,true);
  await profile();
  assert.deepEqual(calls,[['check','relay']]);
});

test('sign-in can recover the account connection even before SoundCloud is reachable', async () => {
  const {network,calls,$,access,profile,result} = await panel('system',{...error,account});
  access.signedIn = access.canCheckProfile = false;
  $('normal').click();
  assert.equal(await network.save(), true);
  assert.match(result.textContent,/Для входа в soundwave/);
  await profile();
  assert.deepEqual(calls,[['check','relay'],['save','relay']]);
});

test('a late authenticated result cannot overwrite another draft or authorize it', async () => {
  let finish;
  const wait = new Promise(resolve => {finish = resolve;});
  const {network,check,calls,$,profile,result} = await panel('system',{...limited,account},wait,{...error,account});
  $('normal').click();
  await check();
  await profile();
  await profile();
  assert.equal(await network.save(),null);
  $('custom').click();
  finish({ok:true});
  await tick();
  assert.equal(result.textContent,'');
  assert.equal($('#network-profile-check').hidden,true);
  assert.equal(await network.save(),null);
  assert.deepEqual(calls,[['check','relay'],['profile','relay'],['check','http']]);
});

test('profile errors never imply a successful login or revoke the saved session', async () => {
  for (const status of [401,409,429,502,504]) {
    const {check,calls,$,profile,result} = await panel('relay',{...limited,account},
      Response.json({error:'Профиль недоступен',retryAfter:15},{status}));
    await check();
    await profile();
    assert.equal(result.dataset.result, status === 429 ? 'limited' : 'error');
    assert.match(result.textContent,/Профиль недоступен/);
    if (status===429) assert.match(result.textContent,/Повтори через 15 с/);
    assert.equal($('#network-account').dataset.result,'ok');
    assert.deepEqual(calls,[['check','relay'],['profile','relay']]);
  }
});

test('the current setting does not tell a listener to save it again', async () => {
  const {check, calls, result, network} = await panel('relaybackup', limited);
  await check();
  assert.equal(result.dataset.result, 'limited');
  assert.match(result.textContent, /429/);
  assert.doesNotMatch(result.textContent, /сохрани/i);
  assert.equal(await network.save(), false);
  assert.deepEqual(calls, [['check','relaybackup']]);
});

test('one successful probe is enough, Windows fallback requires explicit selection', async () => {
  const {check, calls, $, network, result} = await panel('system', limited, limited);
  $('normal').click();
  await check();
  assert.match(result.textContent, /Сохрани режим/);
  const backup = $('#network-backup');
  backup.checked = true;
  backup.onchange();
  assert.equal(result.textContent, '');
  assert.equal(await network.save(), true);
  assert.deepEqual(calls, [['check','relay'],['check','relaybackup'],['save','relaybackup']]);
});

test('a later failure invalidates a successful check and prevents saving', async () => {
  const {check, calls, $, network, result} = await panel('system', limited, error, error);
  $('normal').click();
  await check();
  await check();
  assert.equal(result.dataset.result, 'error');
  assert.equal(await network.save(), null);
  assert.deepEqual(calls, Array(3).fill(['check','relay']));
});

test('a delayed probe cannot save a different selection or overwrite its result', async () => {
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const {check, calls, $, network, result} = await panel('system', wait, error);
  $('normal').click();
  await check();
  assert.equal(await network.save(), null);
  const backup = $('#network-backup');
  backup.checked = true;
  backup.onchange();
  finish(limited);
  await tick();
  assert.equal(result.textContent, '');
  assert.equal(await network.save(), null);
  assert.deepEqual(calls,[['check','relay'], ['check','relaybackup']]);
});

test('a relay timeout can test Windows backup by explicit request without silently saving it',async()=>{
  const s = await panel('relay',{...error,account,offerBackup:true},{...account,account});
  const alternative = s.$('#network-windows-test');
  await s.check();
  assert.equal(alternative.hidden,false);
  assert.match(alternative.textContent,/резервом Windows/);
  assert.equal(s.network.changed(),false);
  assert.deepEqual(s.calls,[['check','relay']]);
  alternative.click();
  await tick();
  assert.equal(s.network.changed(),true);
  assert.deepEqual(s.calls,[['check','relay'],['check','relaybackup']]);
  assert.equal(await s.network.save(),true);
  assert.deepEqual(s.calls.at(-1),['save','relaybackup']);
  const denied=await panel('relay',{...error,account},{...limited,account});
  for(let i=0;i<2;++i){
    await denied.check();
    assert.equal(denied.$('#network-windows-test').hidden,true);
    assert.equal(denied.network.changed(),false);
  }
});
