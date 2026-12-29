import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source=readFileSync(new URL('../src/updates.js',import.meta.url),'utf8');

function fixture() {
  const calls=[], elements=new Map();
  class Control extends EventTarget {
    content='local-test';
    dataset={};
    open=false;
    disabled=false;
    hidden=false;
    textContent='';
    showModal(){this.open=true;}
    close(){this.open=false;this.dispatchEvent(new Event('close'));}
    click(){if(!this.disabled)this.dispatchEvent(new Event('click'));}
  }
  const $=selector=>{
    if(selector==='dialog[open]') return [...elements.values()].find(c=>c.open);
    if(!elements.has(selector)) elements.set(selector,new Control());
    return elements.get(selector);
  };
  const window={ipc:{postMessage(raw){
    const packet=JSON.parse(raw);
    assert.deepEqual(Object.keys(packet).sort(),['token','update']);
    assert.equal(packet.token,'local-test');
    calls.push(packet.update);
  }}};
  runInNewContext(source,{window,$,closeTrackMenu(){}});
  return {calls,$,dialog:$('#update-dialog'),install:$('#update-install'),later:$('#update-later'),
    require:window.soundwaveRequireUpdate,update:window.soundwaveUpdate,
    offer:(version,progress)=>window.soundwaveUpdate({state:'offer',version,bytes:1024*1024,progress})};
}

test('normal offers can still be deferred and only one check is issued',()=>{
  const f=fixture();
  assert.deepEqual(f.calls,['check']);
  assert.equal(f.dialog.open,false);
  f.offer('0.12.21');
  assert.equal(f.dialog.open,true);
  f.later.click();
  assert.equal(f.dialog.open,false);
  assert.deepEqual(f.calls,['check','later']);
});

test('mandatory update has no defer or Escape and only accepts a sufficient native offer',()=>{
  const f=fixture();
  f.require('0.12.10');
  assert(f.dialog.open && f.later.hidden);
  f.later.click();
  assert.equal(f.dialog.dispatchEvent(new Event('cancel',{cancelable:true})),false);
  assert(f.dialog.open);
  f.offer('0.12.9');
  f.install.click();
  assert.deepEqual(f.calls,['check','releases']);
  f.offer('0.12.10');
  f.install.click();
  f.update({state:'progress',progress:47});
  assert.equal(f.$('#update-progress').value,47);
  f.update({state:'error',message:'Сеть недоступна'});
  assert.equal(f.install.disabled,false);
  assert(f.later.hidden);
  f.install.click();
  assert.deepEqual(f.calls,['check','releases','install','install']);
});

test('an older offer or a download already in progress cannot satisfy a later requirement',()=>{
  for (const progress of [null,36]) {
    const f=fixture();
    f.offer('0.12.9',progress);
    f.require('0.12.10');
    f.require('0.12.1');
    assert.equal(f.$('#update-version').textContent,'v0.12.10');
    assert.equal(f.$('#update-size').textContent,'');
    assert(f.$('#update-progress').hidden);
    f.update({state:'progress',progress:66});
    f.update({state:'error',message:'cancelled'});
    f.install.click();
    assert.deepEqual(f.calls,['check','later','releases']);
    assert(f.dialog.open && f.later.hidden);
  }
});

test('a pending dialog is respected and a remote service can never supply an install URL',()=>{
  const f=fixture(), previous=f.$('#other-dialog');
  previous.showModal();
  f.require('https://untrusted.invalid/setup.exe');
  assert.equal(f.dialog.open,false);
  previous.close();
  assert(f.dialog.open);
  assert.equal(f.$('#update-version').textContent,'Новая версия');
  f.install.click();
  assert.deepEqual(f.calls,['check','releases']);
});
