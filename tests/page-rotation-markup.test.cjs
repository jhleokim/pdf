/* Markup is stored in display coordinates. Turning a page after marking it must keep
   every mark on the same content, above all the masks that delete private text. */
const test=require('node:test'),assert=require('node:assert/strict');
const {createExport,texts,pixels,ocrTool}=require('./export-harness.cjs');
const TURNS=[90,-90,180,270];
const clone=value=>JSON.parse(JSON.stringify(value));

async function source(h,sourceAngle=0){
 const P=h.P,doc=await P.PDFDocument.create(),font=await doc.embedFont(P.StandardFonts.Helvetica),page=doc.addPage(h.size(430,670));
 page.setCropBox(17,23,390,620);page.node.set(P.PDFName.of('UserUnit'),P.PDFNumber.of(1.5));page.setRotation(P.degrees(sourceAngle));
 page.drawText('SECRET-ID-NUMBER',{x:61,y:560,size:15,font});page.drawText('PUBLIC-FOOTER',{x:61,y:60,size:15,font});
 return doc.save();
}
// The mask a user draws over the text on the page as it is shown.
async function maskOver(h,entry,needle){
 const page=await h.context.docs.get(entry.docId).pdfjsDoc.getPage(entry.srcIndex+1),vp=page.getViewport({scale:1}),item=(await page.getTextContent()).items.find(i=>i.str.includes(needle));
 const [x,y]=[item.transform[4],item.transform[5]],corners=[[x-3,y-5],[x+item.width+3,y-5],[x+item.width+3,y+16],[x-3,y+16]].map(p=>vp.convertToViewportPoint(...p));
 const xs=corners.map(p=>p[0]/vp.width),ys=corners.map(p=>p[1]/vp.height);
 return {id:'mask',shape:'redaction',nx:Math.min(...xs),ny:Math.min(...ys),nw:Math.max(...xs)-Math.min(...xs),nh:Math.max(...ys)-Math.min(...ys)};
}

test('a mask drawn before a page turn still deletes the same text from the saved file',async()=>{
 const h=createExport(),leaks=[];
 for(const angle of [0,90,180,270])for(const turn of [0,...TURNS]){
  const [page]=await h.open('source',await source(h,angle));page.annots=[await maskOver(h,page,'SECRET')];
  if(turn)h.rotate([page],turn);
  const [text]=await texts(await h.save([page]));
  if(/SECRET|NUMBER/.test(text))leaks.push(`source ${angle}°, turn ${turn}°: ${JSON.stringify(text.trim())}`);
  else assert.match(text,/PUBLIC-FOOTER/,`source ${angle}°, turn ${turn}° removed unmasked text`);
 }
 assert.deepEqual(leaks,[],'masked text is still in the saved file');
});

test('a mask hanging over the page edge covers no more and no less after the page is turned and turned back',async()=>{
 const h=createExport(),P=h.P,doc=await P.PDFDocument.create(),font=await doc.embedFont(P.StandardFonts.Helvetica),paper=doc.addPage(h.size(600,800));
 for(let n=0;n<10;n++)paper.drawText('W'+n,{x:15+n*60,y:400,size:12,font});
 const bytes=await doc.save(),mask={id:'m',shape:'redaction',nx:.82,ny:.4,nw:.32,nh:.2},near=(a,b)=>Math.abs(a-b)<1e-9;
 for(const turns of [[],[180],[90],[90,-90],[90,90,-90,-90],[270,90],[180,180]]){
  const [page]=await h.open('edge',bytes);page.annots=[clone(mask)];for(const turn of turns)h.rotate([page],turn);
  const [text]=await texts(await h.save([page]));
  assert.deepEqual([...text.matchAll(/W\d/g)].map(m=>m[0]).sort(),['W0','W1','W2','W3','W4','W5','W6','W7'],'turns '+turns);
  if(page.rotation===0)for(const key of ['nx','ny','nw','nh'])assert.ok(near(page.annots[0][key],mask[key]),key+' after '+turns+': '+page.annots[0][key]);
 }
});

const base={stroke:'#bf342e',fill:'#3b6fb6',lineWidth:4,dash:'solid',opacity:1};
const shapes={
 redaction:{shape:'redaction',nx:.1,ny:.1,nw:.5,nh:.08},
 rect:{shape:'rect',nx:.1,ny:.15,nw:.45,nh:.1,...base},
 ellipse:{shape:'ellipse',nx:.2,ny:.55,nw:.6,nh:.12,...base},
 cloud:{shape:'cloud',nx:.15,ny:.3,nw:.5,nh:.2,...base},
 'area highlight':{shape:'highlight',nx:.1,ny:.7,nw:.7,nh:.06,...base,stroke:'none',lineWidth:0},
 'text highlight':{shape:'highlight',nx:.1,ny:.2,nw:.8,nh:.1,...base,stroke:'none',lineWidth:0,quads:[{x:.3,y:0,w:.7,h:.4},{x:0,y:.6,w:.2,h:.4}]},
 arrow:{shape:'arrow',nx:.8,ny:.2,nw:-.6,nh:.25,...base,fill:null,pageWidth:300,pageHeight:500},
 image:{shape:'image',stamp:'photo',nx:.55,ny:.1,nw:.3,nh:.09,opacity:1}
};
// Turns rendered pixels counter-clockwise, back to the page before it was turned.
function turnBack(image,turn){
 const steps=(((turn%360)+360)%360)/90;let {width,height,data}=image;const channels=3;let stride=image.stride;
 for(let n=0;n<steps;n++){
  const w=height,h=width,out=new Uint8Array(w*h*channels);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const from=x*stride+(width-1-y)*channels;for(let c=0;c<channels;c++)out[(y*w+x)*channels+c]=data[from+c];}
  data=out;width=w;height=h;stride=w*channels;
 }
 return {width,height,stride,data};
}
function difference(a,b){
 assert.deepEqual([a.width,a.height],[b.width,b.height]);let changed=0;
 for(let y=0;y<a.height;y++)for(let x=0;x<a.width;x++){let delta=0;for(let c=0;c<3;c++)delta=Math.max(delta,Math.abs(a.data[y*a.stride+x*3+c]-b.data[y*b.stride+x*3+c]));if(delta>96)changed++;}
 return changed/(a.width*a.height);
}
for(const [name,shape] of Object.entries(shapes))test(name+' keeps covering the same content after every page turn',async()=>{
 const h=createExport(),P=h.P,doc=await P.PDFDocument.create(),paper=doc.addPage(h.size(300,500));
 if(name==='redaction')paper.drawRectangle({x:0,y:0,width:300,height:500,color:P.rgb(.2,.7,.3)});
 const M=await import('mupdf'),quarter=new M.Pixmap(M.ColorSpace.DeviceRGB,[0,0,60,30],false);quarter.clear(40);
 // An asymmetric picture: a mirrored or upside-down result differs from the original.
 const shade=quarter.getPixels(),stride=quarter.getStride();for(let y=0;y<30;y++)for(let x=0;x<60;x++){const left=x<20,top=y<10;shade.set(left&&top?[220,30,30]:left?[30,30,220]:top?[30,200,30]:[60,60,60],y*stride+x*3);}
 h.context.stamps.set('photo',{mime:'image/png',bytes:h.bytes(quarter.asPNG()),ratio:2});quarter.destroy();
 const bytes=await doc.save(),render=async turn=>{
  const [page]=await h.open('source',bytes);page.annots=[clone({id:'a1',...shape})];
  if(turn)h.rotate([page],turn);return turnBack(await pixels(await h.save([page])),turn);
 };
 const before=await render(0);
 for(const turn of TURNS)assert.ok(difference(before,await render(turn))<.006,`${name} left its content after a ${turn}° turn`);
});

test('typed text stays upright and undistorted while its centre follows the content',()=>{
 const h=createExport(),text={id:'t',shape:'text',text:'메모',nx:.1,ny:.2,nw:.2,nh:.05,pageWidth:300,pageHeight:500,maxWidth:200};
 const page={uid:'p',docId:'d',srcIndex:0,rotation:0,annots:[clone(text)]};h.rotate([page],90);
 const a=page.annots[0],near=(x,y)=>assert.ok(Math.abs(x-y)<1e-9,x+' ≠ '+y);
 near(a.nw*500,.2*300);near(a.nh*300,.05*500);near(a.nx+a.nw/2,1-(.2+.025));near(a.ny+a.nh/2,.1+.1);
 assert.deepEqual([a.pageWidth,a.pageHeight,a.turn],[500,300,undefined]);
 h.rotate([page],-90);const back=page.annots[0];for(const key of ['nx','ny','nw','nh','pageWidth','pageHeight'])near(back[key],text[key]);
 // Too wide for the turned page: shrink evenly instead of running off the paper.
 const wide={uid:'w',docId:'d',srcIndex:0,rotation:0,annots:[{...clone(text),nx:0,nw:.9,pageWidth:500,pageHeight:300}]};h.rotate([wide],90);
 const w=wide.annots[0];assert.ok(w.nx>=0&&w.nx+w.nw<=1+1e-9);near((w.nw*300)/(w.nh*500),(.9*500)/(.05*300));assert.equal(w.maxWidth,200);
 const long={uid:'l',docId:'d',srcIndex:0,rotation:0,annots:[{...clone(text),pageWidth:500,pageHeight:300,maxWidth:360}]};h.rotate([long],90);assert.equal(long.annots[0].maxWidth,284);
});

// Text typed on a blank page the way the text tool writes it, at a point of the page.
const LINE='서울특별시 중구 세종대로 110, 3층 총무팀',SIGN='위 내용이 사실과 다름없음을 확인하고 서명합니다. 문의: 총무팀 02-000-0000';
async function textPage(size=[595.28,841.89]){
 const h=createExport(),tool=h.textTool(),doc=await h.P.PDFDocument.create();doc.addPage(h.size(...size));
 const [page]=await h.open('blank',await doc.save()),[W,H]=size;
 return {h,tool,page,W,H,write:(text,x,y,fontSize)=>tool.write(page,{x:x/W,y:y/H},text,{fontSize}),turn:(...angles)=>angles.forEach(angle=>h.rotate([page],angle))};
}
const place=a=>[a.nx*a.pageWidth,a.ny*a.pageHeight],middle=a=>[a.nx+a.nw/2,a.ny+a.nh/2],closeTo=(a,b,message)=>a.forEach((v,i)=>assert.ok(Math.abs(v-b[i])<1e-6,`${message}: ${a} ≠ ${b}`));
const CIRCLES=[[90,90,90,90],[-90,-90,-90,-90],[90,-90],[-90,90],[180,180],[90,180,90],[270,270,180]];

test('typed text is exactly back in place when the page is turned back, also next to the page edge',async()=>{
 for(const size of [[595.28,841.89],[841.89,595.28],[300,300]]){
  const {page,W,H,write,turn}=await textPage(size);
  await write(LINE,40,40,12);await write('2026년 12월 25일 접수 완료',W-215,20,14);await write(SIGN,60,H-62,14);await write('홍길동',W/2,H/2,14);
  // The widest text a page takes is wider than the page is once it is turned.
  await write('가'.repeat(80),3,H/2,20);
  // A drag may leave a text partly outside the paper.
  (await write(LINE,40,100,12)).nx=-.03;
  const before=clone(page.annots);
  for(const angles of CIRCLES){
   turn(...angles);assert.equal(page.rotation%360,0);assert.deepEqual(clone(page.annots),before,`${size}, turned ${angles}`);
  }
  // A quarter turn twice is a half turn: a text never drifts away step by step.
  turn(90,90);const steps=page.annots.map(place);turn(180,180);assert.deepEqual(page.annots.map(place),steps);
  for(const a of page.annots)assert.ok(a.nx>=0&&a.ny>=0&&a.nx+a.nw<=1+1e-9&&a.ny+a.nh<=1+1e-9);
 }
});

test('text moved on a turned page follows its new place and keeps its size and wrap width',async()=>{
 const {page,write,turn}=await textPage([841.89,595.28]),a=await write('가'.repeat(80),3,30,20),{maxWidth}=a,size=[a.nw*841.89,a.nh*595.28];
 turn(90);assert.ok(a.nw*595.28<size[0]-1,'shrunk to the narrow page');assert.ok(a.maxWidth<maxWidth);
 a.ny=.6;const moved=clone(page.annots),[mx,my]=middle(a);                    // what a drag writes
 for(const angles of CIRCLES){turn(...angles);const back=clone(page.annots);delete back[0].turned;const was=clone(moved);delete was[0].turned;assert.deepEqual(back,was,`turned ${angles}`);}
 turn(-90);closeTo([a.nw*a.pageWidth,a.nh*a.pageHeight],size,'full size');assert.equal(a.maxWidth,maxWidth);
 const [cx,cy]=middle(a),half=a.nw/2;closeTo([cy],[1-mx],'height on the page');closeTo([cx],[Math.min(1-half,Math.max(half,my))],'distance from the edge');
});

test('text edited on a turned page is back at its corner, and stays exactly as edited on the turned page',async()=>{
 const {h,tool,page,W,H,write,turn}=await textPage(),a=await write(LINE,40,40,12),{maxWidth}=a;
 const same=(value,expected,message)=>{const [x,y]=[value,expected].map(v=>{const c=clone(v);for(const item of c)delete item.turned;return c;});assert.deepEqual(x,y,message);};
 for(const angle of TURNS){
  turn(angle);await tool.edit(page,a,[LINE+' 귀하']);const edited=clone(page.annots);
  for(const angles of CIRCLES){turn(...angles);same(page.annots,edited,`${angle}° then ${angles}`);}
  turn(-angle);closeTo(place(a),[40,40],`edited at ${angle}°`);assert.equal(a.maxWidth,maxWidth);
  closeTo([a.nw*W,a.nh*H],[a.textLayout.width,a.textLayout.height],'natural size');
  await tool.edit(page,a,[LINE]);
 }
 // Growing at the edge pushes a text away from it. Undo while typing and shortening take that back.
 for(const values of [[LINE.repeat(3),LINE],[LINE.repeat(3),null],[LINE.repeat(3),LINE+'!']]){turn(90);await tool.edit(page,a,values);turn(-90);closeTo(place(a),[40,40],'after '+values.length+' changes');await tool.edit(page,a,[LINE]);}
 // Cancelling an edit changes nothing.
 const before=clone(page.annots);turn(90);const turned=clone(page.annots);await tool.edit(page,a,[LINE.repeat(2)],false);same(page.annots,turned);turn(-90);same(page.annots,before);
 // Edited at two angles, then at home: every angle shows the same, latest text inside the page.
 turn(90);await tool.edit(page,a,['가나다']);turn(90);await tool.edit(page,a,[LINE+LINE]);const last=clone(page.annots);turn(180);closeTo(place(a),[40,40],'edited twice');turn(180);same(page.annots,last);
});

test('undo and redo between turns lead to the same places as before',async()=>{
 const {h,tool,page,write,turn}=await textPage(),a=await write(LINE,40,40,12);await write(SIGN,60,780,14);h.run('editHistory.clear()');
 const states=[clone(page.annots)],angles=[0],step=()=>{states.push(clone(page.annots));angles.push(page.rotation);};
 turn(90);step();await tool.edit(page,a,[LINE+' 귀하']);step();turn(90);step();turn(180);step();
 // What restoreDocumentHistory() puts back.
 const go=redo=>{const row=h.run('redo=>editHistory.take(redo)')(redo).state.rows[0];page.rotation=row.rotation;page.annots=structuredClone(clone(row.annots));};
 for(let i=states.length-2;i>=0;i--){go(false);assert.deepEqual([page.rotation,clone(page.annots)],[angles[i],states[i]],'undo to '+i);}
 for(let i=1;i<states.length;i++){go(true);assert.deepEqual([page.rotation,clone(page.annots)],[angles[i],states[i]],'redo to '+i);}
 go(false);turn(180);assert.deepEqual(clone(page.annots),states.at(-1),'turned again after an undo');
});

test('corrected PDF lines keep their source coordinates; undo and redo restore marks with the page angle',()=>{
 const h=createExport(),line={id:'l',shape:'text',nx:.1,ny:.2,nw:.3,nh:.04,pageWidth:300,pageHeight:500,lineEdit:{v:1,erase:[.1,.2,.3,.04]}};
 const page={uid:'p',docId:'d',srcIndex:0,rotation:0,annots:[clone(line),clone({id:'m',...shapes.redaction}),clone({id:'q',...shapes['text highlight']}),clone({id:'i',...shapes.image})]},other={uid:'o',docId:'d',srcIndex:1,rotation:0,annots:[clone(shapes.redaction)]};
 const before=clone(page.annots),untouched=clone(other);h.setPages([page,other]);h.run('rotate')([page],90);
 assert.deepEqual(clone(page.annots[0]),line);assert.deepEqual(clone(other),{...untouched,el:clone(other.el)});
 const after=clone(page.annots),state=redo=>{const entry=h.run('redo=>editHistory.take(redo)')(redo);return [entry.label,entry.state.rows[0].rotation,clone(entry.state.rows[0].annots)];};
 assert.notDeepEqual(after[1],before[1]);
 assert.deepEqual(state(false),['페이지 회전',0,before]);assert.deepEqual(state(true),['페이지 회전',90,after]);
});

test('an angle that is not a quarter turn changes neither the page nor its marks',()=>{
 const h=createExport(),page={uid:'p',docId:'d',srcIndex:0,rotation:90,annots:[clone(shapes.redaction)]},before=clone(page.annots);
 for(const angle of [NaN,Infinity,45]){h.rotate([page],angle);assert.equal(page.rotation,90);assert.deepEqual(clone(page.annots),before);}
});

// Recognizing a long document takes minutes or costs money. A turn there and back is no edit.
test('finished OCR stays valid when a page with marks is turned and turned back',async()=>{
 const {h,tool,page,write,turn}=await textPage(),ocr=ocrTool(h),lost={};let seed=7;
 const random=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648,pixel=()=>Math.floor(random()*600)/1024;   // positions on a page shown 1024 pixels high
 for(const [name,shape] of Object.entries(shapes))for(let i=0;i<40;i++){
  const ny=i%2?pixel():random()*.6,mark={...clone(shape),id:'m',nx:random()*.6,ny,nw:(shape.nw<0?-1:1)*random()*.35,nh:random()*.3};
  // As drawn, against two edges of the page, and recognized while the page lies on its side.
  if(i>30)Object.assign(mark,{nw:1-mark.nx,nh:1-mark.ny});
  page.annots=[mark];page.rotation=0;if(i%4===3)turn(90);ocr.recognize(page);
  for(const angles of CIRCLES){turn(...angles);if(ocr.stale(page)){lost[name]=(lost[name]||0)+1;break;}}
 }
 assert.deepEqual(lost,{},'recognized pages of 40 to recognize again');
 // A text also remembers where it was at the other angles. That is not part of the page.
 page.annots=[];page.rotation=0;const a=await write(LINE,40,40,12);
 for(const change of [()=>{},()=>turn(90),()=>{a.ny=.6;},()=>tool.edit(page,a,[LINE+' 귀하']),()=>turn(-90)]){
  await change();ocr.recognize(page);for(const angles of CIRCLES){turn(...angles);assert.equal(ocr.stale(page),false,`${change} then ${angles}`);}
 }
});

test('any real change of a mark or of the page still asks for recognition again',()=>{
 const h=createExport(),ocr=ocrTool(h),step=1e-6;      // a thousandth of a pixel on a page shown 1000 pixels wide
 const page={uid:'p',docId:'d',srcIndex:0,rotation:0,annots:[]},text={shape:'text',text:'메모',nx:.1,ny:.2,nw:.2,nh:.05,pageWidth:300,pageHeight:500,maxWidth:200,color:'#111111'};
 const changed=(marks,change,message)=>{Object.assign(page,{docId:'d',srcIndex:0,rotation:0,annots:clone(marks)});ocr.recognize(page);assert.equal(ocr.stale(page),false);change(page);assert.equal(ocr.stale(page),true,message);};
 for(const [name,shape] of Object.entries({...shapes,text})){
  for(const key of ['nx','ny','nw','nh'])for(const by of [step,-step])changed([shape],p=>{p.annots[0][key]+=by;},`${name}: ${key} ${by}`);
  changed([shape],p=>p.annots.pop(),name+' removed');changed([],p=>p.annots.push(clone(shape)),name+' added');changed([shape,{...shapes.rect,nx:.3}],p=>p.annots.reverse(),name+' behind another mark');
  changed([shape],p=>h.rotate([p],90),name+' on a turned page');changed([shape],p=>{h.rotate([p],90);p.annots=clone([shape]);h.rotate([p],-90);},name+' left behind by a turn');
 }
 for(const key of ['x','y','w','h'])changed([shapes['text highlight']],p=>{p.annots[0].quads[1][key]+=step;},'line of a highlight: '+key);
 changed([shapes.image],p=>{p.annots[0].turn=180;},'upside-down picture');changed([shapes.image],p=>{p.annots[0].opacity=.5;},'opacity');
 changed([shapes.rect],p=>{p.annots[0].fill='#ffffff';},'colour');changed([text],p=>{p.annots[0].text='메도';},'wording');
 changed([shapes.redaction],p=>{p.srcIndex=1;},'another page');changed([shapes.redaction],p=>{p.docId='e';},'another file');
 // The mask alone also decides whether recognized words may enter a redacted file.
 const {maskKey}=h.context.PDFPrivacy,mask=marks=>maskKey({docId:'d',srcIndex:0,rotation:0,annots:marks}),before=mask([shapes.redaction]);
 for(const key of ['nx','ny','nw','nh'])for(const by of [step,-step])assert.notEqual(mask([{...shapes.redaction,[key]:shapes.redaction[key]+by}]),before,key);
 assert.notEqual(mask([]),before);assert.notEqual(mask([shapes.redaction,shapes.redaction]),before);
});
