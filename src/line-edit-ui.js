/* Basic '글자 고치기' mode: line guides, picking and the shared inline text editor. */
let lineEditState=null,lineEditToken=0,lineEditResume=false,lineEditPicking=false;
const lineEditCache=new WeakMap();
const lineEditPage=()=>pages.find(p=>p.uid===previewUid);
// One parsed copy per source, used to read marked-content properties of its pages.
const lineEditParsed=new WeakMap();
function lineEditSource(source){
  if(!lineEditParsed.has(source)){const task=PDFLib.PDFDocument.load(source.libBytes,{updateMetadata:false});lineEditParsed.set(source,task);task.catch(()=>lineEditParsed.delete(source));}
  return lineEditParsed.get(source);
}
function lineEditAnalysis(p){
  const source=docs.get(p.docId);if(!source)return Promise.reject(Error('원본 문서를 찾지 못했습니다.'));
  let map=lineEditCache.get(source);if(!map)lineEditCache.set(source,map=new Map());
  if(!map.has(p.srcIndex)){
    const task=(async()=>{
      try{await PDFPrivacy.assertSupportedSource(source);}
      catch(e){if(e.code==='PRIVACY_OPTIONAL_CONTENT')return {lines:[],reason:'layers'};throw e;}
      const page=await source.pdfjsDoc.getPage(p.srcIndex+1),viewport=page.getViewport({scale:1,rotation:page.rotate});
      // The operator list resolves the page fonts in commonObjs and exposes Tr 3/7.
      // Annotation appearances are left out so its glyphs align with the text content.
      // `raw` keeps ligatures (U+FB01 etc.) unnormalised to align glyphs with items.
      const [content,raw,ops,annotations,parsed]=await Promise.all([page.getTextContent(),page.getTextContent({disableNormalization:true}),page.getOperatorList({annotationMode:pdfjsLib.AnnotationMode.DISABLE}),page.getAnnotations(),lineEditSource(source).catch(()=>null)]);
      const fonts=new Map();
      for(const item of content.items)if(item.fontName&&!fonts.has(item.fontName)){let font=null;try{font=page.commonObjs.get(item.fontName);}catch(_){}fonts.set(item.fontName,font);}
      // ActualText spans keep the old wording extractable after the glyphs are erased.
      // If the page cannot be parsed here, the save step still refuses such lines.
      let marked={flags:[],any:false};try{if(parsed)marked=PDFLineEdit.actualTextShows(PDFLib,parsed,parsed.getPage(p.srcIndex).node);}catch(_){}
      const flags=PDFLineEdit.itemFlags(content,ops,pdfjsLib.OPS,marked.flags,raw),invisible=PDFLineEdit.invisibleFonts(ops,pdfjsLib.OPS);
      return {...PDFLineEdit.analyze(content,viewport,{fonts,hidden:flags?.hidden??null,actual:flags?.actual??null,actualAny:!flags&&marked.any,invisible,annotations}),unit:page.userUnit||1,page};
    })();
    map.set(p.srcIndex,task);task.catch(()=>map.delete(p.srcIndex));
  }
  return map.get(p.srcIndex);
}
function syncLineEditMode(){
  const active=annoStyle.tool==='textfix',p=lineEditPage(),hint=$('lineEditHint');
  $('pvOverlay').classList.toggle('line-edit-mode',active);
  hint.hidden=!active||!p;if(hint.hidden)return;
  const reasons=PDFLineEdit.reasons;
  if(p.rotation){hint.textContent=reasons.rotatedPage;return;}
  if(lineEditState?.uid===p.uid&&lineEditState.docId===p.docId&&lineEditState.srcIndex===p.srcIndex){
    const editable=lineEditState.lines.filter(l=>l.editable).length;
    hint.textContent=lineEditState.reason?reasons[lineEditState.reason]:editable?'초록 테두리 줄을 누르면 고칠 수 있습니다 · '+editable+'줄':reasons[lineEditState.lines[0]?.reason]||reasons.scan;
    return;
  }
  hint.textContent='고칠 수 있는 줄을 찾는 중…';
  const token=++lineEditToken;
  lineEditAnalysis(p).then(result=>{
    if(token!==lineEditToken||lineEditPage()!==p)return;
    lineEditState={...result,uid:p.uid,docId:p.docId,srcIndex:p.srcIndex};
    syncLineEditMode();renderAnnots();
  },e=>{if(token===lineEditToken)hint.textContent='글자 정보를 읽지 못했습니다. '+(e.message||'');});
}
function lineEditGuides(w,h){
  const p=lineEditPage();
  if(annoStyle.tool!=='textfix'||!p||p.rotation||lineEditState?.uid!==p.uid)return [];
  return lineEditState.lines.map(line=>{
    const [x0,y0,x1,y1]=line.box,r=document.createElementNS(SVGNS,'rect');
    for(const [k,v] of Object.entries({x:x0*w,y:y0*h,width:(x1-x0)*w,height:(y1-y0)*h,rx:2}))r.setAttribute(k,v);
    // A page-wide reason (pending Redact, layers) blocks every line on the page.
    const editable=line.editable&&!lineEditState.reason;
    r.setAttribute('class','line-edit-guide'+(editable?'':' blocked'));
    const title=document.createElementNS(SVGNS,'title');title.textContent=editable?'고치기: '+line.text:PDFLineEdit.reasons[lineEditState.reason||line.reason];r.appendChild(title);
    return r;
  });
}
function lineEditColors(data,width,height){
  const at=(x,y)=>(y*width+x)*4,bins=new Map();
  const border=[];for(let x=0;x<width;x++)border.push(at(x,0),at(x,height-1));for(let y=0;y<height;y++)border.push(at(0,y),at(width-1,y));
  for(const i of border){const k=(data[i]>>4)<<8|(data[i+1]>>4)<<4|data[i+2]>>4,b=bins.get(k)||{n:0,r:0,g:0,b:0};b.n++;b.r+=data[i];b.g+=data[i+1];b.b+=data[i+2];bins.set(k,b);}
  const bg=[...bins.values()].sort((a,b)=>b.n-a.n)[0]||{n:1,r:255,g:255,b:255},back=[bg.r/bg.n,bg.g/bg.n,bg.b/bg.n];
  const hex=c=>'#'+c.map(v=>Math.round(Math.max(0,Math.min(255,v))).toString(16).padStart(2,'0')).join('');
  let max=0;const dist=new Float32Array(width*height);
  for(let i=0,j=0;i<data.length;i+=4,j++){dist[j]=Math.hypot(data[i]-back[0],data[i+1]-back[1],data[i+2]-back[2]);if(dist[j]>max)max=dist[j];}
  if(max<40)return {background:hex(back)};
  const sum=[0,0,0];let n=0;
  for(let j=0;j<dist.length;j++)if(dist[j]>=max*.75){sum[0]+=data[j*4];sum[1]+=data[j*4+1];sum[2]+=data[j*4+2];n++;}
  return {background:hex(back),color:hex(sum.map(v=>v/n))};
}
async function sampleLineColors(page,line){
  const pad=line.size*.12,x=line.x0-pad,y=line.top,w=line.x1-line.x0+pad*2,h=line.bottom-line.top;
  const scale=Math.max(1,Math.min(8,48/line.size,2400/w));
  const canvas=document.createElement('canvas');canvas.width=Math.max(2,Math.ceil(w*scale));canvas.height=Math.max(2,Math.ceil(h*scale));
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  try{
    await page.render({canvasContext:ctx,viewport:page.getViewport({scale,rotation:page.rotate,offsetX:-x*scale,offsetY:-y*scale})}).promise;
    return lineEditColors(ctx.getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height);
  }finally{canvas.width=canvas.height=0;}
}
const lineEditInside=([x,y,w,h],pt)=>pt.x>=x&&pt.x<=x+w&&pt.y>=y&&pt.y<=y+h;
async function pickLineEdit(point){
  if(lineEditPicking||textOpening||document.body.classList.contains('is-busy'))return;
  const p=lineEditPage();if(!p)return;
  const reasons=PDFLineEdit.reasons;
  if(p.rotation){toast(reasons.rotatedPage,true);return;}
  const existing=(p.annots||[]).find(a=>a.lineEdit&&lineEditInside(a.lineEdit.cover,point));
  if(existing){lineEditResume=true;await openTextEditor(null,existing);return;}
  lineEditPicking=true;
  try{
    const state=await lineEditAnalysis(p);
    if(lineEditPage()!==p||annoStyle.tool!=='textfix')return;
    if(state.reason){toast(reasons[state.reason],true);return;}
    const line=PDFLineEdit.find(state,point);
    if(!line){toast(reasons.none);return;}
    if(!line.editable){toast(reasons[line.reason],true);return;}
    const colors=await sampleLineColors(state.page,line).catch(()=>({}));
    if(lineEditPage()!==p||annoStyle.tool!=='textfix')return;
    const draft=PDFLineEdit.draft(line,{id:'a'+(++annoUidSeq),width:state.width,height:state.height,unit:state.unit,...colors});
    lineEditResume=true;
    await openTextEditor(null,null,draft);
    if(!textEditing||textEditing.a!==draft)lineEditResume=false;
  }catch(e){lineEditResume=false;toast(e.message||'글자를 고칠 준비를 하지 못했습니다.',true);}
  finally{lineEditPicking=false;}
}
// Return to the mode after applying or cancelling, unless another tool was chosen.
function resumeLineEditMode(){
  if(!lineEditResume)return;lineEditResume=false;
  queueMicrotask(()=>{if(annoStyle.tool==='none'&&!textEditing&&previewUid&&(typeof proMode==='undefined'||proMode==='basic'))setTool('textfix');});
}
$('textInput').addEventListener('beforeinput',e=>{
  if(textEditing?.a.lineEdit&&(e.inputType==='insertLineBreak'||e.inputType==='insertParagraph'))e.preventDefault();
});
$('textInput').addEventListener('keydown',e=>{
  if(!textEditing?.a.lineEdit||e.isComposing||e.key!=='Enter'||e.ctrlKey||e.metaKey)return;
  e.preventDefault();void applyTextEditor();
});
