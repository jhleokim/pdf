'use strict';
// Save formats: flattened PDF (comments/forms become page content) and
// image PDF (pages become JPEG images with the original text kept searchable).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8'),code=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]).find(s=>s.includes('.PDFLib='));
const mod={exports:{}};vm.runInNewContext(code,{module:mod,exports:mod.exports,Array,Uint8Array,ArrayBuffer,Int32Array,Uint32Array,Uint16Array,Int16Array,Int8Array,Float32Array,Float64Array,setTimeout,clearTimeout});
const P=mod.exports;
const runtime=Promise.all([import('../src/privacy-native-worker.js'),import('mupdf')]);

async function withPage(bytes,fn){
 const [,M]=await runtime,d=M.Document.openDocument(bytes,'application/pdf');
 try{const p=d.loadPage(0);try{return await fn(p,M,d);}finally{p.destroy();}}finally{d.destroy();}
}
async function sourceWithMarkup(){
 // A PDF as another program would leave it: a comment, a filled form field and a link.
 const [,M]=await runtime,d=await P.PDFDocument.create(),page=d.addPage([400,300]);
 page.drawText('BODY TEXT',{x:30,y:240,size:20});
 const field=d.getForm().createTextField('name');field.setText('FIELD VALUE');field.addToPage(page,{x:30,y:150,width:200,height:30});
 const m=M.Document.openDocument(await d.save(),'application/pdf'),p=m.loadPage(0);
 const a=p.createAnnotation('Square');a.setRect([250,20,350,80]);a.setColor([1,0,0]);a.update();a.destroy();
 const link=p.createLink([30,40,150,70],'https://example.com');link.destroy?.();p.destroy();
 const out=m.saveToBuffer('');try{return out.asUint8Array().slice();}finally{out.destroy();m.destroy();}
}

test('flatten bakes comments and form fields into the page, keeping text and links',async()=>{
 const [engine]=await runtime,source=await sourceWithMarkup();
 await withPage(source,p=>{assert.equal(p.getAnnotations().length,1);assert.equal(p.getWidgets().length,1);});
 const steps=[],result=await engine.flatten({bytes:source},(done,total)=>steps.push([done,total]));
 assert.equal(result.annotations,1);assert.equal(result.fields,1);assert.deepEqual(steps,[[1,1]]);
 await withPage(result.bytes,(p,M,d)=>{
  assert.equal(p.getAnnotations().length,0,'Comment is no longer an annotation');assert.equal(p.getWidgets().length,0,'Form field is no longer editable');
  assert.equal(p.getLinks().length,1,'Links still work');
  const text=p.toStructuredText();try{const t=text.asText();assert(t.includes('BODY TEXT'));assert(t.includes('FIELD VALUE'),'Field value is now page text');}finally{text.destroy();}
  const root=d.getTrailer().get('Root');try{assert(root.get('AcroForm').isNull()||root.get('AcroForm').get('Fields').length===0);}finally{root.destroy();}
 });
 // The baked square is drawn in the page itself: red pixels remain in a render.
 await withPage(result.bytes,(p,M)=>{const pix=p.toPixmap([1,0,0,1,0,0],M.ColorSpace.DeviceRGB,false,false);try{const px=pix.getPixels(),stride=pix.getStride();let red=0;for(let y=15;y<85;y++)for(let x=245;x<355;x++){const i=y*stride+x*3;if(px[i]-px[i+1]>60&&px[i]-px[i+2]>60)red++;}assert(red>100,'Square border baked into content: '+red);}finally{pix.destroy();}});
});

test('flatten of a document without comments or fields reports nothing baked',async()=>{
 const [engine]=await runtime,d=await P.PDFDocument.create();d.addPage([200,200]).drawText('PLAIN',{x:20,y:100,size:18});
 const result=await engine.flatten({bytes:await d.save()});assert.equal(result.annotations,0);assert.equal(result.fields,0);
 await withPage(result.bytes,p=>{const t=p.toStructuredText();try{assert(t.asText().includes('PLAIN'));}finally{t.destroy();}});
});

test('rasterize returns one JPEG per page and word geometry for visible and invisible text',async()=>{
 const [engine]=await runtime,d=await P.PDFDocument.create(),font=await d.embedFont(P.StandardFonts.Helvetica);
 const first=d.addPage([400,300]);first.drawText('VISIBLE WORDS',{x:40,y:200,size:20,font});
 // Invisible OCR-style text (render mode 3) must also stay searchable after rasterizing.
 first.pushOperators(P.beginText(),P.setFontAndSize(first.node.newFontDictionary('Fx',font.ref),16),P.setTextRenderingMode(3),P.moveText(40,100),P.showText(font.encodeText('HIDDEN OCR')),P.endText());
 const second=d.addPage([300,500]);second.setRotation(P.degrees(90));second.drawText('ROTATED',{x:30,y:400,size:18,font});
 const steps=[],result=await engine.rasterize({bytes:await d.save(),options:{dpi:100}},(done,total)=>steps.push(done+'/'+total));
 assert.deepEqual(steps,['1/2','2/2']);assert.equal(result.pages.length,2);
 const [a,b]=result.pages;
 assert.equal(a.width,400);assert.equal(a.height,300);assert.equal(b.width,500,'Rotated page reports display size');assert.equal(b.height,300);
 for(const page of result.pages)assert(page.jpeg[0]===0xff&&page.jpeg[1]===0xd8,'JPEG bytes');
 const texts=a.words.map(w=>w.text);assert.deepEqual(texts,['VISIBLE','WORDS','HIDDEN','OCR']);
 const visible=a.words[0];
 assert(Math.abs(visible.nativeBasis[0]-40/400)<.01&&Math.abs(visible.nativeBasis[1]-100/300)<.01,'Baseline origin in display space');
 assert(visible.nativeBasis[2]>0&&Math.abs(visible.nativeBasis[3])<1e-6&&visible.nativeBasis[5]<0,'Advance right, up toward top');
 assert(visible.box[0]<visible.box[2]&&visible.box[1]<visible.box[3]&&visible.box.every(n=>n>=0&&n<=1));
 assert.equal(visible.separator,' ');assert.equal(a.words[1].separator,'\n');
 assert.deepEqual(b.words.map(w=>w.text),['ROTATED']);assert(Math.abs(b.words[0].nativeBasis[3])>0,'Rotated text keeps its direction');
});

test('rasterize keeps comment and form text searchable, not only visible',async()=>{
 const [engine]=await runtime,result=await engine.rasterize({bytes:await sourceWithMarkup(),options:{dpi:72}});
 const text=result.pages[0].words.map(w=>w.text).join(' ');assert(text.includes('BODY TEXT'));assert(text.includes('FIELD VALUE'),'Form value found: '+text);
});

test('rasterize without text returns images only',async()=>{
 const [engine]=await runtime,result=await engine.rasterize({bytes:await sourceWithMarkup(),options:{dpi:72,text:false}});
 assert.equal(result.pages.length,1);assert.deepEqual(result.pages[0].words,[]);assert(result.pages[0].jpeg.length>100);
});

test('rasterize caps very large pages instead of exhausting memory',async()=>{
 const [engine,M]=await runtime,d=await P.PDFDocument.create();d.addPage([14400,14400]);
 const result=await engine.rasterize({bytes:await d.save(),options:{dpi:400}});
 const image=new M.Image(result.pages[0].jpeg);try{assert(image.getWidth()*image.getHeight()<=24000000*1.01);}finally{image.destroy();}
});

test('non-PDF input is rejected by both save formats',async()=>{
 const [engine]=await runtime,junk=new TextEncoder().encode('not a pdf');
 await assert.rejects(engine.flatten({bytes:junk.slice()}));await assert.rejects(engine.rasterize({bytes:junk.slice()}));
});

// Save dialog wiring (no browser): the chosen format reaches the export, Pro stays normal.
function dialogHarness({mode='basic',remembered='normal'}={}){
 const source=fs.readFileSync(path.join(__dirname,'../src/save-ui.js'),'utf8'),elements=new Map(),applied=[];
 const element=id=>{if(!elements.has(id))elements.set(id,{id,open:false,hidden:false,checked:false,value:'',textContent:'',dataset:{},listeners:{},addEventListener(type,fn){this.listeners[type]=fn;},setAttribute(){},focus(){},select(){},close(){this.open=false;},showModal(){this.open=true;}});return elements.get(id);};
 const stored={value:remembered,text:true};
 const formats={normal:{label:'일반 PDF',status:''},flatten:{label:'주석·양식 합친 PDF',status:'합치는 중'},image:{label:'이미지 PDF',status:'바꾸는 중'}};
 const ctx=vm.createContext({console,AbortController,structuredClone,Uint8Array,Map,Set,
  $:element,pages:[{uid:'p1',docId:'d1',srcIndex:0,annots:[]}],docs:new Map(),proMode:mode,proResult:null,textUpdate:Promise.resolve(),textEditPending:false,
  document:{body:{classList:{contains:()=>false}}},PDFSource:{filename:()=> 'doc'},selected:()=>ctx.pages,finishTextEdit:()=>true,proFingerprint:()=> 'f',confirmDocumentExport:async()=>true,
  buildEditedDocument:async()=>({save:async()=>new Uint8Array([1,2,3])}),finalizePrivateExport:async d=>d,idle:async()=>{},formatBytes:b=>b+'B',downloadPdf(){},
  readProOptions:()=>({}),buildProExport:async()=>({bytes:new Uint8Array([9])}),publishProExport(){},cancelLivePreview(){},scheduleLivePreview(){},toast(){},
  PDFSaveFormat:{formats,valid:f=>Object.hasOwn(formats,f),remembered:()=>stored.value,remember:f=>stored.value=f,imageText:()=>stored.text,rememberImageText:v=>stored.text=v,
   apply:async(bytes,format,options)=>{applied.push(format+(format==='image'&&!options.keepText?':notext':''));return {bytes:new Uint8Array([format==='image'?7:5]),detail:format+' done'};}}});
 vm.runInContext(source,ctx);
 return {ctx,applied,element,stored,state:()=>vm.runInContext('basicSaveState',ctx)};
}
test('the format picked from the menu is exported and shown in the dialog',async()=>{
 const h=dialogHarness();await h.ctx.openBasicSaveDialog({format:'flatten'});
 assert.equal(h.state().format,'flatten');assert.deepEqual(h.applied,['flatten']);assert.equal(h.state().bytes[0],5);
 assert(h.element('basicSaveFormatFlatten').checked&&!h.element('basicSaveFormatNormal').checked);
 assert.match(h.element('basicSaveSummary').textContent,/주석·양식 합친 PDF/);assert.match(h.element('basicSaveDetail').textContent,/flatten done/);
 // Switching format in the dialog re-prepares with the new format and is remembered.
 const radio=h.element('basicSaveFormatImage');radio.checked=true;radio.value='image';radio.listeners.change({target:radio});await h.state().pending;
 assert.equal(h.state().format,'image');assert.equal(h.state().bytes[0],7);assert.equal(h.stored.value,'image');
 // Changing the page scope keeps the chosen format.
 await h.ctx.changeBasicSaveScope('selected');assert.equal(h.state().format,'image');assert.deepEqual(h.applied,['flatten','image','image']);
});
test('image PDF text can be turned off, is remembered, and only shows for image',async()=>{
 const h=dialogHarness();await h.ctx.openBasicSaveDialog({format:'flatten'});assert.equal(h.element('basicSaveImageTextRow').hidden,true);
 await h.ctx.changeBasicSave({format:'image'});await h.state().pending;assert.equal(h.element('basicSaveImageTextRow').hidden,false);assert.equal(h.element('basicSaveImageText').checked,true);
 const box=h.element('basicSaveImageText');box.checked=false;box.listeners.change({target:box});await h.state().pending;
 assert.equal(h.stored.text,false);assert.equal(h.state().imageText,false);assert.match(h.element('basicSaveSummary').textContent,/글자 없음/);
 assert.deepEqual(h.applied,['flatten','image','image:notext']);
 const next=dialogHarness();next.stored.text=false;await next.ctx.openBasicSaveDialog({format:'image'});assert.deepEqual(next.applied,['image:notext']);assert.equal(next.element('basicSaveImageText').checked,false);
});
test('a plain save uses the remembered format; normal skips the extra step',async()=>{
 let h=dialogHarness({remembered:'image'});await h.ctx.openBasicSaveDialog();assert.equal(h.state().format,'image');assert.deepEqual(h.applied,['image']);
 h=dialogHarness();await h.ctx.openBasicSaveDialog();assert.equal(h.state().format,'normal');assert.deepEqual(h.applied,[]);assert.equal(h.state().bytes[0],1);
});
test('Pro results ignore save formats and hide the choice',async()=>{
 const h=dialogHarness({mode:'pro',remembered:'image'});await h.ctx.openBasicSaveDialog({format:'flatten'});
 assert.equal(h.state().format,'normal');assert.deepEqual(h.applied,[]);assert.equal(h.element('basicSaveFormat').hidden,true);assert.equal(h.state().bytes[0],9);
});
