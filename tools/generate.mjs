/** Build data from the same templates the desktop player uses. No CSS
 * parser, remote content, Node.js or network access at run time. */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import parseSelectors from 'postcss-selector-parser';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
const out='src/native/generated/';
fs.mkdirSync(out,{recursive:true});
const read=f=>fs.readFileSync(f,'utf8');
const write=(f,data)=>fs.writeFileSync(out+f,data);
const q=JSON.stringify;
const worker=read('tools/node_modules/linkedom/worker.js');
const bundled=worker.replace(/^export const /gm,'const ').replace(/^export \{(.*)\};/m,(_,names)=>
  'globalThis.__dom = {'+names.replace(/([\w$]+) as ([\w$]+)/g,'$2: $1')+'};');
if(!bundled.includes('globalThis.__dom'))throw Error('Unsupported DOM package');
write('tree.js','// Bundled linkedom 0.18.15. See THIRD-PARTY.txt\n(function(){\n'+bundled+'\n})();\n');
const deps=JSON.parse(read('tools/package-lock.json')).packages;
const licenses=[];
for(const [folder,pkg] of Object.entries(deps)) {
 if(!folder||folder.includes('postcss')||folder.includes('source-map')||folder.includes('nanoid')) continue;
 const dir='tools/'+folder;
 if(!fs.existsSync(dir))continue;
 const license=fs.readdirSync(dir).find(f=>/^licen[cs]e(\.\w+)?$/i.test(f));
 if(license)licenses.push(folder+' '+pkg.version+'\n'+read(dir+'/'+license));
}
write('THIRD-PARTY.txt',licenses.join('\n\n'));

// Precompile selector tests. Match only rules indexed by the final compound,
// leaving a small set of checks per visible native control.
function compounds(sel) {
 const chunks=[[]],ops=[];
 for(const a of sel.nodes){
  if(a.type==='combinator'){chunks.push([]);ops.push(a.value.trim());}
  else chunks.at(-1).push(a);
 }
 return {chunks,ops};
}
function test(item) {
 const {value:v,type}=item;
 if(type==='universal'||type==='comment')return 'true';
 if(type==='tag')return 'e.t==='+q(v.toLowerCase());
 if(type==='id')return 'e.i==='+q(v);
 if(type==='class')return 'e.c.has('+q(v)+')';
 if(type==='attribute') {
  const prop='e.a['+q(item.attribute)+']';
  if(!item.operator)return prop+'!=null';
  if(item.operator==='=')return prop+'==='+q(v);
  if(['~=','^=','$=','*='].includes(item.operator))return '(('+prop+'||"").'+({'^=':'startsWith','$=':'endsWith','*=':'includes','~=':'includes'})[item.operator]+'('+q(v)+'))';
  throw Error('attribute '+item);
 }
 if(type!=='pseudo')throw Error('selector '+item);
 if(v.startsWith('::'))return 'true';
 if(v===':is'||v===':where'||v===':not')return (v===':not'?'!':'')+'('+item.nodes.map(match).join('||')+')';
 if(v===':has')return 'has(e,'+q(item.nodes.map(s=>s.toString()).join(','))+')';
 if(v===':nth-child') {
   const n=item.nodes[0].toString().trim();
   if(n==='-n+3')return 'e.n<=3'; if(n==='n+3')return 'e.n>=3';
   if(!/^\d+$/.test(n))throw Error(n);
   return 'e.n==='+n;
 }
 return ({':empty':'!e.node.firstChild',':first-child':'e.n===1',':last-child':'!e.node.nextElementSibling',':enabled':'!e.node.disabled',
 ':disabled':'!!e.node.disabled',':checked':'!!e.node.checked',':hover':'e.hover',':active':'e.active',':focus':'e.focus',
 ':focus-visible':'e.keyboard',':focus-within':'e.within',':root':'!e.p',':autofill':'false',':-webkit-autofill':'false',
 ':read-only':'!!e.node.readOnly', ':placeholder-shown':'!e.node.value'})[v]??(()=>{throw Error('pseudo '+v)})();
}
function match(sel) {
 const {chunks,ops}=compounds(sel);
 let condition=chunks[0].map(test).join('&&')||'true';
 for(let i=1;i<chunks.length;i++){
   const prev=condition;
   const fn=({'':'ancestor','>':'parent','+':'prev','~':'sibling'})[ops[i-1]];
   if(!fn)throw Error('operator '+sel);
   condition=(chunks[i].map(test).join('&&')||'true')+'&&'+fn+'(e,e=>'+prev+')';
 }
 return '('+condition+')';
}
function specificity(sel) {
 let n=0;
 for(const x of sel.nodes){
  if(x.type==='pseudo'&&[':is',':not',':has'].includes(x.value))n+=Math.max(...x.nodes.map(specificity));
  else if(x.type==='id')n+=10000;
  else if(x.type==='attribute'||x.type==='class'||x.type==='pseudo'&&!x.value.startsWith('::'))n+=100;
  else if(x.type==='tag'||x.type==='pseudo')n++;
 }
 return n;
}
function indexFor(chunk) {
 const key=chunk.find(n=>n.type==='id')||chunk.find(n=>n.type==='class')||chunk.find(n=>n.type==='tag');
 return key?({id:'#',class:'.',tag:''})[key.type]+key.value:'*';
}
function terminal(chunks) {
 const right=chunks.at(-1), key=indexFor(right);
 if(key!=='*')return key;
 const union=right.find(n=>n.type==='pseudo'&&[':is',':where'].includes(n.value));
 if(!union)return key;
 const keys=union.nodes.map(s=>indexFor(compounds(s).chunks.at(-1)));
 return keys.includes('*')?key:[...new Set(keys)];
}
function requiredAncestor(chunks,ops) {
 for(let i=ops.length-1;i>=0;i--){
  if(ops[i]!=='>'&&ops[i]!=='')break;
  const key=indexFor(chunks[i]);
  if(key.startsWith('.')||key.startsWith('#'))return key;
 }
 return '';
}
function make(files) {
 const lines=[];
 for(const file of files) {
  const root=postcss.parse(read('src/'+file+'.css'));
  root.walkRules(rule=>{
    let media='';
    for(let parent=rule.parent;parent;parent=parent.parent){
      if(parent.name==='keyframes')return;
      if(parent.name==='media')media=parent.params;
    }
    const decls=rule.nodes.filter(x=>x.type==='decl');
    for(const important of [false,true]){
      const pairs=decls.filter(d=>!!d.important===important).map(d=>[d.prop,d.value]);
      if(!pairs.length)continue;
      const parsed=parseSelectors().astSync(rule.selector);
      for(const sel of parsed.nodes){
        const {chunks,ops}=compounds(sel);
        const right=chunks.at(-1);
        const index=terminal(chunks);
        const required=requiredAncestor(chunks,ops);
        const kind=right.find(n=>n.type==='pseudo'&&n.value.startsWith('::'))?.value.slice(2)||'';
        if(kind&&!['before','after'].includes(kind))continue;
        lines.push('add('+q(index)+','+(specificity(sel)+(important?1000000:0))+','+q(media)+','+q(kind)+',e=>'+match(sel)+','+q(pairs)+(required?','+q(required):'')+');');
      }
    }
  });
 }
 return lines.join('\n')+'\n';
}
write('rules.js',make(['player','explore','settings','social','mix','vape','names','links','direct','playlist-import']));
const images=[];
for(const dir of ['player','settings'])for(const name of fs.readdirSync('src/assets/'+dir)){
  if(!name.endsWith('.svg'))continue;
  images.push('        "/'+(dir==='player'?'ui':dir)+'/'+name+'" => include_bytes!("../../assets/'+dir+'/'+name+'").as_slice(),');
}
for(const name of ['soundwave-icon.svg','soundwave-logo.svg','player-vinyl.png','soundcloud-source.png']){
 images.push('        "/'+name+'" => include_bytes!("../../assets/'+name+'").as_slice(),');
}
write('assets.rs','pub fn asset(path: &str) -> Option<&\'static [u8]> {\n    Some(match path {\n'+images.join('\n')+'\n        _ => return None,\n    })\n}\n');
console.log('Native tree, selectors and '+images.length+' assets prepared');
