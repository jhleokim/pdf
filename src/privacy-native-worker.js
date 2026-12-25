import * as M from 'mupdf';
import {stripHiddenProperties} from './privacy-content.mjs';
import {imagePlacements} from './compression-placement.mjs';

// Strip non-page data. Content is rewritten and unreachable objects collected,
// never incrementally saved over the original confidential bytes.
function scrub(doc){
  const trailer=doc.getTrailer(),root=trailer.get('Root');
  const keep=new Set(['Type','Pages','Version']);
  const keys=[];root.forEach((_,key)=>keys.push(key));for(const key of keys)if(!keep.has(key))root.delete(key);
  trailer.delete('Info');trailer.delete('ID');root.destroy();trailer.destroy();
  for(let i=0;i<doc.countPages();i++){
    const page=doc.loadPage(i),obj=page.getObject();
    for(const key of ['Annots','Metadata','PieceInfo','AA','Thumb','AF','PresSteps','StructParents'])obj.delete(key);
    obj.destroy();page.destroy();
  }
  const content=new Set(),seen=new Set();
  function visit(obj){
    if(obj.isIndirect()){const id=obj.asIndirect();if(seen.has(id))return;seen.add(id);}
    if(obj.isStream()){
      if(obj.get('Subtype').asName()==='Form')content.add(obj.asIndirect());
      for(const key of ['ActualText','Alt','E','Metadata','PieceInfo'])obj.delete(key);
      const resources=obj.get('Resources');if(!resources.isNull())visit(resources);resources.destroy();return;
    }
    if(obj.isDictionary()){
      for(const key of ['ActualText','Alt','E','Metadata','PieceInfo'])obj.delete(key);
      const contents=obj.get('Contents');
      if(contents.isStream())content.add(contents.asIndirect());
      else if(contents.isArray())contents.forEach(v=>{if(v.isStream())content.add(v.asIndirect());});
      contents.destroy();
    }
    if(obj.isDictionary()||obj.isArray())obj.forEach(v=>visit(v));
  }
  const catalog=doc.getTrailer().get('Root');visit(catalog);catalog.destroy();
  for(const ref of content){const obj=doc.newIndirect(ref),buf=obj.readStream();try{const bytes=buf.asUint8Array(),stripped=stripHiddenProperties(bytes);if(stripped!==bytes)obj.writeStream(stripped);}finally{buf.destroy();obj.destroy();}}
}

// Redaction can turn a JPEG into a lossless ICC image. Convert only images
// created by the redaction operation to ordinary sRGB pixels so the existing
// image optimizer can encode them. Untouched JPEG streams stay untouched.
function normalizeNewImages(doc,first){
  const end=doc.countObjects();let converted=0;
  for(let i=first;i<end;i++){
    const obj=doc.newIndirect(i);let image,pix,rgb;
    try{
      if(!obj.isStream()||obj.get('Subtype').asName()!=='Image'||!obj.get('SMask').isNull()||!obj.get('Mask').isNull()||obj.get('ImageMask').asBoolean())continue;
      const w=obj.get('Width').asNumber(),h=obj.get('Height').asNumber();
      if(!(w>0&&h>0)||w*h>20000000)continue;
      image=doc.loadImage(obj);pix=image.toPixmap();if(pix.getAlpha())continue;
      rgb=pix.convertToColorSpace(M.ColorSpace.DeviceRGB,false);
      const pixels=rgb.getPixels(),stride=rgb.getStride(),bytes=new Uint8Array(w*h*3);
      for(let y=0;y<h;y++)bytes.set(pixels.subarray(y*stride,y*stride+w*3),y*w*3);
      obj.writeStream(bytes);obj.put('ColorSpace',doc.newName('DeviceRGB'));obj.put('BitsPerComponent',8);
      for(const k of ['Filter','DecodeParms','Decode'])obj.delete(k);converted++;
    }finally{rgb?.destroy();pix?.destroy();image?.destroy();obj.destroy();}
  }
  return converted;
}

export async function process(data,progress=()=>{}){
  const started=performance.now(),doc=M.Document.openDocument(data.bytes,'application/pdf');
  try{
    if(!doc.isPDF())throw Error('PDF 문서가 아닙니다.');doc.disableJS();
    const trailer=doc.getTrailer(),root=trailer.get('Root'),layers=root.get('OCProperties');
    try{if(!layers.isNull())throw Error('레이어 표시 설정이 있는 PDF를 안전하게 재구성할 수 없어 처리를 중단했습니다. 원본 프로그램에서 필요한 레이어만 포함한 PDF로 다시 저장한 뒤 사용해 주세요.');}
    finally{layers.destroy();root.destroy();trailer.destroy();}
    if(data.masks.length!==doc.countPages())throw Error('마스킹 페이지 대응이 일치하지 않습니다.');
    // Widgets/comments become regular PDF drawing commands, never page images.
    doc.bake(true,true);let maskedPages=0,convertedImages=0;
    for(let i=0;i<data.masks.length;i++){
      const masks=data.masks[i];if(masks.length){
        const page=doc.loadPage(i),before=doc.countObjects();
        try{
          const [x,y,r,b]=page.getBounds(),w=r-x,h=b-y;
          for(const rect of masks){
            if(rect.length!==4||!rect.every(Number.isFinite)||rect[2]<=0||rect[3]<=0)throw Error('잘못된 마스킹 영역입니다.');
            const [nx,ny,nw,nh]=rect,x1=Math.max(0,nx),y1=Math.max(0,ny),x2=Math.min(1,nx+nw),y2=Math.min(1,ny+nh);
            if(x2<=x1||y2<=y1)throw Error('마스킹 영역이 페이지 밖에 있습니다.');
            const a=page.createAnnotation('Redact');try{a.setRect([x+x1*w,y+y1*h,x+x2*w,y+y2*h]);a.update();}finally{a.destroy();}
          }
          page.applyRedactions(true,M.PDFPage.REDACT_IMAGE_PIXELS,M.PDFPage.REDACT_LINE_ART_REMOVE_IF_TOUCHED,M.PDFPage.REDACT_TEXT_REMOVE);
          convertedImages+=normalizeNewImages(doc,before);maskedPages++;
        }finally{page.destroy();}
      }
      progress(i+1,data.masks.length);await new Promise(r=>setTimeout(r,0));
    }
    scrub(doc);
    const out=doc.saveToBuffer('garbage=4,compress=yes');
    try{return {bytes:out.asUint8Array().slice(),maskedPages,convertedImages,seconds:(performance.now()-started)/1000};}finally{out.destroy();}
  }finally{doc.destroy();M.emptyStore();}
}

// Line text editing (issue #68): remove only the glyphs inside each edited
// line band. Images, vector art and text outside the band stay untouched; the
// document is rewritten in full so the old content stream is not retained.
function pageChars(page){
  const text=page.toStructuredText(),chars=[];
  try{text.walk({onChar(c,origin,font,size,q){
    if(!String(c).trim())return;
    chars.push({c:String(c),cx:(q[0]+q[2]+q[4]+q[6])/4,cy:(q[1]+q[3]+q[5]+q[7])/4,key:c+'@'+origin[0].toFixed(1)+','+origin[1].toFixed(1)});
  }});}finally{text.destroy();}
  return chars;
}
function pageText(page){const text=page.toStructuredText();try{return text.asText().replace(/\s+/g,'');}finally{text.destroy();}}
function occurrences(hay,needle){let n=0,i=0;if(!needle)return 0;while((i=hay.indexOf(needle,i))>=0){n++;i+=needle.length;}return n;}
// A glyph belongs to the edited line when its centre lies in the band, widened
// across the band (never along it) by half the band thickness.
function inBand(ch,band){
  const [x1,y1,x2,y2]=band.box,px=band.turn?(x2-x1)/2:0,py=band.turn?0:(y2-y1)/2;
  return ch.cx>=x1-px&&ch.cx<=x2+px&&ch.cy>=y1-py&&ch.cy<=y2+py;
}
export async function eraseText(data,progress=()=>{}){
  const doc=M.Document.openDocument(data.bytes,'application/pdf');
  try{
    if(!doc.isPDF())throw Error('PDF 문서가 아닙니다.');doc.disableJS();
    const trailer=doc.getTrailer(),root=trailer.get('Root'),layers=root.get('OCProperties');
    try{if(!layers.isNull())throw Error('레이어 표시 설정이 있는 PDF의 글자는 고칠 수 없습니다.');}
    finally{layers.destroy();root.destroy();trailer.destroy();}
    if(data.masks.length!==doc.countPages())throw Error('글자 고치기 페이지 대응이 일치하지 않습니다.');
    let erased=0,pages=0;
    for(let i=0;i<data.masks.length;i++){
      const masks=data.masks[i];if(masks.length){
        const page=doc.loadPage(i),n=i+1;
        try{
          // applyRedactions() would also apply Redact annotations already in the source.
          if(page.getAnnotations().some(a=>a.getType()==='Redact'))throw Error(n+'쪽에 아직 적용하지 않은 가리기(Redact) 주석이 있어 글자를 고칠 수 없습니다. 문서는 저장하지 않았습니다.');
          const [x,y,r,b]=page.getBounds(),w=r-x,h=b-y,bands=[];
          for(const mask of masks){
            const spec=Array.isArray(mask)?{rect:mask}:mask,rect=spec?.rect;
            if(!Array.isArray(rect)||rect.length!==4||!rect.every(Number.isFinite)||rect[2]<=0||rect[3]<=0)throw Error('잘못된 글자 고치기 영역입니다.');
            const [nx,ny,nw,nh]=rect,x1=Math.max(0,nx),y1=Math.max(0,ny),x2=Math.min(1,nx+nw),y2=Math.min(1,ny+nh);
            if(x2<=x1||y2<=y1)throw Error('글자 고치기 영역이 페이지 밖에 있습니다.');
            bands.push({box:[x+x1*w,y+y1*h,x+x2*w,y+y2*h],turn:!!spec.turn,text:String(spec.text||'').replace(/\s+/g,'')});
          }
          const before=pageChars(page),textBefore=pageText(page);
          for(const band of bands){
            const found=before.filter(ch=>inBand(ch,band)).length;
            if(!found)throw Error(n+'쪽에서 고칠 줄의 원래 글자를 찾지 못해 저장하지 않았습니다.');
            erased+=found;
            const a=page.createAnnotation('Redact');try{a.setRect(band.box);a.update();}finally{a.destroy();}
          }
          page.applyRedactions(false,M.PDFPage.REDACT_IMAGE_NONE,M.PDFPage.REDACT_LINE_ART_NONE,M.PDFPage.REDACT_TEXT_REMOVE);
          const after=pageChars(page),textAfter=pageText(page);
          if(after.some(ch=>bands.some(band=>inBand(ch,band))))throw Error(n+'쪽의 원래 글자를 완전히 지우지 못해 저장하지 않았습니다.');
          // Text replaced by /ActualText stays extractable although its glyphs are gone.
          const wanted=new Map();for(const band of bands)if(band.text)wanted.set(band.text,(wanted.get(band.text)||0)+1);
          for(const [text,k] of wanted){const had=occurrences(textBefore,text);if(had&&occurrences(textAfter,text)>had-k)throw Error(n+'쪽의 고친 줄에 대체 텍스트(ActualText)가 있어 옛 문구가 검색에 남으므로 저장하지 않았습니다.');}
          // Every glyph outside the edited lines must survive (MuPDF removes touched glyphs).
          const left=new Map();for(const ch of after)left.set(ch.key,(left.get(ch.key)||0)+1);
          for(const ch of before){
            if(bands.some(band=>inBand(ch,band)))continue;
            const k=left.get(ch.key)||0;
            if(!k)throw Error(n+'쪽의 고친 줄과 겹친 다른 글자("'+ch.c+'")까지 지워져 저장하지 않았습니다.');
            left.set(ch.key,k-1);
          }
          pages++;
        }finally{page.destroy();}
      }
      progress(i+1,data.masks.length);await new Promise(r=>setTimeout(r,0));
    }
    const out=doc.saveToBuffer('garbage=2,compress=yes');
    try{return {bytes:out.asUint8Array().slice(),erased,pages};}finally{out.destroy();}
  }finally{doc.destroy();M.emptyStore();}
}

// Save as "flattened" PDF: comments and form fields from other programs become
// ordinary page drawing commands. Text, images and links stay native.
function openForSave(bytes){
  const doc=M.Document.openDocument(bytes,'application/pdf');
  if(!doc.isPDF()){doc.destroy();throw Error('PDF 문서가 아닙니다.');}
  doc.disableJS();return doc;
}
export async function flatten(data,progress=()=>{}){
  const doc=openForSave(data.bytes);
  try{
    const total=doc.countPages();let annotations=0,fields=0;
    for(let i=0;i<total;i++){
      const page=doc.loadPage(i);
      try{
        for(const a of page.getAnnotations()){if(a.getType()!=='Popup')annotations++;a.destroy?.();}
        for(const w of page.getWidgets()){fields++;w.destroy?.();}
      }finally{page.destroy();}
    }
    doc.bake(true,true);progress(1,1);
    const out=doc.saveToBuffer('garbage=3,compress=yes');
    try{return {bytes:out.asUint8Array().slice(),annotations,fields};}finally{out.destroy();}
  }finally{doc.destroy();M.emptyStore();}
}

// Copy of a PDF that opens without a password but restricts editing. pdf-lib cannot
// load encrypted files. Keeping the document ID makes the copy the same every time.
export async function unlock(data){
  const doc=openForSave(data.bytes);
  try{
    if(doc.needsPassword())throw Error('암호가 설정된 파일입니다');
    const pages=doc.countPages(),out=doc.saveToBuffer('encrypt=none,garbage=1,regenerate-id=no');
    try{return {bytes:out.asUint8Array().slice(),pages};}finally{out.destroy();}
  }finally{doc.destroy();M.emptyStore();}
}

// Save as image PDF: every page becomes one JPEG. The page's existing text
// (including invisible OCR text) is returned with its geometry so the caller
// can lay it back as invisible text; the result stays searchable.
const RASTER_MAX_PIXELS=24000000;
function wordGeometry(word,dir,x0,y0,w,h){
  const [ox,oy]=word.origin,points=word.quads.flatMap(q=>[[q[0],q[1]],[q[2],q[3]],[q[4],q[5]],[q[6],q[7]]]);
  const length=Math.max(...points.map(([x,y])=>(x-ox)*dir[0]+(y-oy)*dir[1]));
  const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);
  const box=[(Math.min(...xs)-x0)/w,(Math.min(...ys)-y0)/h,(Math.max(...xs)-x0)/w,(Math.max(...ys)-y0)/h];
  if(!(length>0)||!(word.size>0)||!box.every(Number.isFinite)||box[2]<=box[0]||box[3]<=box[1])return null;
  // Display space has y pointing down, so "up" is the advance turned -90°.
  return {text:word.text,box,separator:word.separator,
    nativeBasis:[(ox-x0)/w,(oy-y0)/h,dir[0]*length/w,dir[1]*length/h,dir[1]*word.size/w,-dir[0]*word.size/h]};
}
function pageWords(page,x0,y0,w,h){
  const text=page.toStructuredText('preserve-whitespace'),words=[];let dir=[1,0],word=null;
  const flush=separator=>{if(!word)return;word.separator=separator;const g=wordGeometry(word,dir,x0,y0,w,h);if(g)words.push(g);word=null;};
  try{text.walk({
    beginLine(bbox,wmode,d){const n=Math.hypot(d?.[0]||0,d?.[1]||0);dir=n>0?[d[0]/n,d[1]/n]:[1,0];word=null;},
    endLine(){flush('\n');},
    onChar(c,origin,font,size,quad){
      c=String(c);
      if(!c.trim()){flush(' ');return;}
      if(!word)word={text:'',origin:[origin[0],origin[1]],size:0,quads:[]};
      word.text+=c;word.size=Math.max(word.size,size||0);word.quads.push(quad);
    }
  });flush('\n');}finally{text.destroy();}
  return words;
}
export async function rasterize(data,progress=()=>{}){
  const doc=openForSave(data.bytes);
  try{
    const dpi=Math.min(400,Math.max(72,Number(data.options?.dpi)||200)),quality=Math.min(95,Math.max(40,Number(data.options?.quality)||82)),keepText=data.options?.text!==false;
    // Comments and filled fields become page content first, so their text
    // is searchable in the result as well as visible in the image.
    doc.bake(true,true);
    const total=doc.countPages(),pages=[];
    for(let i=0;i<total;i++){
      const page=doc.loadPage(i);let pix;
      try{
        const [x0,y0,x1,y1]=page.getBounds(),w=x1-x0,h=y1-y0;
        if(!(w>0&&h>0))throw Error((i+1)+'쪽의 크기를 읽지 못했습니다.');
        // Very large sheets are capped so one page cannot exhaust browser memory.
        const scale=Math.min(dpi/72,Math.sqrt(RASTER_MAX_PIXELS/(w*h)));
        pix=page.toPixmap([scale,0,0,scale,0,0],M.ColorSpace.DeviceRGB,false,true);
        pages.push({width:w,height:h,jpeg:pix.asJPEG(quality,false).slice(),words:keepText?pageWords(page,x0,y0,w,h):[]});
      }finally{pix?.destroy();page.destroy();}
      progress(i+1,total);await new Promise(r=>setTimeout(r,0));
    }
    return {pages};
  }finally{doc.destroy();M.emptyStore();}
}

if(typeof WorkerGlobalScope!=='undefined'){
  self.onmessage=async({data})=>{
    try{const progress=(done,total)=>postMessage({id:data.id,done,total});
      const op=data.operation,result=op==='placements'?await imagePlacements(data.bytes,progress):op==='erase-text'?await eraseText(data,progress):op==='flatten'?await flatten(data,progress):op==='rasterize'?await rasterize(data,progress):op==='unlock'?await unlock(data):await process(data,progress);
      postMessage({id:data.id,result},result.bytes?[result.bytes.buffer]:result.pages?result.pages.map(p=>p.jpeg.buffer):[]);}
    catch(e){postMessage({id:data.id,error:e.message||String(e)});}
  };
  postMessage({ready:true});
}
