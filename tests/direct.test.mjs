import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';

const source=file=>readFileSync(new URL('../src/'+file,import.meta.url),'utf8');

test('messages are local UI assets outside the sidebar with bounded text-only history',()=>{
  const html=source('player.html'), social=source('social.js'), direct=source('direct.js');
  const native=source('native/runtime.rs');
  assert.match(html,/<form[^>]+id="search"[^>]*>[\s\S]*?id="direct-open"[^>]*hidden>[\s\S]*?<\/form>/);
  assert.match(html,/<\/main>\s*<section id="direct-pane"[^>]+hidden/);
  assert.doesNotMatch(html,/(?:src|href)="\/direct\.(?:js|css)"/);
  assert.match(native,/panel!\("direct"\)/);
  assert.ok(native.includes('"../names.js"'));
  const rules=source('native/generated/rules.js');
  for (const key of ['.dm-bubble','.sw-name']) assert.ok(rules.includes(key));
  assert.ok(direct.includes('node.textContent=text'));
  assert.ok(direct.includes("el('span','dm-text',message.text)"));
  assert.doesNotMatch(direct,/\b(innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage|indexedDB|document\.write|eval|setInterval)\b/);
  assert.match(direct,/const maxRows=96/);
  assert.ok(direct.includes('drafts.clear()'));
  assert.match(social,/if \(watching \|\| document.hidden \|\| !user/);
  assert.ok(social.includes('openDirect(person)'));
  // There is no browser script loader. Only pre-bundled panel factories
  // registered by Rust can run. Unknown names must have no network fallback.
  assert.ok(native.includes('__native.panels=Object.create(null)'));
  const loader=source('native/platform.js').split('document.head.append=(...items)=>')[1];
  assert.match(loader,/const panel=n\.panels\?\.\[src\]/);
  assert.doesNotMatch(loader,/\b(fetch|eval|Function|__request)\(/);
});

test('public panels use a fixed script list with or without Trusted Types',async()=>{
  const social=source('social.js');
  const chunk=social.slice(social.indexOf('function panelScript'),social.indexOf('names.bind('));
  for (const trusted of [true,false]) {
    const seen=[];
    const document={
      createElement:()=>({remove(){}}),
      head:{append(asset){seen.push(asset.src||asset.href);asset.onload();}},
    };
    const window=trusted ? {trustedTypes:{createPolicy(name,spec){
      assert.equal(name,'soundwave-panels');
      assert.deepEqual(Object.keys(spec),['createScriptURL']);
      return spec;
    }}} : {};
    const load=runInNewContext(chunk+'\nloadPanelAsset',{window,document});
    await load('script','/direct.js');
    await load('link','/direct.css');
    await assert.rejects(load('script','/unexpected.js'));
    await assert.rejects(load('script','/admin.js'));
    await assert.rejects(load('link','/admin.css'));
    await assert.rejects(load('script','/admin.js?file=unknown'));
    await assert.rejects(load('link','/unlisted.css'));
    assert.deepEqual(seen,['/direct.js','/direct.css']);
  }
});

function editor(options=1) {
  function element(dataset={}) {
    const classes=new Set(),styles=new Map();
    return {
      dataset,styles,classes,hidden:true,isConnected:true,nextElementSibling:{},children:[],
      style:{setProperty:(name,value)=>styles.set(name,value),removeProperty:name=>styles.delete(name)},
      classList:{toggle:(name,on)=>on?classes.add(name):classes.delete(name),remove:name=>classes.delete(name)},
      setAttribute(name,value){this[name]=value;},
      append(child){this.children.push(child);},replaceChildren(){this.children=[];},
    };
  }
  const bank=new Map();
  const $=key=>{if(!bank.has(key)) bank.set(key,element());return bank.get(key);};
  $('#icon-options').dataset.options=String(options);
  $('#discord-dialog').open=false;
  $('meta[name="soundwave-token"]').content='test-window';
  const kinds=['solid','gradient'].map(kind=>element({kind}));
  const modes=['gradient','wave','shine','pulse'].map(motion=>element({motion}));
  const ipc=[],events={},observed=new Set(),storage=new Map(),written=[];
  let intersection,enabled=true,requests=0;
  const document={body:element(),hidden:false,createElement:()=>element(),
    querySelectorAll:query=>query.includes('name-kind')?kinds:modes,
    addEventListener:(name,fn)=>{events[name]=fn;}};
  const window={soundwaveVape:{enabled:()=>enabled},ipc:{postMessage:s=>ipc.push(JSON.parse(s))},
    matchMedia:()=>({matches:false,addEventListener(){}}),addEventListener:document.addEventListener};
  const playerFetch=async url=>{
    requests++;
    assert.equal(url,'/app-icons/list.json');
    return {ok:true,json:async()=>[['classic','Классика'],['test','Тест']]};
  };
  class Observer {
    constructor(fn){intersection=fn;}
    observe(node){observed.add(node);}
    unobserve(node){observed.delete(node);}
  }
  const localStorage={getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)};
  runInNewContext(source('names.js'),{window,document,$,localStorage,playerFetch,queueMicrotask,IntersectionObserver:Observer});
  const names=window.soundwaveNames;
  names.bind(async style=>{written.push(style);return {style};});
  const select=(id,paid,nameStyle)=>{enabled=paid;names.update({id,username:'Listener',nameStyle});};
  return {names,select,$,kinds,modes,ipc,storage,written,events,observed,document,requests:()=>requests,
    intersect:(target,isIntersecting)=>intersection([{target,isIntersecting}])};
}

test('name effects are rendered only for visible names and cleared when membership ends',async()=>{
  const e=editor();
  e.select('one',true);
  assert.equal(e.requests(),0);
  assert.ok(e.$('#icon-options').hidden);
  assert.equal(e.names.changed(),false);
  e.kinds[1].onclick();
  for(const mode of e.modes) {
    mode.onclick();
    await e.names.save();
    assert.equal(e.written.at(-1).mode,mode.dataset.motion);
  }
  const nick=e.$('#profile-name');
  assert.equal(nick.dataset.ink,'pulse');
  assert.ok(e.observed.has(nick));
  e.intersect(nick,true);
  assert.ok(nick.classes.has('nick-running'));
  e.document.hidden=true;
  e.events.visibilitychange();
  assert.ok(e.document.body.classes.has('nick-sleep'));
  e.intersect(nick,false);
  assert.ok(!nick.classes.has('nick-running'));
  e.names.paint(nick,{mode:'gradient',from:'#010101',to:'#ffffff'});
  assert.notEqual(nick.styles.get('--nick-a'),'#010101');
  e.names.paint(nick,{mode:'wave',from:'not a color',to:'#ffffff'});
  assert.equal(nick.dataset.ink,undefined);
  e.select('one',false);
  assert.ok(e.$('#name-options').hidden);
  assert.equal(e.names.current(),null);
  assert.equal(e.observed.size,0);
  assert.equal(e.storage.size,0);
});

test('future bundled icon picker previews, cancels and saves by soundwave ID without file access',async()=>{
  const e=editor(2);
  e.select('one',false);
  assert.equal(e.requests(),0);
  e.select('one',true);
  await tick();
  const grid=e.$('#app-icons');
  assert.equal(grid.children.length,2);
  assert.equal(e.$('#icon-options').hidden,false);
  grid.children[1].onclick();
  assert.deepEqual(e.ipc.at(-1),{icon:'test',token:'test-window'});
  e.names.cancel();
  assert.equal(e.ipc.at(-1).icon,'classic');
  grid.children[1].onclick();
  await e.names.save();
  assert.equal(e.storage.get('soundwave.icon.v1.one'),'test');
  e.select('two',true);
  assert.equal(e.ipc.at(-1).icon,'classic');
  e.select('one',true);
  assert.equal(e.ipc.at(-1).icon,'test');
  e.select('one',false);
  assert.equal(e.ipc.at(-1).icon,'classic');
  assert.ok(e.$('#icon-options').hidden);
});
