const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8'),code=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]).find(s=>s.includes('.PDFLib='));
const mod={exports:{}};vm.runInNewContext(code,{module:mod,exports:mod.exports,Array,Uint8Array,ArrayBuffer,Int32Array,Uint32Array,Uint16Array,Int16Array,Int8Array,Float32Array,Float64Array,setTimeout,clearTimeout});
const P=mod.exports,N=P.PDFName.of,runtime=Promise.all([import('../src/privacy-native-worker.js'),import('mupdf')]);
async function layered(){
 const doc=await P.PDFDocument.create(),page=doc.addPage([400,300]);page.drawText('PUBLIC',{x:30,y:30,size:18});doc.addPage([400,300]);
 const layer=doc.context.register(doc.context.obj({Type:'OCG',Name:P.PDFString.of('Hidden layer')}));
 doc.catalog.set(N('OCProperties'),doc.context.obj({OCGs:[layer],D:{BaseState:'ON',OFF:[layer]}}));
 page.node.Resources().set(N('Properties'),doc.context.obj({Hidden:layer}));
 page.pushOperators(P.PDFOperator.of('/OC /Hidden BDC'));page.drawText('SECRET-HIDDEN-LAYER',{x:30,y:210,size:18});page.pushOperators(P.PDFOperator.of('EMC'));
 return doc;
}
async function text(bytes){const [,M]=await runtime,doc=M.Document.openDocument(bytes,'application/pdf'),page=doc.loadPage(0),value=page.toStructuredText();try{return value.asText();}finally{value.destroy();page.destroy();doc.destroy();}}
function client(){let loads=0,calls=0;const context=vm.createContext({PDFLib:{...P,PDFDocument:{load:async bytes=>{loads++;return P.PDFDocument.load(bytes);}}},PDFPrivacyNative:{run:async()=>{calls++;throw Error('unexpected native call');}}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/privacy-export.js'),'utf8'),context);
 return {api:context.PDFPrivacy,get loads(){return loads;},get calls(){return calls;}};
}
function buildClient(sources){
 let loads=0,copies=0;
 const library={load:async bytes=>{loads++;return P.PDFDocument.load(bytes);},create:async()=>{
  const doc=await P.PDFDocument.create(),copy=doc.copyPages.bind(doc);doc.copyPages=async(source,indices)=>{copies++;return copy(source,Array.from(indices));};return doc;
 }};
 const context=vm.createContext({PDFLib:{...P,PDFDocument:library},PDFDocument:library,degrees:P.degrees,docs:sources,idle:async()=>{},bakeAnnots:async()=>{}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/privacy-export.js'),'utf8'),context);
 const editor=fs.readFileSync(path.join(__dirname,'../src/editor.js'),'utf8');
 vm.runInContext(editor.slice(editor.indexOf('async function buildEditedDocument('),editor.indexOf('function downloadPdf(')),context);
 return {build:pages=>context.buildEditedDocument(pages),api:context.PDFPrivacy,get loads(){return loads;},get copies(){return copies;}};
}
const row=(docId,index,uid)=>({uid,docId,srcIndex:index,rotation:0,annots:[]});

test('native redaction rejects optional layers before making hidden content visible',async()=>{
 const doc=await layered(),bytes=await doc.save(),[engine]=await runtime;
 assert.equal(await text(bytes),'PUBLIC\n\n','The source default layer state really hides the sensitive text');
 await assert.rejects(engine.process({bytes,masks:[[[.9,.9,.05,.05]],[]]}),/레이어 표시 설정/);
 assert.equal(await text(bytes),'PUBLIC\n\n','The source bytes remain unchanged after rejection');
});

test('masked page copies are blocked using original layer state before native export or cloud OCR preparation',async()=>{
 const original=await layered(),source={libBytes:await original.save()},out=await P.PDFDocument.create();out.addPage((await out.copyPages(original,[0]))[0]);
 assert.equal(out.catalog.has(N('OCProperties')),false,'Page copying drops the visibility configuration');
 assert.match(await text(await out.save()),/SECRET-HIDDEN-LAYER/,'The copied page would expose previously hidden content');
 const h=client(),pages=[{uid:1,docId:'source',srcIndex:0,annots:[{shape:'redaction',nx:.9,ny:.9,nw:.05,nh:.05}]}],sources=new Map([['source',source]]);
 await assert.rejects(h.api.redact(out,pages,{sources}),error=>error.code==='PRIVACY_OPTIONAL_CONTENT');
 await assert.rejects(h.api.assertSupportedSources(pages,sources),error=>error.code==='PRIVACY_OPTIONAL_CONTENT');
 assert.equal(h.calls,0,'No bytes reach the native/output pipeline');assert.equal(h.loads,1,'Only a boolean layer check is cached for this source');
});

test('a masked merged document checks layer state on its unmasked sources too; normal export stays unchanged',async()=>{
 const doc=await layered(),plain=await P.PDFDocument.create();plain.addPage();
 const list=[{docId:'plain',annots:[{shape:'redaction'}]},{docId:'layered',annots:[]}],sources=new Map([['plain',{libBytes:await plain.save()}],['layered',{libBytes:await doc.save()}]]),h=client();
 await assert.rejects(h.api.redact(doc,list,{sources}),error=>error.code==='PRIVACY_OPTIONAL_CONTENT');assert.equal(h.calls,0);
 assert.equal(await h.api.redact(doc,[list[1]],{sources}),doc,'Without masking the existing export policy is retained');
});

test('ordinary subset and repeated-page builds reuse the loaded no-layer source and cached check',async()=>{
 const doc=await P.PDFDocument.create();doc.addPage([400,300]).drawText('PUBLIC');doc.addPage([400,300]);
 const source={libBytes:await doc.save(),count:2},h=buildClient(new Map([['plain',source]]));
 const subset=await h.build([row('plain',0,1)]);assert.match(await text(await subset.save()),/PUBLIC/);assert.equal(h.loads,1);assert.equal(h.copies,1);
 await h.api.assertSupportedSource(source,undefined,{catalog:{has(){throw Error('The completed source check was not cached');}}});
 const copies=await h.build([row('plain',0,1),row('plain',0,2)]);assert.equal(copies.getPageCount(),2);assert.equal(h.loads,2,'No second parse is added by either safety check');assert.equal(h.copies,3);
});

for(const mode of ['repeated','merged'])test('unmasked '+mode+' builds reject optional layers before copying their content',async()=>{
 const layeredDoc=await layered(),plain=await P.PDFDocument.create();plain.addPage();
 const source={libBytes:await layeredDoc.save(),count:2},h=buildClient(new Map([['layered',source],['plain',{libBytes:await plain.save(),count:1}]]));
 const rows=[row('layered',0,1)];if(mode==='repeated')rows.push(row('layered',0,2));if(mode==='merged')rows.push(row('plain',0,2));
 await assert.rejects(h.build(rows),error=>error.code==='PRIVACY_OPTIONAL_CONTENT'&&error.message.includes('필요한 레이어만'));
 assert.equal(h.copies,0);assert.equal(h.loads,1,'Guard uses the already parsed original source');assert.equal(await text(source.libBytes),'PUBLIC\n\n');
});

test('an unmasked subset preserves OFF layers with the same catalog and page references',async()=>{
 const original=await layered(),source={libBytes:await original.save(),count:2},h=buildClient(new Map([['layered',source]]));
 const out=await h.build([row('layered',0,1)]),bytes=await out.save(),reloaded=await P.PDFDocument.load(bytes);
 const config=reloaded.catalog.lookup(N('OCProperties')),layer=config.lookup(N('OCGs')).get(0);
 assert.equal(config.lookup(N('D')).lookup(N('OFF')).get(0),layer);
 assert.equal(reloaded.getPage(0).node.Resources().lookup(N('Properties')).get(N('Hidden')),layer);
 assert.equal(await text(bytes),'PUBLIC\n\n');assert.equal(h.loads,1);assert.equal(h.copies,0);
 assert.equal(reloaded.getPageCount(),1);assert.equal(await text(source.libBytes),'PUBLIC\n\n');
});

test('header/footer layer metadata does not block a one-page preview or turn its text into an image',async()=>{
 const original=await P.PDFDocument.create();for(let n=0;n<12;n++)original.addPage([595,842]).drawText('PAGE '+(n+1));
 const layer=original.context.register(original.context.obj({Type:'OCG',Name:P.PDFString.of('Header/Footer'),Usage:{PageElement:{Subtype:'HF'}}}));
 original.catalog.set(N('OCProperties'),original.context.obj({OCGs:[layer],D:{Order:[],RBGroups:[]}}));
 const source={libBytes:await original.save(),count:12},h=buildClient(new Map([['report',source]]));
 const out=await h.build([row('report',10,11)]),bytes=await out.save();
 assert.equal(out.getPageCount(),1);assert.match(await text(bytes),/PAGE 11/);
 assert.equal(out.getPage(0).getWidth(),595);assert.equal(out.getPage(0).getHeight(),842);
 assert.equal(out.catalog.lookup(N('OCProperties')).lookup(N('D')).lookup(N('Order')).size(),0);
 assert.equal(h.loads,1);assert.equal(h.copies,0);assert.ok(bytes.length<source.libBytes.length);
});

test('layer membership in a Form XObject and reordered subsets retain their shared visibility state',async()=>{
 const original=await layered();original.addPage([400,300]).drawText('THIRD');
 const ctx=original.context,layer=original.catalog.lookup(N('OCProperties')).lookup(N('OCGs')).get(0);
 const membership=ctx.register(ctx.obj({Type:'OCMD',OCGs:[layer],P:'AnyOn'}));
 const form=ctx.register(ctx.flateStream('1 0 0 rg 0 0 30 30 re f',{Type:'XObject',Subtype:'Form',BBox:[0,0,30,30],Resources:{},OC:membership}));
 original.getPage(0).node.Resources().set(N('XObject'),ctx.obj({OptionalForm:form}));
 original.getPage(0).pushOperators(P.PDFOperator.of('/OptionalForm Do'));
 const h=buildClient(new Map([['layered',{libBytes:await original.save(),count:3}]]));
 const out=await h.build([row('layered',0,1),row('layered',2,3)]),bytes=await out.save();
 assert.equal(await text(bytes),'PUBLIC\n\n');
 const reloaded=await P.PDFDocument.load(bytes),outputLayer=reloaded.catalog.lookup(N('OCProperties')).lookup(N('OCGs')).get(0);
 const outputForm=reloaded.getPage(0).node.Resources().lookup(N('XObject')).lookup(N('OptionalForm'));
 assert.equal(outputForm.dict.lookup(N('OC')).lookup(N('OCGs')).get(0),outputLayer);
 const reversed=await h.build([row('layered',2,3),row('layered',0,1)]);
 assert.match(await text(await reversed.save()),/THIRD/);assert.equal(reversed.getPageCount(),2);
});

test('layer-aware copying refuses duplicate indices and stops before copying when cancelled',async()=>{
 const source=await layered(),out=await P.PDFDocument.create(),h=client();
 await assert.rejects(h.api.copyLayeredPages(out,source,[0,0]),/구성을 확인/);
 const controller=new AbortController();controller.abort();
 await assert.rejects(h.api.copyLayeredPages(out,source,[0],controller.signal),{name:'AbortError'});
 assert.equal(out.context.enumerateIndirectObjects().length,3,'No source page or layer resources were copied');
});

test('a complete unmasked single-source export retains layer configuration and original visible content',async()=>{
 const original=await layered(),h=buildClient(new Map([['layered',{libBytes:await original.save(),count:2}]]));
 const out=await h.build([row('layered',0,1),row('layered',1,2)]);
 assert.equal(out.catalog.has(N('OCProperties')),true);assert.equal(await text(await out.save()),'PUBLIC\n\n');assert.equal(h.copies,0);assert.equal(h.loads,1);
});

// Drawings often name a layer after what it shows. Every page here has its own layers.
async function named(){
 const doc=await P.PDFDocument.create(),ctx=doc.context,text=value=>P.PDFString.of(value),layers=[];
 for(let n=0;n<3;n++){
  const page=doc.addPage([400,300]),make=name=>ctx.register(ctx.obj({Type:'OCG',Name:ctx.register(text(`P${n}-${name}`)),Usage:{CreatorInfo:{Creator:text(`P${n}-MADE-${name}`),Subtype:'Artwork'}}}));
  const [shown,hidden,member]=layers[n]=['SHOWN','HIDDEN','MEMBER'].map(make);
  page.drawText('PAGE'+n,{x:30,y:30,size:18});
  page.node.Resources().set(N('Properties'),ctx.obj({Shown:shown,Hidden:hidden,Either:ctx.obj({Type:'OCMD',OCGs:[member,hidden],P:'AnyOn'})}));
  for(const [name,y] of [['Shown',80],['Hidden',140],['Either',200]]){page.pushOperators(P.PDFOperator.of(`/OC /${name} BDC`));page.drawText(`TEXT${n}-${name}`,{x:30,y,size:18});page.pushOperators(P.PDFOperator.of('EMC'));}
 }
 const all=layers.flat(),unused=ctx.register(ctx.obj({Type:'OCG',Name:text('P9-UNUSED')})),config=()=>ctx.obj({BaseState:'ON',OFF:layers.map(l=>l[1]),ON:layers.map(l=>l[0]),Locked:layers.map(l=>l[2]),
  // A layer with its children, and groups that have only a label.
  Order:[...layers.map((l,n)=>ctx.obj([text(`P${n}-GROUP`),l[0],[l[1],l[2]]])),unused,[text('P9-GROUP')]],RBGroups:[[layers[0][0],layers[1][0]],[layers[2][0],layers[2][2]]],
  AS:[{Event:'View',Category:['View'],OCGs:[...all,unused]}]});
 doc.catalog.set(N('OCProperties'),ctx.obj({OCGs:[...all,unused],D:ctx.register(config()),Configs:[config()]}));
 return doc;
}
test('a page subset keeps the state of its own layers and no layer name of the pages left out',async()=>{
 const original=await named(),source={libBytes:await original.save(),count:3},h=buildClient(new Map([['named',source]]));
 const before=[];for(let n=0;n<3;n++){const one=await P.PDFDocument.load(source.libBytes);while(one.getPageCount()>n+1)one.removePage(n+1);while(one.getPageCount()>1)one.removePage(0);before.push(await text(await one.save()));}
 before.forEach((shown,n)=>assert.deepEqual(['PAGE'+n,`TEXT${n}-Shown`,`TEXT${n}-Hidden`].map(value=>shown.includes(value)),[true,true,false],'layer states of the source'));
 for(const wanted of [[0],[1],[2],[0,2],[2,1]]){
  const out=await h.build(wanted.map((n,i)=>row('named',n,i))),bytes=await out.save({useObjectStreams:false}),saved=await P.PDFDocument.load(bytes),find=value=>saved.context.lookup(value);
  // Every string in the file, also of objects nothing refers to.
  const file=saved.context.enumerateIndirectObjects().map(([,value])=>String(value)).join('\n');
  assert.deepEqual([...new Set(file.match(/P\d-[A-Z]+/g))].map(name=>Number(name[1])).filter(n=>!wanted.includes(n)),[],'names of other pages in '+wanted);
  assert.equal(await text(bytes),before[wanted[0]],'layers of page '+wanted[0]);
  const settings=saved.catalog.lookup(N('OCProperties')),name=ref=>find(find(ref).get(N('Name'))).asString(),each=list=>Array.from(list.asArray(),name),labels=list=>Array.from(list.asArray(),entry=>{const item=find(entry);return item instanceof P.PDFArray?labels(item):item instanceof P.PDFString?item.asString():name(entry);});
  const every=(...kinds)=>[0,1,2].filter(n=>wanted.includes(n)).flatMap(n=>kinds.map(kind=>`P${n}-${kind}`));
  assert.deepEqual(each(settings.lookup(N('OCGs'))),every('SHOWN','HIDDEN','MEMBER'));
  for(const config of [settings.lookup(N('D')),settings.lookup(N('Configs')).lookup(0)]){
   assert.deepEqual(['ON','OFF','Locked'].map(key=>each(config.lookup(N(key)))),[every('SHOWN'),every('HIDDEN'),every('MEMBER')]);
   assert.deepEqual(labels(config.lookup(N('Order'))),[0,1,2].filter(n=>wanted.includes(n)).map(n=>[`P${n}-GROUP`,`P${n}-SHOWN`,[`P${n}-HIDDEN`,`P${n}-MEMBER`]]));
   assert.deepEqual(labels(config.lookup(N('RBGroups'))),[every('SHOWN').filter(v=>v[1]!=='2'),wanted.includes(2)?['P2-SHOWN','P2-MEMBER']:[]].filter(group=>group.length));
   const automatic=config.lookup(N('AS')).lookup(0);assert.deepEqual(each(automatic.lookup(N('OCGs'))),every('SHOWN','HIDDEN','MEMBER'));assert.equal(String(automatic.lookup(N('Category'))),'[ /View ]');
  }
  const own=out.getPage(0).node.Resources().lookup(N('Properties')).get(N('Hidden'));assert.ok(out.catalog.lookup(N('OCProperties')).lookup(N('D')).lookup(N('OFF')).asArray().includes(own),'page and settings share one layer');
 }
 const complete=await h.build([0,1,2].map(n=>row('named',n,n)));assert.equal(complete.catalog.lookup(N('OCProperties')).lookup(N('OCGs')).size(),10,'A complete document keeps every layer');
});

test('a layer group stored as an object of its own leaves no label of the pages left out',async()=>{
 const doc=await P.PDFDocument.create(),ref=value=>doc.context.register(doc.context.obj(value)),layers=[0,1,2].map(n=>ref({Type:'OCG',Name:P.PDFString.of('P'+n+'-LAYER')}));
 layers.forEach((layer,n)=>{const page=doc.addPage([400,300]);page.drawText('PAGE'+n,{x:30,y:30,size:18});page.node.Resources().set(N('Properties'),doc.context.obj({Own:layer}));page.pushOperators(P.PDFOperator.of('/OC /Own BDC'));page.drawText('TEXT'+n,{x:30,y:210,size:18});page.pushOperators(P.PDFOperator.of('EMC'));});
 // The same groups are listed twice, as viewers may keep one order for several configurations.
 const groups=layers.map((layer,n)=>ref([P.PDFString.of('P'+n+'-GROUP'),layer]));
 doc.catalog.set(N('OCProperties'),doc.context.obj({OCGs:layers,D:{Order:groups},Configs:[{Order:groups}]}));
 const h=buildClient(new Map([['groups',{libBytes:await doc.save(),count:3}]]));
 for(const wanted of [[0],[2],[0,1]]){
  const out=await h.build(wanted.map((n,i)=>row('groups',n,i))),bytes=await out.save({useObjectStreams:false}),saved=await P.PDFDocument.load(bytes);
  const file=saved.context.enumerateIndirectObjects().map(([,value])=>String(value)).join('\n');
  assert.deepEqual([...new Set(file.match(/P\d-[A-Z]+/g))].sort(),wanted.flatMap(n=>['P'+n+'-GROUP','P'+n+'-LAYER']),'names in pages '+wanted);
  const settings=saved.catalog.lookup(N('OCProperties'));
  for(const config of [settings.lookup(N('D')),settings.lookup(N('Configs')).lookup(0)])assert.equal(config.lookup(N('Order')).size(),wanted.length);
  assert.match(await text(bytes),new RegExp('PAGE'+wanted[0]+'[\\s\\S]*TEXT'+wanted[0]+'|TEXT'+wanted[0]+'[\\s\\S]*PAGE'+wanted[0]));
 }
});
