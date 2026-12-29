import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = name => readFileSync(new URL('../src/' + name,import.meta.url),'utf8');
const day = 86_400_000;

test('badge has a vector mark and a fixed footprint next to long names', () => {
  const css=source('vape.css');
  assert.match(css,/\.vape-badge\s*\{[^}]*flex:none[^}]*12px\/16px[^}]*height:20px/);
  assert.match(css,/\.sw-name > strong\s*\{[^}]*text-overflow:ellipsis/);
  assert.ok(css.includes("mask:url('/ui/vape-wave.svg')"));
  assert.ok(source('native/generated/assets.rs').includes('"/ui/vape-wave.svg" => include_bytes!("../../assets/player/vape-wave.svg")'));
  assert.match(source('assets/player/vape-wave.svg'),/<svg[^>]*viewBox=/);
});

test('appearance shows the plan badge and About stays last', () => {
  const nav=source('player.html').match(/<nav aria-label="Приложение">([\s\S]*?)<\/nav>/)[1];
  const entries=[...nav.matchAll(/<button[^>]+aria-label="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)];
  assert.deepEqual(entries.map(m=>m[1]),['Общее','Оформление','Аудио','Интеграции','Перенос плейлистов','Прокси','Сеансы','О приложении']);
  assert.match(entries[1][2],/<span class="vape-badge" aria-hidden="true">вейп<\/span>/);
  assert.doesNotMatch(entries[1][2],/data-my-vape/);
  assert.ok(source('settings.js').includes("button.getAttribute('aria-label')"));
});

test('public builds omit the owner tools even when a user record contains a role', () => {
  for(const f of ['player.html','social.js','native/runtime.rs','native/generated/rules.js']) {
    assert.doesNotMatch(source(f), /admin-open|admin-dialog|admin\.(?:js|css)|createSoundwaveAdmin|owner-panel|\.admin-user/);
  }
});

function fixture() {
  const nodes = new Map(), storage = new Map(), timers = new Map(), events = [];
  const element = () => ({dataset:{},hidden:true,setAttribute(k,v) {this[k]=v;}});
  const $ = name => { if (!nodes.has(name)) nodes.set(name,element()); return nodes.get(name); };
  const options = ['classic','iris','lagoon','sunset'].map(palette => ({...element(),dataset:{palette}}));
  const styles = ['classic','panel','edge','steps'].map(progress=>({...element(),dataset:{progress}}));
  $('#dock-fill').style={};
  Object.assign($('#seek'),{valueAsNumber:15,max:'60'});
  const badges = [element(),element()];
  const body = element();
  const window = {addEventListener(name,fn) {this[name]=fn;},dispatchEvent(e) {events.push(e.type);}};
  let clientTime = 5000;
  const serverTime = Date.now();
  runInNewContext(source('vape.js'), {
    $, window, Event, Date:class extends Date {static now() {return clientTime;}},
    document:{body,querySelectorAll:selector => selector === '#palettes button' ? options :
      selector==='#progress-styles button' ? styles : badges},
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    setTimeout(fn,ms) {
      assert.ok(ms > 0 && ms <= 2_147_483_647);
      timers.set(fn,clientTime + ms); return fn;
    },
    clearTimeout(fn) {timers.delete(fn);},
  });
  const profile = (id='alpha',overrides={}) => ({id,vape:{mode:'live',serverTime,
    until:serverTime + day*30,priceRub:199,days:30,...overrides}});
  const advance = ms => {
    const goal = clientTime + ms;
    for (const [fn,when] of timers) {
      if (goal < when) break;
      clientTime = when; timers.delete(fn); fn();
    }
    clientTime = goal;
  };
  return {$, profile, advance, window, storage, badges, body, options, styles, events, timers, themes:window.soundwaveVape};
}

test('dock progress is scoped, previewable, reversible, and uses no extra timers',()=>{
  const {$,profile,styles,themes,body,storage,advance,timers}=fixture();
  const fill=$('#dock-fill').style;
  themes.update({id:'alpha'});
  styles[1].onclick();
  assert.equal(body.dataset.progress,undefined);
  assert.equal(styles[2].disabled,true);
  themes.update(profile());
  styles[1].onclick();
  assert.equal(body.dataset.progress,'panel');
  assert.equal(fill.transform,'scaleX(0.25)');
  themes.progress(15.25,60);
  assert.equal(fill.transitionDuration,'240ms');
  themes.progress(30,60,true);
  assert.equal(fill.transitionDuration,'0s');
  assert.equal(fill.transform,'scaleX(0.5)');
  themes.progress(150,60);
  assert.equal(fill.transform,'scaleX(1)');
  themes.progress(0,0);
  assert.equal(fill.transform,'scaleX(0)');
  themes.save();
  assert.equal(storage.get('soundwave.progress.v1.alpha'),'panel');
  styles[3].onclick();
  assert.equal(themes.changed(),true);
  themes.cancel();
  assert.equal(body.dataset.progress,'panel');
  themes.update(profile('beta'));
  assert.equal(body.dataset.progress,undefined);
  themes.update(profile());
  assert.equal(body.dataset.progress,'panel');
  assert.equal(timers.size,1);
  advance(31*day);
  assert.equal(body.dataset.progress,undefined);
  assert.equal(styles[1].disabled,true);
});

test('lifetime status enables themes without a renewal offer, expiry timer or cross-account carryover', () => {
  const {$,themes,profile,timers,badges,body,options,advance,events}=fixture();
  themes.update(profile());
  assert.equal(timers.size,1);
  themes.update({id:'alpha',vape:{lifetime:true,mode:'off'}});
  assert.equal(themes.lifetime(),true);
  assert.equal(themes.offer().mode,'off');
  assert.equal(timers.size,0);
  assert.equal($('#vape-term').textContent,'Бессрочно');
  assert.doesNotMatch($('#vape-caption').textContent,/9999|₽|продлен/);
  assert.ok(badges.every(el=>!el.hidden));
  options[2].onclick(); themes.save();
  advance(36500*day);
  assert.equal(themes.enabled(),true);
  assert.equal(body.dataset.palette,'lagoon');
  assert.deepEqual(events,[]);
  themes.update({id:'bravo'});
  assert.equal(themes.enabled(),false);
  assert.equal(body.dataset.palette,undefined);
  assert.ok(badges.every(el=>el.hidden));
  themes.update(profile('alpha',{mode:'off',lifetime:true,until:Date.UTC(9999,11,31)}));
  assert.equal(body.dataset.palette,'lagoon');
  assert.equal(timers.size,0);
  themes.update(null);
  assert.equal(themes.enabled(),false);
});

test('server grants control badges and palettes, and preferences are scoped to the account', () => {
  const {themes,profile,storage,badges,body,options,timers}=fixture();
  storage.set('soundwave.palette.v1.alpha','sunset');
  themes.update({id:'alpha'});
  assert.equal(themes.offer().mode,'off');
  assert.equal(timers.size,0);
  options[1].onclick();
  assert.equal(body.dataset.palette,undefined);
  assert.ok(badges.every(el=>el.hidden));
  themes.update(profile());
  assert.ok(badges.every(el=>!el.hidden));
  assert.equal(body.dataset.palette,'sunset');
  options[1].onclick();
  assert.equal(themes.changed(),true);
  themes.cancel();
  assert.equal(body.dataset.palette,'sunset');
  options[2].onclick();
  themes.save();
  assert.equal(themes.changed(),false);
  assert.deepEqual([...storage],[['soundwave.palette.v1.alpha','lagoon']]);
  themes.update(profile('bravo'));
  assert.equal(body.dataset.palette,undefined);
  themes.update(profile());
  assert.equal(body.dataset.palette,'lagoon');
  themes.update(profile('alpha',{until:0}));
  assert.ok(badges.every(el=>el.hidden));
  assert.equal(timers.size,0);
  assert.equal(body.dataset.palette,undefined);
});

test('expiry after 30 days works with clock skew, no short poll and a renewed term', () => {
  const {themes,profile,timers,badges,body,options,advance,events}=fixture();
  const user=profile();
  themes.update(user);
  options[1].onclick(); themes.save();
  assert.equal(timers.size,1);
  advance(28*day);
  assert.equal(body.dataset.palette,'iris');
  assert.equal(timers.size,1);
  user.vape.serverTime += 28*day;
  user.vape.until += 30*day;
  themes.update(user);
  advance(32*day-1);
  assert.equal(themes.activeUntil(),user.vape.until);
  assert.equal(timers.size,1);
  advance(1);
  assert.equal(themes.activeUntil(),0);
  assert.equal(timers.size,0);
  assert.equal(body.dataset.palette,undefined);
  assert.ok(badges.every(el=>el.hidden));
  assert.ok(options.slice(1).every(el=>el.disabled));
  assert.deepEqual(events,['soundwave-vape-expired']);
});

test('invalid, missing, different and outdated offers fail closed, paid time survives cashier downtime', () => {
  const {themes,profile}=fixture();
  for (const data of [{days:31},{priceRub:999},{mode:'other'},{until:'2030'},{serverTime:undefined}]) {
    themes.update(profile('alpha',data));
    assert.equal(themes.enabled(),false);
    assert.equal(themes.offer().mode,'off');
  }
  themes.update(profile('alpha',{mode:'off'}));
  assert.equal(themes.enabled(),true);
  assert.equal(themes.offer().mode,'off');
  themes.update(null);
  assert.equal(themes.enabled(),false);
});

test('bundled styles, theme script and profile labels are present in the native player', () => {
  const html = source('player.html'), native = source('native/runtime.rs');
  assert.equal(html.match(/data-my-vape/g).length,2);
  assert.ok(html.indexOf('src="/vape.js"') < html.indexOf('src="/social.js"'));
  assert.ok(html.indexOf('src="/vape.js"') < html.indexOf('src="/settings.js"'));
  for (const asset of ['vape.js','vape.css']) {
    assert.ok(html.includes('"/' + asset + '"'));
  }
  assert.ok(native.includes('"../vape.js"'));
  assert.ok(source('native/generated/rules.js').includes('.vape-badge'));
  assert.ok(!source('vape.js').includes('setInterval('));
  assert.match(source('player.css'), /#search\s*\{\s*position: sticky;\s*top: 0;/);
  assert.match(source('player.js'), /\$\('#query'\)\.focus\(\{\s*preventScroll:\s*true/);
});
