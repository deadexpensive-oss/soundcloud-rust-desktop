import fs from 'node:fs';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {strict as assert} from 'node:assert';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
const read=f=>fs.readFileSync('src/'+f,'utf8');
const errors=[],requests=[],commands=[],saved=[];
const url=(s,base)=>{try{
 const u=new URL(s,base||undefined);
 return JSON.stringify(Object.fromEntries(['protocol','hostname','pathname','port','search','hash','username','password'].map(k=>[k,u[k]])));
}catch{return 'null'}};
const card=i=>({title:'Полутона '+i,urn:'soundcloud:tracks:'+i,artist:'Ночной трамвай',url:'https://soundcloud.com/test/'+i,duration:154000,access:'playable',playable:true});
const data={tracks:Array.from({length:16},(_,i)=>card(i+1)),playlists:[],users:[],collection:[],next:null};
const template=read('player.html').replace('__SOUNDWAVE_LOGIN__','required').replace('__SOUNDWAVE_COVERS__','routed')
.replace('__SOUNDWAVE_ICON_COUNT__','1').replace('__SOUNDWAVE_INVITE_ONLY__','false').replace('__SOUNDWAVE_VERSION__','0.12.16');
const ctx=vm.createContext({
  atob,__zoom:()=>{},__reload:()=>{},
  __template:template,__saved:'{}',__save:x=>saved.push(x),__clock:()=>performance.now(),__random:n=>randomBytes(n).toString('hex'),
  __ipc:x=>commands.push(JSON.parse(x)),__url:url,__copy:()=>true,__decode:(format,bytes)=>new TextDecoder(format).decode(bytes),
  __fault:e=>{errors.push(e);console.log(String(e).slice(0,250))},
  __request(id,path,method,headers,body){
    requests.push(path);
    let status=200;
    let result=path==='/discord/presence'?{application_id:'123456789012345678'}:
      path==='/api/network'?{selected:{mode:'system'},relay:true}:
      path.startsWith('/api/status')?{connected:false,configured:true}:
      path.startsWith('/api/social/')?(status=401,{error:'unauthorized'}):
      path.startsWith('/api/stream')?{url:'https://media.example.invalid/fixture'}:data;
    queueMicrotask(()=>ctx.__native.reply(id,status,JSON.stringify(result)));
  }
});
const evalJS=(text,name='test')=>vm.runInContext(text,ctx,{filename:name});
for(const f of ['generated/tree','platform','controls','style','input','library','listbox']){
  if(fs.existsSync('src/native/'+f+'.js'))evalJS(read('native/'+f+'.js'),f);
}
ctx.__native.panels={};
for(const name of ['direct','import-formats','import-matches','playlist-import'])ctx.__native.panels['/'+name+'.js']=()=>evalJS(read(name+'.js'),name);
for(const name of ['direct','playlist-import'])ctx.__native.panels['/'+name+'.css']=()=>{};
if(ctx.__native.rules)for(const f of ['rules'])evalJS('((add,has,ancestor,parent,prev,sibling)=>{'+read('native/generated/'+f+'.js')+'})(...__native.rules)',f);
for(const [,file] of template.matchAll(/script defer src="\/(.*?)"/g))evalJS(read(file),file);
evalJS('__native.start()');
async function settle(){await new Promise(r=>setImmediate(r));evalJS('__native.runTimers()');await new Promise(r=>setImmediate(r))}
for(let i=0;i<4;i++)await settle();
const run=s=>evalJS(s);
console.log('Boot',requests.slice(0,7),run("$('#welcome-title').textContent"));
assert.equal(errors.length,0);
function snap(name){
 if(!ctx.__native.snapshot)return;
 const t=performance.now();
 const s=run('__native.snapshot(true)');
 const result=JSON.parse(s);
 console.log('snapshot',name,Math.round(performance.now()-t),s.length,'bytes',ctx.__native.nodes.size,'nodes');
 if(process.env.SW_TEST_OUT)fs.writeFileSync(process.env.SW_TEST_OUT+'/'+name+'.json',s);
 assert.ok(result.root);
}
snap('welcome');
run("window.soundwaveAccess={username:'listener',ready:true,signedIn:true,canCheckProfile:true,unlinkSoundCloud:async()=>{}};account.connected=true;account.checked=true;account.username='listener';catalogConfigured=true;document.body.dataset.login='ready';$('#welcome').hidden=true;document.body.removeAttribute('inert');for(const e of document.querySelectorAll('[inert]'))e.inert=false;showOverview()");
await settle();await settle();snap('home');
run("$('#discord-settings').click()");
await settle();await settle();snap('settings');
run("$('[data-panel=integrations]').click()");
await settle();snap('discord');
assert.ok(run("$('#discord-dialog').open"));
console.log('ok, script errors',errors.length);
assert.equal(errors.length,0);
