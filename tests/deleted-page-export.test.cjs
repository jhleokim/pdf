/* Deleting pages or saving a selection must not carry the other pages along inside
   the file, and links between the pages that stay must still work. */
const test=require('node:test'),assert=require('node:assert/strict');
const {createExport,texts,pixels,mupdf,native}=require('./export-harness.cjs');
const latin=bytes=>Buffer.from(bytes).toString('latin1');

// Pages 1..4; page 3 is the private one. Every structure that can lead from another
// page to page 3 is present, next to one that leads to page 4.
async function report(h){
 const P=h.P,N=P.PDFName.of,S=P.PDFString.of,doc=await P.PDFDocument.create(),c=doc.context,font=await doc.embedFont(P.StandardFonts.Helvetica);
 const labels=['CONTENTS','FORM PAGE','SECRET-SALARY-TABLE','APPENDIX'];
 // One shared resource dictionary for all pages, as jsPDF and FPDF write it.
 const image=mark=>c.register(c.flateStream(mark.repeat(4),{Type:'XObject',Subtype:'Image',Width:mark.length,Height:4,BitsPerComponent:8,ColorSpace:'DeviceGray'}));
 const shared=c.register(c.obj({Font:{F1:font.ref},XObject:{Im1:image('PUBLIC-PIXELS'),Im3:image('SECRET-PIXELS')}}));
 const pages=labels.map((label,i)=>{
  const page=doc.addPage(h.size(400,300));page.node.set(N('Resources'),shared);
  const draw=i===0?' q 40 0 0 40 10 10 cm /Im1 Do Q':i===2?' q 40 0 0 40 10 10 cm /Im3 Do Q':'';
  page.node.set(N('Contents'),c.register(c.stream(`BT /F1 18 Tf 30 220 Td (${label}) Tj ET${draw}`)));return page;
 });
 const [toc,form,secret,appendix]=pages,to=page=>c.obj([page.ref,N('Fit')]);
 const link=(name,entries)=>c.register(c.obj({Type:'Annot',Subtype:'Link',Rect:[10,10,60,30],NM:S(name),P:toc.ref,...entries}));
 const element=c.register(c.obj({Type:'StructElem',S:'P',Pg:secret.ref,ActualText:S('SECRET-STRUCTURE')}));
 // Named destinations: the old /Dests dictionary and the name tree.
 doc.catalog.set(N('Dests'),c.obj({oldSecret:to(secret),oldAppendix:to(appendix)}));
 doc.catalog.set(N('Names'),c.obj({Dests:{Kids:[c.register(c.obj({Limits:[S('a'),S('z')],Names:[S('appendix'),c.obj({D:to(appendix)}),S('secret-chapter'),to(secret)]}))]}}));
 const outline=c.register(c.obj({Title:S('SECRET-OUTLINE'),Dest:to(secret)}));doc.catalog.set(N('Outlines'),c.obj({Type:'Outlines',First:outline,Last:outline,Count:1}));
 const url={S:'URI',URI:S('https://example.com/')};
 toc.node.set(N('Annots'),c.obj([
  link('dest-secret',{Dest:to(secret)}),link('dest-appendix',{Dest:to(appendix)}),
  link('goto-secret',{A:{S:'GoTo',D:to(secret),SD:[element,N('Fit')]}}),link('goto-appendix',{A:c.register(c.obj({S:'GoTo',D:to(appendix),SD:[element,N('Fit')]}))}),
  link('name-secret',{Dest:S('secret-chapter')}),link('name-appendix',{A:{S:'GoTo',D:S('appendix')}}),
  link('old-secret',{Dest:N('oldSecret')}),link('old-appendix',{Dest:N('oldAppendix')}),
  link('number-appendix',{Dest:[3,N('Fit')]}),link('self',{Dest:to(toc)}),link('web',{A:url}),
  link('web-then-secret',{A:{...url,Next:[c.obj({S:'GoTo',D:to(secret)})]}}),
  link('article',{A:{S:'Thread',D:c.obj(0),B:c.obj(0)}})
 ]));
 toc.node.set(N('AA'),c.obj({O:{S:'GoTo',D:to(secret)}}));
 // An article that runs from page 2 to page 3.
 const thread=c.nextRef(),bead1=c.nextRef(),bead2=c.nextRef();
 c.assign(thread,c.obj({F:bead1,I:{Title:S('SECRET-ARTICLE')}}));c.assign(bead1,c.obj({T:thread,N:bead2,V:bead2,P:form.ref,R:[0,0,9,9]}));c.assign(bead2,c.obj({N:bead1,V:bead1,P:secret.ref,R:[0,0,9,9]}));
 form.node.set(N('B'),c.obj([bead1]));secret.node.set(N('B'),c.obj([bead2]));
 // One field with a widget on pages 2 and 3, and a field that exists only on page 3.
 const look=text=>c.register(c.stream(`BT /F1 9 Tf (${text}) Tj ET`,{Type:'XObject',Subtype:'Form',BBox:[0,0,80,20],Resources:shared}));
 const root=c.nextRef(),name=c.nextRef(),pay=c.nextRef(),here=c.nextRef(),there=c.nextRef();
 const widget=(ref,page,parent,text)=>c.assign(ref,c.obj({Type:'Annot',Subtype:'Widget',Rect:[10,100,90,120],P:page.ref,Parent:parent,AP:{N:look(text)}}));
 widget(here,form,name,'FIELD-HERE');widget(there,secret,name,'SECRET-WIDGET');
 c.assign(name,c.obj({FT:'Tx',T:S('name'),V:S('KEPT-VALUE'),Parent:root,Kids:[here,there]}));
 c.assign(pay,c.obj({Type:'Annot',Subtype:'Widget',FT:'Tx',T:S('SECRET-FIELD'),V:S('SECRET-VALUE'),Parent:root,Rect:[1,1,9,9],P:secret.ref,AP:{N:look('SECRET-PAY')}}));
 c.assign(root,c.obj({T:S('sheet'),Kids:[name,pay]}));doc.catalog.set(N('AcroForm'),c.obj({Fields:[root]}));
 const note=c.register(c.obj({Type:'Annot',Subtype:'Text',Rect:[5,5,9,9],Contents:S('SECRET-NOTE'),P:secret.ref})),popup=c.nextRef(),memo=c.nextRef();
 c.assign(memo,c.obj({Type:'Annot',Subtype:'Text',Rect:[5,5,9,9],Contents:S('KEPT-NOTE'),Popup:popup,P:form.ref}));c.assign(popup,c.obj({Type:'Annot',Subtype:'Popup',Rect:[5,5,9,9],Parent:memo,P:form.ref}));
 const button=c.register(c.obj({Type:'Annot',Subtype:'Widget',FT:'Btn',T:S('button'),Rect:[1,1,9,9],P:form.ref,A:{S:'Hide',T:[note,memo],Next:{S:'SubmitForm',F:S('x'),Fields:[pay,name]}}}));
 form.node.set(N('Annots'),c.obj([here,memo,popup,button]));secret.node.set(N('Annots'),c.obj([there,pay,note]));
 return doc.save({useObjectStreams:false});
}
async function dump(bytes){
 const h=createExport(),P=h.P,doc=await P.PDFDocument.load(h.bytes(bytes)),N=P.PDFName.of,objects=[...doc.context.enumerateIndirectObjects()];
 const strings=objects.map(([,o])=>{if(!(o instanceof P.PDFRawStream))return String(o);try{return o.dict+latin(P.decodePDFRawStream(o).decode());}catch(_){return String(o.dict);}});
 const refs=doc.getPages().map(p=>String(p.ref)),links={};let strayAnnotations=0;
 for(const [index,page] of doc.getPages().entries())for(const a of page.node.Annots()?.asArray().map(v=>doc.context.lookup(v))||[]){
  if(String(a.get(N('P')))!==refs[index])strayAnnotations++;                    // /P names another page
  const label=a.lookup(N('NM'))?.asString();if(!label)continue;
  const action=a.lookup(N('A')),dest=a.lookup(N('Dest'))||action?.lookup(N('D'));
  links[label]=dest instanceof P.PDFArray?refs.indexOf(String(dest.get(0)))+1:String(dest||action?.get(N('S')));
 }
 return {pages:doc.getPageCount(),strayAnnotations,pageObjects:objects.filter(([,o])=>o instanceof P.PDFDict&&String(o.get(N('Type')))==='/Page').length,secrets:strings.filter(s=>/SECRET/.test(s)),all:strings.join('\n'),links};
}
const appendixAt=n=>({'dest-appendix':n,'goto-appendix':n,'name-appendix':n,'old-appendix':n,'number-appendix':n,self:1,web:'/URI','web-then-secret':'/URI'});

test('no object of a deleted page survives through links, names, articles, structure, fields or shared resources',async()=>{
 const h=createExport(),pages=await h.open('report',await report(h)),kept=pages.filter(p=>p.srcIndex!==2),saved=await h.save(kept);
 assert.match((await texts(saved)).join('|'),/CONTENTS[\s\S]*FORM PAGE[\s\S]*APPENDIX/);
 const out=await dump(saved);
 assert.deepEqual({pages:out.pages,pageObjects:out.pageObjects,strayAnnotations:out.strayAnnotations,secrets:out.secrets.map(s=>s.match(/SECRET[-A-Z]*/g).join())},{pages:3,pageObjects:3,strayAnnotations:0,secrets:[]});
 assert.ok(!out.all.includes('PDFStudio'),'internal page marks must not reach the file');
 assert.deepEqual(out.links,appendixAt(3));
 for(const text of ['PUBLIC-PIXELS','KEPT-VALUE','KEPT-NOTE','FIELD-HERE'])assert.ok(out.all.includes(text),text+' belongs to a page that stays');
});

test('the other save formats start from the same clean file',async()=>{
 const h=createExport(),pages=await h.open('report',await report(h)),saved=await h.save(pages.filter(p=>p.srcIndex!==2));
 const flat=await dump((await (await native).flatten({bytes:saved.slice()})).bytes);assert.deepEqual([flat.pageObjects,flat.secrets.length],[3,0]);
 const image=await (await native).rasterize({bytes:saved.slice(),options:{dpi:72,text:true}});assert.equal(image.pages.length,3);assert.ok(!JSON.stringify(image.pages.map(p=>p.words)).includes('SECRET'));
 // Masking another page keeps deleting everything it deleted before.
 const masked=pages.filter(p=>p.srcIndex!==2);masked[0]={...masked[0],annots:[{shape:'redaction',nx:.8,ny:.8,nw:.1,nh:.1}]};
 const clean=await dump(await h.save(masked));assert.deepEqual([clean.pageObjects,clean.secrets.length],[3,0]);
});

test('links follow their pages through reordering, copies and merged files',async()=>{
 const h=createExport(),bytes=await report(h),[toc,form,secret,appendix]=await h.open('report',bytes);
 assert.deepEqual((await dump(await h.save([appendix,toc]))).links,{...appendixAt(1),self:2});
 // Nothing was deleted from this file, so every target must be found again.
 const [other]=await h.open('other',await (async()=>{const d=await h.P.PDFDocument.create();d.addPage(h.size(200,200));return d.save();})());
 const merged=await dump(await h.save([other,toc,form,secret,appendix]));
 assert.equal(merged.pageObjects,5);
 assert.deepEqual(merged.links,{...appendixAt(5),self:2,'dest-secret':4,'goto-secret':4,'name-secret':4,'old-secret':4});
 // A repeated page links to itself, not to its first copy.
 const twice=await h.save([toc,appendix,{...toc,uid:'copy'}]),d=await h.P.PDFDocument.load(h.bytes(twice)),N=h.P.PDFName.of,own=d.getPage(2).node.Annots().asArray().map(v=>d.context.lookup(v)).find(a=>a.lookup(N('NM'))?.asString()==='self');
 assert.equal(String(own.lookup(N('Dest')).get(0)),String(d.getPage(2).ref));
 assert.equal((await dump(twice)).pageObjects,3);
});

test('a page listed twice in the file can lose either place, and its links stay on what is left',async()=>{
 // PyMuPDF copy_page() writes this: pages 1 and 4 are one and the same object.
 const h=createExport(),P=h.P,N=P.PDFName.of,doc=await P.PDFDocument.create(),font=await doc.embedFont(P.StandardFonts.Helvetica),labels=['ONE','TWO','THREE'];
 const pages=labels.map(label=>{const page=doc.addPage(h.size(200,200));page.drawText(label,{x:20,y:100,size:12,font});return page;});
 pages.forEach((page,from)=>page.node.set(N('Annots'),doc.context.obj([...pages,3].map((to,i)=>({Type:'Annot',Subtype:'Link',NM:P.PDFString.of(`${from}-${i}`),Rect:[0,0,9,9],Dest:[to.ref||to,N('Fit')]})))));
 const root=doc.catalog.lookup(N('Pages')),kids=root.lookup(N('Kids')).asArray();root.set(N('Kids'),doc.context.obj([kids[0],kids[1],kids[2],kids[0]]));root.set(N('Count'),P.PDFNumber.of(4));
 const list=await h.open('twice',await doc.save()),at=[0,1,2,0];assert.equal(list.length,4);
 for(const chosen of [[1,2,3],[0,1,2],[3],[0],[2,3],[3,1],[3,2,1],[1,2],[3,0,1]]){
  const saved=await h.save(chosen.map(i=>list[i])),out=await dump(saved),shown=chosen.map(i=>at[i]);
  assert.deepEqual((await texts(saved)).map(text=>text.trim()),shown.map(i=>labels[i]),String(chosen));assert.equal(out.pageObjects,chosen.length,String(chosen));
  for(const from of new Set(shown))for(let i=0;i<4;i++){const link=out.links[`${from}-${i}`];assert.equal(link&&shown[link-1],shown.includes(at[i])?at[i]:undefined,`${chosen}: link ${from}-${i}`);}
 }
});

test('a PDF reader resolves the remaining links to the right pages',async()=>{
 const h=createExport(),pages=await h.open('report',await report(h)),saved=await h.save(pages.filter(p=>p.srcIndex!==2)),M=await mupdf,doc=M.Document.openDocument(saved,'application/pdf'),page=doc.loadPage(0);
 try{
  const targets=page.getLinks().map(link=>link.isExternal()?link.getURI():doc.resolveLink(link)+1);
  assert.deepEqual(targets.sort(),[1,3,3,3,3,3,'https://example.com/','https://example.com/']);
 }finally{page.destroy();doc.destroy();}
});

test('layered documents keep their layers and drop deleted pages as well',async()=>{
 const h=createExport(),P=h.P,N=P.PDFName.of,doc=await P.PDFDocument.create(),pages=['ONE','SECRET-TWO','THREE'].map(label=>{const page=doc.addPage(h.size(300,300));page.node.set(N('Contents'),doc.context.register(doc.context.stream(`% ${label}\n`)));return page;});
 const layer=doc.context.register(doc.context.obj({Type:'OCG',Name:P.PDFString.of('Header')}));doc.catalog.set(N('OCProperties'),doc.context.obj({OCGs:[layer],D:{OFF:[layer]}}));
 pages[0].node.set(N('Annots'),doc.context.obj([1,2].map(i=>doc.context.obj({Type:'Annot',Subtype:'Link',NM:P.PDFString.of('to'+(i+1)),Rect:[0,0,9,9],Dest:[pages[i].ref,N('Fit')]}))));
 const list=await h.open('layers',await doc.save()),out=await dump(await h.save([list[0],list[2]]));
 assert.deepEqual([out.pageObjects,out.secrets,out.links],[2,[],{to3:2}]);assert.match(out.all,/\/OCProperties/);
});

test('pictures the remaining pages draw survive a shared dictionary, also through old forms and escaped names',async()=>{
 const h=createExport(),P=h.P,N=P.PDFName.of,doc=await P.PDFDocument.create(),c=doc.context,pages=[0,1,2,3].map(()=>doc.addPage(h.size(200,200)));
 const image=(mark,grey)=>c.register(c.flateStream(String.fromCharCode(grey).repeat(16),{Type:'XObject',Subtype:'Image',Width:4,Height:4,BitsPerComponent:8,ColorSpace:'DeviceGray',Mark:P.PDFString.of(mark)}));
 // No /Resources of its own: the form draws Inner from the page resources.
 const form=c.register(c.stream('q 60 0 0 60 100 20 cm /Inner Do Q',{Type:'XObject',Subtype:'Form',BBox:[0,0,200,200]}));
 const shared=c.register(c.obj({XObject:{'A B':image('SPACED',30),Old:form,Inner:image('INNER',60),Both:image('BOTH',90),Only:image('ONLY-DELETED',120)}}));
 const draw=['q 60 0 0 60 20 20 cm /A#20B Do Q /Old Do','q 60 0 0 60 20 100 cm /Both Do Q','/Old Do q 9 0 0 9 9 9 cm /A#20B Do Q q 9 0 0 9 9 9 cm /Both Do Q q 9 0 0 9 9 9 cm /Only Do Q',''];
 pages.forEach((page,i)=>{page.node.set(N('Resources'),shared);page.node.set(N('Contents'),c.register(c.stream(draw[i])));});
 const bytes=await doc.save(),list=await h.open('shared',bytes),saved=await h.save([list[0],list[1],list[3]]),{all}=await dump(saved);
 for(const mark of ['SPACED','INNER','BOTH'])assert.ok(all.includes(mark),mark);assert.ok(!all.includes('ONLY-DELETED'));
 for(const [from,to] of [[0,0],[1,1],[3,2]])assert.deepEqual((await pixels(saved,{page:to})).data,(await pixels(bytes,{page:from})).data,`page ${from+1} looks different`);
 // Content that cannot be read may draw anything, so nothing is dropped for it.
 pages[0].node.set(N('Contents'),c.register(c.stream('unknown',{Filter:'JPXDecode'})));
 const [first,second]=await h.open('odd',await doc.save());assert.ok((await dump(await h.save([first,second]))).all.includes('ONLY-DELETED'));
});

for(const glyphs of [false,'without resources','with shared resources'])test('pictures that only a stamp, a check mark, a soft mask or a form draws stay on the remaining page'+(glyphs?', next to picture fonts '+glyphs:''),async()=>{
 const h=createExport(),P=h.P,N=P.PDFName.of,doc=await P.PDFDocument.create(),c=doc.context,[page,deleted]=[0,1].map(()=>doc.addPage(h.size(200,200)));
 const image=(mark,grey)=>c.register(c.flateStream(String.fromCharCode(grey).repeat(16),{Type:'XObject',Subtype:'Image',Width:4,Height:4,BitsPerComponent:8,ColorSpace:'DeviceGray',Mark:P.PDFString.of(mark)}));
 const draw=(name,extra)=>c.register(c.stream(`q 40 0 0 40 0 0 cm /${name} Do Q`,{Type:'XObject',Subtype:'Form',BBox:[0,0,200,200],...extra}));
 const shared=c.nextRef(),group={S:'Transparency',CS:'DeviceGray'},mask=form=>c.register(c.obj({SMask:{S:'Luminosity',G:form}}));
 const type3=name=>c.register(c.obj({Type:'Font',...glyphs==='with shared resources'?{Resources:shared}:{},Subtype:'Type3',FontBBox:[0,0,1,1],FontMatrix:[1,0,0,1,0,0],Encoding:{Differences:[97,N('a')]},FirstChar:97,LastChar:97,Widths:[1],CharProcs:{a:c.register(c.stream(`1 0 d0 /${name} Do`))}}));
 const font=name=>c.register(c.obj({Type:'Font',Subtype:'Type1',BaseFont:'Helvetica',ToUnicode:c.register(c.stream('% '+name))}));
 // Nothing on the first page but the marked content says which of these pictures it needs.
 c.assign(shared,c.obj({
  XObject:{Stamp:image('IN-STAMP',30),Check:image('IN-CHECK',60),Mask:image('IN-MASK',90),Glyph:image('IN-GLYPH',120),Lost:image('IN-FORM',150),Bare:draw('Lost',{Resources:{}}),
   Page2:image('OTHER-PAGE',180),Mask2:image('OTHER-MASK',200),Glyph2:image('OTHER-GLYPH',220),Shown:image('SAME-NAME',240)},
  ExtGState:{Soft:mask(draw('Mask',{Group:group})),Soft2:mask(draw('Mask2',{Group:group,Resources:shared}))},
  Pattern:{P2:c.register(c.obj({PatternType:2,Mark:P.PDFString.of('OTHER-PATTERN'),Shading:{ShadingType:2,ColorSpace:'DeviceGray',Coords:[0,0,9,9],Function:{FunctionType:2,Domain:[0,1],N:1}}}))},
  Shading:{S2:c.register(c.obj({ShadingType:2,Mark:P.PDFString.of('OTHER-SHADING'),ColorSpace:'DeviceGray',Coords:[0,0,9,9],Function:{FunctionType:2,Domain:[0,1],N:1}}))},
  Font:{...glyphs?{T:type3('Glyph'),T2:type3('Glyph2')}:{},Letters:font('ITS-LETTERS'),Letters2:font('OTHER-LETTERS')}
 }));
 for(const p of [page,deleted])p.node.set(N('Resources'),shared);
 page.node.set(N('Contents'),c.register(c.stream('/Bare Do q /Soft gs 0 0 40 40 re f Q BT /T 40 Tf 100 20 Td (a) Tj /Letters 9 Tf (b) Tj ET')));
 deleted.node.set(N('Contents'),c.register(c.stream('/Page2 Do /Shown Do /Soft2 gs /S2 sh /Pattern cs /P2 scn 0 0 9 9 re f BT /T2 40 Tf (a) Tj /Letters2 9 Tf (b) Tj ET')));
 // These appearances have no /Resources of their own; viewers take the names from the page.
 page.node.set(N('Annots'),c.obj([
  {Type:'Annot',Subtype:'Stamp',Rect:[20,120,60,160],F:4,AP:{N:draw('Stamp',{BBox:[0,0,40,40]})}},
  {Type:'Annot',Subtype:'Widget',FT:'Btn',T:P.PDFString.of('box'),Rect:[100,120,140,160],F:4,AS:'On',AP:{N:{On:draw('Check',{BBox:[0,0,40,40]}),Off:draw('Nothing',{BBox:[0,0,40,40]})}}},
  // This one brings its own picture of that name, so the page's picture is another page's.
  {Type:'Annot',Subtype:'Stamp',Rect:[150,150,190,190],F:4,AP:{N:draw('Shown',{BBox:[0,0,40,40],Resources:{XObject:{Shown:image('OWN-PICTURE',10)}}})}}
 ].map(entries=>c.register(c.obj(entries)))));
 const bytes=await doc.save(),list=await h.open('looks',bytes),saved=await h.save([list[0]]),{all}=await dump(saved);
 for(const mark of ['IN-STAMP','IN-CHECK','IN-MASK',...glyphs?['IN-GLYPH']:[],'IN-FORM','OWN-PICTURE','ITS-LETTERS'])assert.ok(all.includes(mark),mark+' is needed by the page that stays');
 assert.ok(Buffer.from((await pixels(saved)).data).equals(Buffer.from((await pixels(bytes)).data)),'the remaining page looks different');
 for(const mark of ['OTHER-PAGE','OTHER-MASK','OTHER-SHADING','OTHER-PATTERN','OTHER-GLYPH','OTHER-LETTERS','SAME-NAME'])assert.ok(!all.includes(mark),mark+' belongs to the deleted page');

 const other=await dump(await h.save([list[1]]));for(const mark of ['OTHER-PAGE','OTHER-MASK',...glyphs?['OTHER-GLYPH']:[],'OTHER-LETTERS','SAME-NAME'])assert.ok(other.all.includes(mark),mark);for(const mark of ['IN-STAMP','IN-CHECK','IN-MASK','IN-GLYPH','IN-FORM','OWN-PICTURE','ITS-LETTERS'])assert.ok(!other.all.includes(mark),mark);
});

test('an unedited complete document keeps its form, outline and named destinations untouched',async()=>{
 const h=createExport(),pages=await h.open('report',await report(h)),out=await dump(await h.save(pages));
 assert.equal(out.pageObjects,4);for(const part of ['SECRET-OUTLINE','SECRET-ARTICLE','SECRET-WIDGET','secret-chapter'])assert.ok(out.all.includes(part),part);
});
