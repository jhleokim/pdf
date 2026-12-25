/* Real export path for regression tests: the shipped pdf-lib/pdf.js, the editor's
   own save code and the MuPDF worker functions, without a browser. */
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..'),read=file=>fs.readFileSync(path.join(root,file),'utf8');
const html=read('index.html'),scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(match=>match[1]);
const editor=read('src/editor.js');
const cut=(source,from,to)=>{const a=source.indexOf(from),b=source.indexOf(to,a+1);if(a<0||b<0)throw Error('Missing source section: '+from);return source.slice(a,b);};
const native=import('../src/privacy-native-worker.js'),mupdf=import('mupdf');

function createExport(){
 const context=vm.createContext({console,setTimeout,clearTimeout,TextEncoder,TextDecoder,URL,URLSearchParams,Blob,ReadableStream,WritableStream,TransformStream,
  AbortController,AbortSignal,atob,btoa,DOMException,structuredClone,performance});
 const run=(code,filename)=>vm.runInContext(code,context,{filename});
 for(const marker of ['sourceMappingURL=pdf-lib.min.js.map','pdfjs-dist/build/pdf"]','pdfjs-dist/build/pdf.worker'])run(scripts.find(s=>s.includes(marker)),marker);
 // Arrays cross into the page realm the way structured clone delivers them.
 const plain=value=>JSON.parse(JSON.stringify(value));
 context.nativeCalls=[];
 context.nativeCall=async(operation,bytes,masks)=>{context.nativeCalls.push(operation);if(context.nativeFailure)throw context.nativeFailure;return (await native)[operation]({bytes:new Uint8Array(bytes),masks:masks&&plain(masks)});};
 run(`const nativeRun=async(operation,bytes,masks)=>{const result=await nativeCall(operation,bytes,masks);return {...result,bytes:new Uint8Array(result.bytes)};};
  const PDFPrivacyNative={run:(bytes,masks)=>nativeRun('process',bytes,masks),unlock:bytes=>nativeRun('unlock',bytes)};globalThis.PDFPrivacyNative=PDFPrivacyNative;
  const {PDFDocument,degrees,rgb,pushGraphicsState,popGraphicsState,setGraphicsState,concatTransformationMatrix,moveTo,appendBezierCurve,closePath,fillAndStroke,stroke:opStroke,setLineWidth,setStrokingColor,setFillingColor,setDashPattern}=PDFLib;
  const docs=new Map(),stamps=new Map(),idle=()=>new Promise(resolve=>setTimeout(resolve,0)),clamp=(v,a,b)=>Math.max(a,Math.min(b,v)),highlightStyle={color:'#f4d35e',opacity:.35};
  let pages=[],previewUid=null,annoUidSeq=0,selAnno=null,origCount=0;
  // Only what loadFiles() touches of the page.
  const toasts=[],toast=(message,isErr)=>toasts.push([message,!!isErr]),node={},$=()=>node,busy=()=>{},progress=()=>{},SWATCH=['#000'],DOC_OPTS={isEvalSupported:false,disableFontFace:true,verbosity:0};
  const isImage=file=>file.type.startsWith('image/'),isPdf=file=>file.type==='application/pdf';let docSeq=0,uidSeq=0,stampSeq=0,pendingStamp=null;
  const document={body:{classList:{contains:()=>false}}},render=()=>{for(const p of pages)p.el={classList:{add(){}}};},showPreview=()=>{},syncCounts=()=>{},syncHistoryControls=()=>{},selected=()=>[];
  Object.assign(globalThis,{docs,stamps,toasts});`,'export-harness');
 for(const file of ['src/privacy-export.js','src/markup-arrow.js','src/line-edit.js'])run(read(file),file);
 run(cut(read('src/edit-history.js'),'class EditHistoryStack','function deferHistoryEdit'),'edit-history.js');
 run(cut(read('src/markup-highlight.js'),'function bakeHighlight(','syncHighlightControls();'),'markup-highlight.js');
 run(cut(editor,'async function toPngBytes(','async function renderThumb('),'editor.js');
 run(cut(editor,'function hexToRgb(','// 사진 주석은'),'editor.js');
 run(cut(editor,"$('stampInput').onchange",'/* ═════'),'editor.js');
 run(cut(editor,'function rotate(list, deg)','/* ── 순서 변경'),'editor.js');
 run(cut(editor,'async function embedStamp(','function downloadPdf('),'editor.js');
 const P=context.PDFLib;
 return {context,run,P,
  // pdf-lib checks `instanceof Array`, so sizes and byte arrays must come from its realm.
  size:run('(width,height)=>[width,height]'),bytes:value=>run('bytes=>new Uint8Array(bytes)')(Array.from(value)),
  // Registers a source file the way loadFiles() does.
  async open(id,bytes,kind='pdf'){
   const libBytes=this.bytes(bytes),pdf=await context.pdfjsLib.getDocument({data:libBytes.slice(),isEvalSupported:false,disableFontFace:true,verbosity:0}).promise;
   context.docs.set(id,{name:id+'.pdf',libBytes,pdfjsDoc:pdf,kind,count:pdf.numPages});
   return Array.from({length:pdf.numPages},(_,i)=>({uid:id+i,docId:id,srcIndex:i,rotation:0,annots:[],el:{classList:{add(){}}}}));
  },
  // Opens files through the import code of the page and returns the resulting pages.
  async load(...files){
   const make=run('(name,type,bytes)=>({name,type,arrayBuffer:async()=>bytes.slice().buffer})');
   await run('files=>loadFiles(Array.from(files))')(files.map(([name,type,bytes])=>make(name,type,this.bytes(bytes))));return Array.from(run('pages'));
  },
 // Pastes a picture through the photo button. A browser reports the upright size.
  async paste(name,type,bytes,[naturalWidth,naturalHeight]){
   Object.assign(context,{Image:class{set src(_){Object.assign(this,{naturalWidth,naturalHeight});queueMicrotask(()=>this.onload());}},openStampPicker(){},setTool(){}});
   await run('(name,type,bytes)=>node.onchange({target:{files:[{name,type,arrayBuffer:async()=>bytes.slice().buffer}]}})')(name,type,this.bytes(bytes));return Array.from(context.stamps.keys()).at(-1);
  },
  setPages(list){run('list=>{pages=Array.from(list);}')(list);},
  rotate(list,deg){this.setPages(list);run('rotate')(list,deg);},
  async build(list){return run('(list,options)=>buildEditedDocument(Array.from(list),options)')(list,{});},
  // Same serialization as the save dialog.
  async save(list){return new Uint8Array(await (await this.build(list)).save({useObjectStreams:true,updateFieldAppearances:false}));}
 };
}
async function texts(bytes){
 const M=await mupdf,doc=M.Document.openDocument(new Uint8Array(bytes),'application/pdf'),out=[];
 try{for(let i=0;i<doc.countPages();i++){const page=doc.loadPage(i),text=page.toStructuredText();out.push(text.asText());text.destroy();page.destroy();}return out;}
 finally{doc.destroy();}
}
async function pixels(bytes,{page:index=0,scale=1}={}){
 const M=await mupdf,doc=M.Document.openDocument(new Uint8Array(bytes),'application/pdf'),page=doc.loadPage(index),pix=page.toPixmap([scale,0,0,scale,0,0],M.ColorSpace.DeviceRGB,false,true);
 try{return {width:pix.getWidth(),height:pix.getHeight(),stride:pix.getStride(),data:pix.getPixels().slice()};}finally{pix.destroy();page.destroy();doc.destroy();}
}
module.exports={createExport,texts,pixels,mupdf,native};
