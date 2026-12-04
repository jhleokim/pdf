// Generates the fake test documents used by the line-edit tests (issue #68).
// Every document is invented, carries a large "샘플" mark and contains no real
// person, company, receipt or secret. Run: node tests/create-sample-documents.cjs
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),zlib=require('node:zlib');
const root=path.resolve(__dirname,'..'),out=path.join(__dirname,'samples');
function context(){
  const html=fs.readFileSync(path.join(root,'index.html'),'utf8'),scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
  const ctx=vm.createContext({console,TextEncoder,TextDecoder,Uint8Array,ArrayBuffer,DataView,setTimeout,clearTimeout,atob,btoa,Date});
  vm.runInContext(scripts.find(s=>s.includes('sourceMappingURL=pdf-lib.min.js.map')),ctx);
  vm.runInContext(fs.readFileSync(path.join(root,'vendor/markup/fontkit.umd.min.js'),'utf8'),ctx);
  for(const [key,file] of [['gothicBytes','NanumGothic'],['myeongjoBytes','NanumMyeongjo']])ctx[key]=new Uint8Array(zlib.inflateSync(fs.readFileSync(path.join(root,'vendor/markup',file+'.ttf.zlib'))));
  ctx.logoPNG=png(48,48,(x,y)=>{const d=Math.hypot(x-23.5,y-23.5);return d<20?(d<13?[214,72,64]:[255,255,255]):[40,110,180];});
  return ctx;
}
// Minimal RGB PNG encoder for an invented logo (a raster image on the receipt).
function png(w,h,pixel){
  const raw=Buffer.alloc((w*3+1)*h);for(let y=0;y<h;y++)for(let x=0;x<w;x++)raw.set(pixel(x,y),y*(w*3+1)+1+x*3);
  const table=Array.from({length:256},(_,n)=>{for(let k=0;k<8;k++)n=n&1?0xedb88320^n>>>1:n>>>1;return n>>>0;});
  const crc=b=>{let c=~0;for(const v of b)c=table[(c^v)&255]^c>>>8;return ~c>>>0;};
  const chunk=(type,data)=>{const t=Buffer.from(type),len=Buffer.alloc(4),sum=Buffer.alloc(4);len.writeUInt32BE(data.length);sum.writeUInt32BE(crc(Buffer.concat([t,data])));return Buffer.concat([len,t,data,sum]);};
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w,0);ihdr.writeUInt32BE(h,4);ihdr.set([8,2,0,0,0],8);
  return new Uint8Array(Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]));
}
const build=`(async()=>{
  const P=PDFLib,fixed=new Date('2026-12-03T00:00:00Z');
  async function start(){const doc=await P.PDFDocument.create();doc.registerFontkit(fontkit);doc.setCreationDate(fixed);doc.setModificationDate(fixed);doc.setProducer('PDF Studio sample generator');doc.setTitle('샘플 시험 문서');return doc;}
  function mark(page,font){
    // Large rotated "샘플" watermark: also a non-horizontal line the editor must refuse.
    const {width,height}=page.getSize();
    page.drawText('샘플',{x:width*.2,y:height*.3,size:width*.3,font,color:P.rgb(.93,.55,.55),opacity:.35,rotate:P.degrees(32)});
  }
  function hidden(page,font,text,x,y,size){
    // Invisible text (render mode 3) like an OCR layer over a scan: must be refused.
    const name=page.node.newFontDictionary('Hidden',font.ref);
    page.pushOperators(P.pushGraphicsState(),P.beginText(),P.setFontAndSize(name,size),P.setTextRenderingMode(P.TextRenderingMode.Invisible),P.setTextMatrix(1,0,0,1,x,y),P.showText(font.encodeText(text)),P.endText(),P.popGraphicsState());
  }
  const receipt=await start(),gothic=await receipt.embedFont(gothicBytes,{subset:false}),logo=await receipt.embedPng(logoPNG);
  {
    const page=receipt.addPage([420,595]),ink=P.rgb(.13,.13,.13),blue=P.rgb(.1,.22,.55),grey=P.rgb(.45,.45,.45);
    mark(page,gothic);
    page.drawImage(logo,{x:340,y:520,width:44,height:44});
    page.drawText('샘플 영수증 (시험용)',{x:40,y:540,size:20,font:gothic,color:ink});
    page.drawText('상호: 샘플상점 (가상)',{x:40,y:510,size:11,font:gothic,color:ink});
    page.drawText('발행일: 2026-11-28 14:05',{x:40,y:492,size:11,font:gothic,color:blue});
    page.drawText('영수증 번호: SAMPLE-0001',{x:40,y:474,size:11,font:gothic,color:ink});
    page.drawLine({start:{x:40,y:462},end:{x:380,y:462},thickness:.8,color:ink});
    const rows=[['품목','수량','금액'],['샘플 커피','2','9,000원'],['샘플 쿠키','1','3,500원']];
    rows.forEach((row,i)=>{const y=444-i*20;page.drawText(row[0],{x:40,y,size:11,font:gothic,color:ink});page.drawText(row[1],{x:230,y,size:11,font:gothic,color:ink});page.drawText(row[2],{x:300,y,size:11,font:gothic,color:ink});});
    page.drawLine({start:{x:40,y:382},end:{x:380,y:382},thickness:.8,color:ink,dashArray:[3,2]});
    page.drawText('합계 12,500원',{x:40,y:362,size:14,font:gothic,color:ink});
    page.drawRectangle({x:36,y:300,width:348,height:40,borderColor:grey,borderWidth:.6,color:P.rgb(.96,.97,.99)});
    page.drawText('이 문서는 시험용 가짜 영수증입니다. 실제 거래가 아닙니다.',{x:44,y:316,size:9,font:gothic,color:grey});
    hidden(page,gothic,'숨은 인식 글자 샘플',40,260,10);
  }
  const notice=await start(),serif=await notice.embedFont(myeongjoBytes,{subset:false}),sans=await notice.embedFont(gothicBytes,{subset:false});
  {
    const page=notice.addPage([595,842]),ink=P.rgb(0,0,0);
    mark(page,sans);
    page.drawText('샘플 기관 (가상)',{x:220,y:770,size:22,font:serif,color:ink});
    page.drawLine({start:{x:60,y:752},end:{x:535,y:752},thickness:1.5,color:ink});
    const lines=[['수신  샘플 부서장 (가상)',700],['제목  시험용 안내 공문',676],['문서번호  샘플-2026-001',652],['시행일자  2026. 12. 3.',628]];
    for(const [text,y] of lines)page.drawText(text,{x:70,y,size:13,font:serif,color:ink});
    page.drawText('1. 이 공문은 글자 고치기 기능을 시험하기 위해 만든 가짜 문서입니다.',{x:70,y:580,size:12,font:serif,color:ink});
    page.drawText('2. 날짜와 숫자(2026-12-03, 12,500원)를 고쳐 저장할 수 있는지 확인합니다.',{x:70,y:560,size:12,font:serif,color:ink});
    page.drawText('3. 실제 기관·개인·회사와 관계가 없습니다.',{x:70,y:540,size:12,font:serif,color:ink});
    page.drawText('샘플 기관장 (가상)',{x:380,y:450,size:16,font:serif,color:ink});
  }
  return [await receipt.save(),await notice.save()];
})()`;
async function makeSamples(){
  const [receipt,notice]=await vm.runInContext(build,context()),M=await import('mupdf');
  // Subset fonts like ordinary producers do, keeping the samples small.
  return Object.fromEntries([['sample-receipt.pdf',receipt],['sample-notice.pdf',notice]].map(([name,bytes])=>{
    const doc=M.Document.openDocument(bytes,'application/pdf');
    try{doc.subsetFonts();const buf=doc.saveToBuffer('garbage=4,compress=yes');try{return [name,buf.asUint8Array().slice()];}finally{buf.destroy();}}finally{doc.destroy();}
  }));
}
module.exports={makeSamples,out};
if(require.main===module)makeSamples().then(files=>{
  fs.mkdirSync(out,{recursive:true});
  for(const [name,bytes] of Object.entries(files)){fs.writeFileSync(path.join(out,name),bytes);console.log(name,bytes.length,'bytes');}
});
