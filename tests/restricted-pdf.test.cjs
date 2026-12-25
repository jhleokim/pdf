/* A PDF protected only by an owner password opens without asking, so it must also be
   possible to save it: pdf-lib refuses encrypted files, which used to fail every save. */
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createExport,texts,mupdf,native}=require('./export-harness.cjs');
const integrity=require('../src/document-integrity.js');
const PDF='application/pdf',MODES=['encrypt=aes-256','encrypt=aes-128,objstms=yes','encrypt=rc4-128'];
const PLAIN=fs.readFileSync(path.join(__dirname,'samples/sample-notice.pdf'));
async function protect(options,bytes=PLAIN){
 const M=await mupdf,doc=M.Document.openDocument(new Uint8Array(bytes),PDF),out=doc.saveToBuffer(options);
 try{return out.asUint8Array().slice();}finally{out.destroy();doc.destroy();}
}
const restrict=mode=>protect(mode+',owner-password=owner,permissions=-3904');    // no print, edit or copy

for(const mode of MODES)test('a file with only editing restrictions can be edited and saved ('+mode+')',async()=>{
 const h=createExport(),locked=await restrict(mode);assert.ok(Buffer.from(locked).includes('/Encrypt'));
 const pages=await h.load(['bank.pdf',PDF,locked]);assert.equal(pages.length,1);
 h.rotate(pages,90);const saved=await h.save(pages);
 assert.ok(!Buffer.from(saved).includes('/Encrypt'));
 assert.equal((await texts(saved))[0].replace(/\s/g,''),(await texts(PLAIN))[0].replace(/\s/g,''));
 const doc=h.context.docs.get(pages[0].docId);assert.equal(doc.restricted,true);assert.deepEqual(h.context.nativeCalls,['unlock']);
 assert.match(h.context.toasts.at(-1)[0],/bank\.pdf.*편집 제한.*저장한 파일에는 제한이 남지 않습니다/);
});

test('ordinary files are not touched by the engine and get no notice',async()=>{
 const h=createExport(),[page]=await h.load(['plain.pdf',PDF,PLAIN]);
 assert.deepEqual(h.context.nativeCalls,[]);assert.equal(h.context.toasts.length,0);assert.ok(!h.context.docs.get(page.docId).restricted);
 assert.ok(Buffer.from(h.context.docs.get(page.docId).libBytes).equals(PLAIN),'the original bytes are kept');
});

test('a file that needs a password to open is still refused with the same message',async()=>{
 const h=createExport(),pages=await h.load(['secret.pdf',PDF,await protect('encrypt=aes-256,user-password=open,owner-password=owner')],['plain.pdf',PDF,PLAIN]);
 assert.equal(pages.length,1);assert.deepEqual(Array.from(h.context.toasts,t=>Array.from(t)),[['secret.pdf — 암호가 설정된 파일입니다',true]]);
 await assert.rejects((await native).unlock({bytes:await protect('encrypt=aes-256,user-password=open,owner-password=owner')}),/암호가 설정된/);
});

test('when the engine is unavailable the file is not opened, instead of failing at save time',async()=>{
 const h=createExport();h.context.nativeFailure=Error('offline');
 assert.equal((await h.load(['bank.pdf',PDF,await restrict('encrypt=aes-256')])).length,0);assert.equal(h.context.docs.size,0);
 const [message,isError]=h.context.toasts.at(-1);assert.equal(isError,true);assert.match(message,/bank\.pdf.*편집 제한.*준비하지 못했습니다/);
});

test('the unprotected copy is reproducible and keeps every page',async()=>{
 const M=await mupdf,doc=new M.PDFDocument();for(let i=0;i<3;i++)doc.insertPage(-1,doc.addPage([0,0,200,200],0,doc.newDictionary(),''));
 const three=doc.saveToBuffer('').asUint8Array().slice();doc.destroy();
 const locked=await protect('encrypt=aes-256,owner-password=owner',three),{unlock}=await native,first=await unlock({bytes:locked.slice()}),second=await unlock({bytes:locked.slice()});
 assert.equal(first.pages,3);assert.ok(Buffer.from(first.bytes).equals(Buffer.from(second.bytes)));
});

test('the check before saving says that restrictions will be gone',async()=>{
 assert.deepEqual(integrity.warnings({}),[]);
 const [warning]=integrity.warnings({},{restricted:true});assert.match(warning,/소유자 암호.*제한.*남지 않습니다/);
 const source=fs.readFileSync(path.join(__dirname,'../src/privacy-ui.js'),'utf8'),docs=new Map([['a',{count:1,libBytes:1,restricted:true}],['b',{count:1,libBytes:1}]]);
 const context=vm.createContext({docs,pages:[],documentChecks:new WeakMap(),PDFPrivacy:{isMasked:()=>false},PDFLib:{PDFDocument:{load:async()=>({})}},PDFDocumentIntegrity:{inspect:()=>({}),warnings:integrity.warnings}});
 vm.runInContext(source.slice(source.indexOf('async function documentPreflight('),source.indexOf('async function confirmDocumentExport(')),context);
 assert.equal((await context.documentPreflight([{docId:'a',srcIndex:0}])).length,1);assert.equal((await context.documentPreflight([{docId:'b',srcIndex:0}])).length,0);
});

test('the check before saving is not inside the Pro panel, which is hidden in Basic mode',()=>{
 // A modal dialog under a hidden parent is never drawn, but still blocks the whole page.
 const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8'),panel=html.slice(html.indexOf('<!-- pro-panel:start -->'),html.indexOf('<!-- pro-panel:end -->'));
 assert.ok(panel.includes('id="proPanel"')&&panel.includes('id="privacySection"'));
 assert.ok(!panel.includes('id="documentCheckDialog"'));assert.equal(html.split('<dialog id="documentCheckDialog"').length,2);
});
