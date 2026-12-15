const test=require('node:test'),assert=require('node:assert/strict');
const recovery=require('../src/ocr-recovery.js');
const filled=(n,seed=7)=>{const a=new Uint8Array(n);let x=seed;for(let i=0;i<n;i++){x=(Math.imul(x,1664525)+1013904223)>>>0;a[i]=x>>>24;}return a;};
const same=(a,b)=>a.byteLength===b.byteLength&&a.every((v,i)=>v===b[i]);

test('small files are identified by every byte',()=>{
  const bytes=filled(5<<20);assert.equal(recovery.identityBytes(bytes),bytes);
});

test('large files are identified by length, both ends and spread samples, without copying them whole',()=>{
  const bytes=filled(64<<20),id=recovery.identityBytes(bytes);
  assert.ok(id.byteLength<bytes.byteLength/6,'identity uses '+id.byteLength+' bytes');
  assert.ok(same(id,recovery.identityBytes(bytes.slice())),'same file, same identity');
  for(const at of [0,(1<<20)+5,(32<<20)+100,bytes.byteLength-1]){
    const changed=bytes.slice();changed[at]^=1;
    assert.ok(!same(id,recovery.identityBytes(changed)),'a change at '+at+' is noticed');
  }
  const longer=new Uint8Array(bytes.byteLength+1);longer.set(bytes);
  assert.ok(!same(id,recovery.identityBytes(longer)),'a different length is noticed');
});

test('without IndexedDB or WebCrypto the module stays off instead of failing',async()=>{
  assert.equal(recovery.available(),!!globalThis.indexedDB&&!!globalThis.crypto?.subtle);
  if(recovery.available())return;
  assert.equal(await recovery.fileDigest({kind:'pdf',libBytes:filled(10)}),null);
  assert.equal(await recovery.get('x'),null);assert.equal(await recovery.put('x','f',{text:'a'}),false);assert.equal(await recovery.countFor(['f']),0);
});
