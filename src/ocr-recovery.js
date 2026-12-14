/* Crash recovery for OCR. Completed pages are kept in this browser's IndexedDB
 * so a closed or crashed tab can resume a long batch without recognizing them
 * again. Nothing is sent anywhere. Records expire after RETAIN_DAYS, masked
 * pages are never stored, and the user can turn this off or clear it.
 * Keys are SHA-256 digests of (source file digest, page, engine, settings), so
 * the same file opened again matches and any edited page does not. */
(function(root){
  'use strict';
  const DB_NAME='pdfstudio-recovery',STORE='ocr',VERSION=1,RETAIN_DAYS=7,MAX_RECORDS=5000,PREF='pdfstudio-ocr-keep-v1';
  const DAY=86400000;
  // Session-only fields are rebuilt from the page being resumed.
  const SESSION_FIELDS=new Set(['uid','key','page','privacyKey']);
  let opening=null,purged=false;
  const digests=new WeakMap();

  function enabled(){try{return root.localStorage?.getItem(PREF)!=='off';}catch(_){return true;}}
  function setEnabled(on){try{root.localStorage?.setItem(PREF,on?'on':'off');}catch(_){}}
  function available(){return !!root.indexedDB&&!!root.crypto?.subtle;}

  function request(req){return new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
  function done(tx){return new Promise((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(tx.error||new Error('recovery transaction failed'));});}
  function open(){
    if(!available())return Promise.resolve(null);
    opening??=new Promise(resolve=>{
      let req;
      try{req=root.indexedDB.open(DB_NAME,VERSION);}catch(_){resolve(null);return;}
      req.onupgradeneeded=()=>{const store=req.result.createObjectStore(STORE,{keyPath:'id'});store.createIndex('file','file');store.createIndex('savedAt','savedAt');};
      req.onsuccess=()=>{const db=req.result;db.onversionchange=()=>{db.close();opening=null;};resolve(db);};
      // Private windows and blocked storage simply run without recovery.
      req.onerror=req.onblocked=()=>resolve(null);
    });
    // Housekeeping runs alongside; reading kept pages never waits for it.
    return opening.then(db=>{if(db&&!purged){purged=true;purge(db).catch(()=>{});}return db;});
  }
  async function sha256(data){
    const digest=await root.crypto.subtle.digest('SHA-256',typeof data==='string'?new TextEncoder().encode(data):data);
    return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  }
  // WebCrypto copies its whole input, and a long scan can be hundreds of MB at
  // the moment memory is tightest. Large files are identified by their length,
  // both ends (header, trailer, /ID, incremental updates) and a 64KB sample of
  // every 512KB, about one eighth of the bytes.
  const WHOLE=8<<20,EDGE=1<<20,STRIDE=512<<10,SAMPLE=64<<10;
  function identityBytes(bytes){
    if(bytes.byteLength<=WHOLE)return bytes;
    const parts=[bytes.subarray(0,EDGE)];
    for(let at=EDGE;at<bytes.byteLength-EDGE;at+=STRIDE)parts.push(bytes.subarray(at,Math.min(at+SAMPLE,bytes.byteLength-EDGE)));
    parts.push(bytes.subarray(bytes.byteLength-EDGE));
    const out=new Uint8Array(8+parts.reduce((sum,part)=>sum+part.byteLength,0));
    new DataView(out.buffer).setFloat64(0,bytes.byteLength);let offset=8;
    for(const part of parts){out.set(part,offset);offset+=part.byteLength;}
    return out;
  }
  /** Identity of a loaded source document's original bytes, computed once per document. */
  function fileDigest(doc){
    if(!doc||doc.kind==='blank'||!(doc.libBytes instanceof Uint8Array)||!available())return Promise.resolve(null);
    if(!digests.has(doc))digests.set(doc,Promise.resolve().then(()=>sha256(identityBytes(doc.libBytes))).catch(()=>null));
    return digests.get(doc);
  }
  async function recordId(file,parts){return file?sha256(JSON.stringify(['ocr-recovery-v1',file,parts])):null;}

  async function purge(db){
    const tx=db.transaction(STORE,'readwrite'),index=tx.objectStore(STORE).index('savedAt'),cutoff=Date.now()-RETAIN_DAYS*DAY;
    let total=await request(tx.objectStore(STORE).count()),cursor=await request(index.openCursor());
    // Oldest first: drop expired records, then anything beyond the size budget.
    while(cursor&&(cursor.value.savedAt<cutoff||total>MAX_RECORDS)){cursor.delete();total--;cursor.continue();cursor=await request(cursor.request);}
    await done(tx);
  }
  async function get(id){
    if(!id||!enabled())return null;
    try{
      const db=await open();if(!db)return null;
      const entry=await request(db.transaction(STORE).objectStore(STORE).get(id));
      if(!entry||entry.savedAt<Date.now()-RETAIN_DAYS*DAY)return null;
      return entry.record;
    }catch(_){return null;}
  }
  async function put(id,file,record){
    if(!id||!file||!enabled())return false;
    try{
      const db=await open();if(!db)return false;
      const stored=Object.fromEntries(Object.entries(record).filter(([name])=>!SESSION_FIELDS.has(name)));
      const tx=db.transaction(STORE,'readwrite');tx.objectStore(STORE).put({id,file,savedAt:Date.now(),record:stored});await done(tx);
      return true;
    }catch(_){return false;}
  }
  async function countFor(files){
    const wanted=[...new Set(files.filter(Boolean))];if(!wanted.length||!enabled())return 0;
    try{
      const db=await open();if(!db)return 0;
      const index=db.transaction(STORE).objectStore(STORE).index('file');let count=0;
      for(const file of wanted)count+=await request(index.count(file));
      return count;
    }catch(_){return 0;}
  }
  async function clearFor(files){
    const wanted=[...new Set(files.filter(Boolean))];if(!wanted.length)return;
    try{
      const db=await open();if(!db)return;
      const tx=db.transaction(STORE,'readwrite'),index=tx.objectStore(STORE).index('file');
      for(const file of wanted){let cursor=await request(index.openKeyCursor(file));while(cursor){tx.objectStore(STORE).delete(cursor.primaryKey);cursor.continue();cursor=await request(cursor.request);}}
      await done(tx);
    }catch(_){}
  }
  async function clearAll(){
    try{const db=await open();if(!db)return;const tx=db.transaction(STORE,'readwrite');tx.objectStore(STORE).clear();await done(tx);}catch(_){}
  }
  root.PDFOCRRecovery={RETAIN_DAYS,enabled,setEnabled,available,fileDigest,identityBytes,recordId,get,put,countFor,clearFor,clearAll};
  if(typeof module!=='undefined'&&module.exports)module.exports=root.PDFOCRRecovery;
})(globalThis);
