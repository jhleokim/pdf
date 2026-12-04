// Line text editing (issue #68): fake "샘플" receipt only, no real documents.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..'),html=fs.readFileSync(path.join(root,'index.html'),'utf8');
const scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
const ctx=vm.createContext({console,TextEncoder,TextDecoder,Uint8Array,ArrayBuffer,DataView,setTimeout,clearTimeout,atob,btoa,DOMException,URL,URLSearchParams,Blob,ReadableStream,WritableStream,TransformStream,AbortController,AbortSignal,structuredClone});
for(const marker of ['sourceMappingURL=pdf-lib.min.js.map','pdfjs-dist/build/pdf"]','pdfjs-dist/build/pdf.worker'])vm.runInContext(scripts.find(s=>s.includes(marker)),ctx);
vm.runInContext(fs.readFileSync(path.join(root,'vendor/markup/fontkit.umd.min.js'),'utf8'),ctx);
const files={'markup-fontkit':'fontkit.umd.min.js','markup-font-gothic':'NanumGothic.ttf.zlib','markup-font-myeongjo':'NanumMyeongjo.ttf.zlib','markup-font-hana-regular':'Hana2-Regular.ttf.zlib','markup-font-hana-bold':'Hana2-Bold.ttf.zlib'};
ctx.document={getElementById:id=>({textContent:fs.readFileSync(path.join(root,'vendor/markup',files[id])).toString('base64')}),createElement:()=>({}),head:{appendChild(){}},fonts:{add(){}}};
ctx.b64bytes=text=>new Uint8Array(Buffer.from(text,'base64'));
ctx.FontFace=class{async load(){return this;}};
ctx.hexToRgb=hex=>{const n=parseInt(hex.slice(1),16);return {r:(n>>16&255)/255,g:(n>>8&255)/255,b:(n&255)/255};};ctx.rgb=ctx.PDFLib.rgb;
for(const file of ['markup-text.js','ocr-correction-lines.js','line-edit.js'])vm.runInContext(fs.readFileSync(path.join(root,'src',file),'utf8'),ctx);
const L=vm.runInContext('PDFLineEdit',ctx),T=vm.runInContext('PDFMarkupText',ctx),P=ctx.PDFLib;
const worker=import('../src/privacy-native-worker.js'),mupdf=import('mupdf');
// The browser calls the same worker through PDFPrivacyNative.eraseText.
ctx.PDFPrivacyNative={eraseText:async(bytes,rects)=>(await worker).eraseText({bytes,masks:JSON.parse(JSON.stringify(rects))})};
const sample=name=>new Uint8Array(fs.readFileSync(path.join(__dirname,'samples',name)));
const plain=v=>JSON.parse(JSON.stringify(v));

async function analyzeFirstPage(bytes){
  const pdf=await ctx.pdfjsLib.getDocument({data:bytes.slice(),isEvalSupported:false,disableFontFace:true}).promise;
  const page=await pdf.getPage(1),viewport=page.getViewport({scale:1,rotation:page.rotate});
  // Same inputs as lineEditAnalysis() in src/line-edit-ui.js.
  const [content,raw,ops,annotations,parsed]=await Promise.all([page.getTextContent(),page.getTextContent({disableNormalization:true}),page.getOperatorList({annotationMode:ctx.pdfjsLib.AnnotationMode.DISABLE}),page.getAnnotations(),P.PDFDocument.load(bytes,{updateMetadata:false})]);
  const fonts=new Map();for(const item of content.items)if(item.fontName&&!fonts.has(item.fontName)){let f=null;try{f=page.commonObjs.get(item.fontName);}catch(_){}fonts.set(item.fontName,f);}
  const marked=L.actualTextShows(P,parsed,parsed.getPage(0).node),flags=L.itemFlags(content,ops,ctx.pdfjsLib.OPS,marked.flags,raw);
  const result=L.analyze(content,viewport,{fonts,hidden:flags?.hidden??null,actual:flags?.actual??null,actualAny:!flags&&marked.any,invisible:L.invisibleFonts(ops,ctx.pdfjsLib.OPS),annotations});
  return {pdf,page,viewport,result,marked};
}
// Builds a fake "SAMPLE" PDF inside the PDF-lib realm: body(P,doc,page,F1name,font).
async function makePdf(body,size=[400,400]){
  const run=vm.runInContext(`(async(size,body)=>{const P=PDFLib,doc=await P.PDFDocument.create(),page=doc.addPage(size),font=await doc.embedFont(P.StandardFonts.Helvetica),name=page.node.newFontDictionary('F1',font.ref);
    await body(P,doc,page,name,font);return doc.save();})`,ctx);
  return new Uint8Array(await run(vm.runInContext(JSON.stringify(size),ctx),body));
}
// Raw content stream for the page (text drawn with /F1 = Helvetica).
function setContent(P,doc,page,text){page.node.set(P.PDFName.of('Contents'),doc.context.register(doc.context.stream(text)));}
async function pageText(bytes){
  const M=await mupdf,d=M.Document.openDocument(bytes,'application/pdf');
  try{const p=d.loadPage(0),t=p.toStructuredText(),text=t.asText();t.destroy();p.destroy();return text;}finally{d.destroy();}
}
async function pdfjsText(bytes){
  const pdf=await ctx.pdfjsLib.getDocument({data:bytes.slice(),isEvalSupported:false}).promise;
  try{return (await (await pdf.getPage(1)).getTextContent()).items.map(i=>i.str).join('');}finally{await pdf.destroy();}
}
async function render(bytes){
  const M=await mupdf,d=M.Document.openDocument(bytes,'application/pdf');
  try{const p=d.loadPage(0),pix=p.toPixmap([2,0,0,2,0,0],M.ColorSpace.DeviceRGB,false);try{return {w:pix.getWidth(),h:pix.getHeight(),data:pix.getPixels().slice()};}finally{pix.destroy();p.destroy();}}finally{d.destroy();}
}
// Applies the same steps as buildEditedDocument for one page: erase, then write.
async function saveWithEdit(bytes,a,rotation=0){
  const doc=await P.PDFDocument.load(bytes);
  if(rotation)doc.getPage(0).setRotation(P.degrees(rotation));
  const erased=await L.erase(doc,vm.runInContext('x=>[{rotation:x.rotation,annots:[x.a]}]',ctx)({rotation,a}));
  const page=erased.getPage(0),size=page.getSize(),cache=new Map();
  const viewport={width:size.width,height:size.height,rotation:0,convertToPdfPoint:(x,y)=>[x,size.height-y]};
  await T.bake(erased,page,a,viewport,0,cache);
  return new Uint8Array(await erased.save());
}
async function editedLine(text,find='발행일',bytes=sample('sample-receipt.pdf')){
  const {pdf,result}=await analyzeFirstPage(bytes);
  try{
    const line=result.lines.find(l=>l.text.startsWith(find));assert.ok(line,'line not found: '+find);
    const a=L.draft(line,{id:'a1',width:result.width,height:result.height,color:'#1a3a8c'});
    const {font}=await T.load(a.font);a.text=text;
    const layout=T.layout(font,a.text,a.fontSize,a.lineGap,Infinity);a.textLayout=layout;L.fit(a,layout);
    return {a,line,result};
  }finally{await pdf.destroy();}
}

test('sample receipt lines are found with font, size and editability reasons',async()=>{
  const {pdf,result}=await analyzeFirstPage(sample('sample-receipt.pdf'));
  try{
    const texts=result.lines.map(l=>l.text);
    for(const expected of ['샘플 영수증 (시험용)','발행일: 2026-11-28 14:05','영수증 번호: SAMPLE-0001','합계 12,500원'])assert.ok(texts.includes(expected),expected+' in '+texts.join(' | '));
    const date=result.lines.find(l=>l.text.startsWith('발행일'));
    assert.equal(date.editable,true);assert.equal(date.font.font,'gothic');assert.ok(Math.abs(date.size-11)<.05,'font size '+date.size);
    // Table cells separated by wide gaps are separate lines.
    assert.ok(texts.includes('샘플 커피')&&texts.includes('9,000원'));
    const mark=result.lines.find(l=>l.text==='샘플');assert.equal(mark.editable,false);assert.equal(mark.reason,'rotated');
    const hidden=result.lines.find(l=>l.text.includes('숨은 인식'));assert.equal(hidden.editable,false);assert.equal(hidden.reason,'invisible');
    assert.equal(L.find(result,{x:(date.box[0]+date.box[2])/2,y:(date.box[1]+date.box[3])/2}),date);
  }finally{await pdf.destroy();}
});

test('serif sample notice matches Nanum Myeongjo; a blank page reports a scan',async()=>{
  const {pdf,result}=await analyzeFirstPage(sample('sample-notice.pdf'));
  try{const line=result.lines.find(l=>l.text.startsWith('시행일자'));assert.ok(line?.editable);assert.equal(line.font.font,'myeongjo');}
  finally{await pdf.destroy();}
  const blank=await P.PDFDocument.create();blank.addPage(vm.runInContext('[200,200]',ctx));
  const empty=await analyzeFirstPage(new Uint8Array(await blank.save()));
  try{assert.equal(empty.result.reason,'scan');}finally{await empty.pdf.destroy();}
});

test('editing the date line removes the old text and writes searchable new text, leaving the rest intact',async()=>{
  const before=sample('sample-receipt.pdf'),{a}=await editedLine('발행일: 2026-12-03 09:30');
  const after=await saveWithEdit(before,a);
  const text=await pageText(after),js=await pdfjsText(after);
  assert.ok(!text.includes('2026-11-28')&&!js.includes('2026-11-28'),'old date still extractable');
  assert.ok(text.includes('발행일: 2026-12-03 09:30')&&js.includes('발행일: 2026-12-03 09:30'),'new date not extractable: '+text);
  for(const keep of ['샘플 영수증 (시험용)','상호: 샘플상점 (가상)','영수증 번호: SAMPLE-0001','9,000원','합계 12,500원','실제 거래가 아닙니다'])assert.ok(text.includes(keep),'lost '+keep);
  const M=await mupdf,d=M.Document.openDocument(after,'application/pdf'),p=d.loadPage(0);
  try{assert.equal(p.search('2026-11-28').length,0);assert.equal(p.search('2026-12-03 09:30').length,1);}finally{p.destroy();d.destroy();}
  // Pixels outside the edited line's cover are unchanged: images, lines and other text stay.
  const [x,y,w,h]=a.lineEdit.cover,r0=await render(before),r1=await render(after);
  assert.equal(r0.w,r1.w);let changed=0,outside=0;
  for(let py=0;py<r0.h;py++)for(let px=0;px<r0.w;px++){
    const i=(py*r0.w+px)*3,diff=Math.abs(r0.data[i]-r1.data[i])+Math.abs(r0.data[i+1]-r1.data[i+1])+Math.abs(r0.data[i+2]-r1.data[i+2]);
    if(!diff)continue;changed++;
    const nx=px/r0.w,ny=py/r0.h;if(nx<x-.004||nx>x+w+.004||ny<y-.004||ny>y+h+.004)outside++;
  }
  assert.ok(changed>50,'the line did not change');assert.equal(outside,0,'pixels changed outside the edited line');
  if(process.env.PDF_LINE_EDIT_QA_DIR){fs.mkdirSync(process.env.PDF_LINE_EDIT_QA_DIR,{recursive:true});fs.writeFileSync(path.join(process.env.PDF_LINE_EDIT_QA_DIR,'sample-receipt-date-edited.pdf'),after);}
});

test('the erase follows a page rotated after editing',async()=>{
  const {a}=await editedLine('발행일: 2026-12-04');
  const doc=await P.PDFDocument.load(sample('sample-receipt.pdf'));doc.getPage(0).setRotation(P.degrees(90));
  const erased=await L.erase(doc,vm.runInContext('x=>[{rotation:90,annots:[x]}]',ctx)(a));
  const text=await pageText(new Uint8Array(await erased.save()));
  assert.ok(!text.includes('2026-11-28')&&text.includes('영수증 번호: SAMPLE-0001'),text);
});

test('longer text is condensed, then reduced, to the original line width',async()=>{
  const short=(await editedLine('발행일: 2026-12-03')).a;
  assert.deepEqual(plain(short.lineEdit.fit),{scaleX:1,scale:1});
  const {a,line}=await editedLine('발행일: 2026-12-03 09:30 (수정본, 시험용 샘플 문서의 긴 날짜 줄)');
  const width=line.x1-line.x0;
  assert.ok(a.lineEdit.fit.scaleX===.85&&a.lineEdit.fit.scale<1,'fit '+JSON.stringify(a.lineEdit.fit));
  assert.ok(Math.abs(a.nw*a.pageWidth-width)<.01,'new width '+a.nw*a.pageWidth+' vs '+width);
  // The baseline stays on the original line.
  const baseline=a.ny*a.pageHeight+a.textLayout.ascent*a.lineEdit.fit.scale;
  assert.ok(Math.abs(baseline-line.baseline)<.01);
  const tooLong={...a,lineEdit:{...a.lineEdit},text:'가'.repeat(200)};
  const {font}=await T.load(a.font),layout=T.layout(font,tooLong.text,a.fontSize,1.3,Infinity);
  assert.throws(()=>L.fit(tooLong,layout),/너무 작아집니다/);
});

test('a missing original line stops the save instead of covering it',async()=>{
  const {a}=await editedLine('발행일: 2026-12-03');
  a.lineEdit.erase=[.5,.9,.2,.01];
  await assert.rejects(saveWithEdit(sample('sample-receipt.pdf'),a),/원래 글자를 찾지 못해/);
});

test('helpers: rotation, font matching, invisible fonts and unchanged edits',()=>{
  for(const r of [0,90,180,270]){const rect=[.1,.2,.3,.05],there=L.rotateRect(rect,r),back=L.rotateRect(there,(360-r)%360);back.forEach((v,i)=>assert.ok(Math.abs(v-rect[i])<1e-12));}
  assert.deepEqual(plain(L.rotateRect([.1,.2,.3,.05],90)),[.75,.1,.05,.3]);
  assert.equal(L.matchFont({name:'ABCDEF+NanumMyeongjo'}).font,'myeongjo');
  assert.equal(L.matchFont({name:'Batang'}).font,'myeongjo');
  assert.equal(L.matchFont({name:'Hana2-Bold',bold:true}).font,'hana-bold');
  assert.equal(L.matchFont({name:'MalgunGothic-Bold'}).font,'gothic');assert.equal(L.matchFont({name:'MalgunGothic-Bold'}).bold,true);
  assert.equal(L.matchFont({name:'Helvetica',fallbackName:'sans-serif'}).font,'gothic');
  assert.equal(L.matchFont({name:'Times-Italic',fallbackName:'serif'}).italic,true);
  const OPS={save:1,restore:2,setFont:3,setTextRenderingMode:4,showText:5,showSpacedText:6,nextLineShowText:7,nextLineSetSpacingShowText:8};
  // Restore returns to render mode 3, so font C is drawn invisibly too; D is visible.
  const hidden=L.invisibleFonts({fnArray:[3,4,5,1,3,4,5,2,3,5,4,3,5],argsArray:[['A'],[3],[],[],['B'],[7],[],[],['C'],[],[0],['D'],[]]},OPS);
  assert.deepEqual([...hidden].sort(),['A','B','C']);
  const glyphs=t=>[[...t].map(unicode=>({unicode}))];
  const items=L.hiddenItems({items:[{str:'보임'},{str:' '},{str:'숨김'}]},{fnArray:[5,4,5],argsArray:[glyphs('보임'),[3],glyphs('숨김')]},OPS);
  assert.deepEqual([...items],[2]);
  assert.equal(L.hiddenItems({items:[{str:'fi'}]},{fnArray:[5],argsArray:[glyphs('ﬁ')]},OPS),null);
  const a=L.draft({text:'샘플',size:10,x0:10,x1:30,top:5,bottom:16,baseline:14,font:{font:'gothic',bold:false,italic:false,sourceName:'X'},erase:[0,0,1,1],cover:[0,0,1,1]},{id:'x',width:100,height:100});
  assert.equal(L.unchanged(a),true);a.color='#ff0000';assert.equal(L.unchanged(a),false);a.color='#222222';a.text='샘플 ';assert.equal(L.unchanged(a),true);a.text='샘풀';assert.equal(L.unchanged(a),false);
});

// Review fixes (PR #69): every case below uses an invented "SAMPLE" document.
async function forcedEdit(bytes,find,text){
  const {pdf,result}=await analyzeFirstPage(bytes);
  try{
    const line=result.lines.find(l=>l.text.startsWith(find));assert.ok(line,'line not found: '+find);
    const a=L.draft(line,{id:'f1',width:result.width,height:result.height});
    const {font}=await T.load(a.font);a.text=text;const layout=T.layout(font,text,a.fontSize,a.lineGap,Infinity);a.textLayout=layout;L.fit(a,layout);
    return {a,line,result};
  }finally{await pdf.destroy();}
}
test('review 1: a line whose erase band touches other glyphs is refused, and the save step never deletes them',async()=>{
  // Sample receipt footer runs through the diagonal "샘플" watermark.
  const receipt=sample('sample-receipt.pdf'),footer=await forcedEdit(receipt,'이 문서는','수정한 가상 안내문');
  assert.equal(footer.line.editable,false);assert.equal(footer.line.reason,'overlap');
  await assert.rejects(saveWithEdit(receipt,footer.a),/다른 글자/);
  // Two 12pt lines with baselines 6pt apart.
  const tight=await makePdf(async(P,doc,page,name)=>setContent(P,doc,page,`BT ${name} 12 Tf 40 300 Td (SAMPLE FIRST) Tj ET BT ${name} 12 Tf 40 294 Td (SAMPLE SECOND) Tj ET`));
  const second=await forcedEdit(tight,'SAMPLE SECOND','SAMPLE NEW');
  assert.equal(second.line.reason,'overlap');
  await assert.rejects(saveWithEdit(tight,second.a),/다른 글자/);
  // Lines with ordinary spacing on the same receipt stay editable.
  const date=footer.result.lines.find(l=>l.text.startsWith('발행일'));assert.equal(date.editable,true);
});
test('review 2: text inside an /ActualText span is refused before editing and at save',async()=>{
  const inline=await makePdf(async(P,doc,page,name)=>setContent(P,doc,page,`/Span <</ActualText (SAMPLE OLD SAMPLE KEEP)>> BDC BT ${name} 12 Tf 40 300 Td (SAMPLE OLD) Tj ET BT ${name} 12 Tf 40 270 Td (SAMPLE KEEP) Tj ET EMC BT ${name} 12 Tf 40 200 Td (SAMPLE FREE) Tj ET`));
  const old=await forcedEdit(inline,'SAMPLE OLD','SAMPLE NEW');
  assert.equal(old.line.reason,'actualtext');assert.equal(old.result.lines.find(l=>l.text==='SAMPLE KEEP').reason,'actualtext');
  assert.equal(old.result.lines.find(l=>l.text==='SAMPLE FREE').editable,true,'text outside the span stays editable');
  await assert.rejects(saveWithEdit(inline,old.a),/대체 텍스트/);
  const free=await forcedEdit(inline,'SAMPLE FREE','SAMPLE DONE'),saved=await pageText(await saveWithEdit(inline,free.a));
  assert.ok(saved.includes('SAMPLE DONE')&&!saved.includes('SAMPLE FREE')&&saved.includes('SAMPLE KEEP'),saved);
  // A named property list (/Properties) with ActualText, inside a form XObject.
  const named=await makePdf(async(P,doc,page,name)=>{
    const fonts=page.node.Resources().lookup(P.PDFName.of('Font'));
    const form=doc.context.register(doc.context.stream(`/Span /SP1 BDC BT /F1 12 Tf 40 300 Td (SAMPLE OLD) Tj ET EMC`,{Type:'XObject',Subtype:'Form',BBox:[0,0,400,400],Resources:{Font:{F1:fonts.get(name)},Properties:{SP1:{ActualText:P.PDFString.of('SAMPLE OLD')}}}}));
    page.node.Resources().set(P.PDFName.of('XObject'),doc.context.obj({FX:form}));
    setContent(P,doc,page,`q /FX Do Q BT ${name} 12 Tf 40 200 Td (SAMPLE FREE) Tj ET`);
  });
  const viaForm=await forcedEdit(named,'SAMPLE OLD','SAMPLE NEW');
  assert.equal(viaForm.line.reason,'actualtext');assert.deepEqual(plain(viaForm.result.lines.filter(l=>l.editable).map(l=>l.text)),['SAMPLE FREE']);
});
test('review 3: a page with a pending Redact annotation is refused, and the save never applies it',async()=>{
  const bytes=await makePdf(async(P,doc,page,name)=>{
    setContent(P,doc,page,`BT ${name} 12 Tf 40 340 Td (SAMPLE EDIT) Tj ET BT ${name} 12 Tf 40 60 Td (SAMPLE KEEP) Tj ET 0 0.5 0.8 rg 200 40 60 40 re f`);
    const redact=doc.context.register(doc.context.obj({Type:'Annot',Subtype:'Redact',Rect:[30,40,280,90]}));
    page.node.set(P.PDFName.of('Annots'),doc.context.obj([redact]));
  });
  const edit=await forcedEdit(bytes,'SAMPLE EDIT','SAMPLE NEW');
  assert.equal(edit.result.reason,'redact');
  await assert.rejects(saveWithEdit(bytes,edit.a),/Redact/);
});
test('review 4: one table cell edited on a page rotated 90° saves and keeps the other cells',async()=>{
  const bytes=await makePdf(async(P,doc,page,name)=>setContent(P,doc,page,['42','142','245'].map((x,i)=>`BT ${name} 12 Tf ${x} 300 Td (${i===1?'SAMPLE TWO':'SAMPLE ONE'}) Tj ET`).join(' ')));
  const cell=await forcedEdit(bytes,'SAMPLE TWO','SAMPLE NEW');
  assert.equal(cell.line.editable,true);assert.equal(cell.line.text,'SAMPLE TWO');
  for(const rotation of [0,90,180,270]){
    const text=await pageText(await saveWithEdit(bytes,cell.a,rotation));
    assert.ok(!text.includes('SAMPLE TWO')&&text.includes('SAMPLE NEW'),rotation+'° '+text);
    assert.equal((text.match(/SAMPLE ONE/g)||[]).length,2,rotation+'° lost a neighbouring cell: '+text);
  }
});
test('review 5: partial bold (boldRanges) counts as a change and survives apply',()=>{
  const line={text:'발행일: 2026-11-28',size:11,x0:10,x1:120,top:5,bottom:16,baseline:14,font:{font:'gothic',bold:false,italic:false,sourceName:'X'},erase:[0,0,1,1],cover:[0,0,1,1]};
  const a=L.draft(line,{id:'b',width:400,height:400});
  assert.equal(L.unchanged(a),true);
  Object.assign(a,T.toggleBold(a,5,9));
  assert.deepEqual(plain(a.boldRanges),[{start:5,end:9}]);
  assert.equal(L.unchanged(a),false,'bold digits were treated as no change');
});
test('re-review: an fi ligature (U+FB01) under ActualText blocks only its own line, not the date below',async()=>{
  // Title "o f fi c e" drawn with Times-Roman, code 1 mapped to the /fi glyph; /ActualText (office) on the title only.
  const ligature=String.fromCharCode(1);
  const bytes=await makePdf(async(P,doc,page,name)=>{
    const times=doc.context.register(doc.context.obj({Type:'Font',Subtype:'Type1',BaseFont:'Times-Roman',Encoding:{Type:'Encoding',BaseEncoding:'WinAnsiEncoding',Differences:[1,P.PDFName.of('fi')]}}));
    page.node.Resources().lookup(P.PDFName.of('Font')).set(P.PDFName.of('FT'),times);
    setContent(P,doc,page,`/Span <</ActualText (office)>> BDC BT /FT 24 Tf 40 340 Td (of${ligature}ce) Tj ET EMC BT ${name} 12 Tf 40 60 Td (SAMPLE DATE 2026-12-03) Tj ET`);
  });
  const {pdf,page,result}=await analyzeFirstPage(bytes);
  try{
    // Without the unnormalised content the glyph counts disagree (fi -> f + i) and the whole page would be blocked.
    const ops=await page.getOperatorList({annotationMode:ctx.pdfjsLib.AnnotationMode.DISABLE}),normal=await page.getTextContent();
    assert.equal(L.itemFlags(normal,ops,ctx.pdfjsLib.OPS,[true,false]),null,'the reproduction no longer misaligns');
    const title=result.lines.find(l=>/^of/.test(l.text)),date=result.lines.find(l=>l.text==='SAMPLE DATE 2026-12-03');
    assert.ok(title&&date,result.lines.map(l=>l.text).join(' | '));
    assert.equal(title.reason,'actualtext');
    assert.equal(date.editable,true,'date line blocked: '+date.reason);
  }finally{await pdf.destroy();}
  const edit=await forcedEdit(bytes,'SAMPLE DATE','SAMPLE DATE 2026-12-04'),saved=await pageText(await saveWithEdit(bytes,edit.a));
  assert.ok(saved.includes('SAMPLE DATE 2026-12-04')&&!saved.includes('2026-12-03'),saved);
  // The untouched title keeps its text (MuPDF may print the ligature as "offi ce").
  assert.ok(saved.replace(/\s+/g,'').includes('office'),'title lost: '+saved);
});
