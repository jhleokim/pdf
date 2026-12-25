/* Phones store portrait photos sideways and note the turn in EXIF. PDF has no such
   note, so the picture has to be drawn upright and the note must not stay behind. */
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createExport,pixels,mupdf}=require('./export-harness.cjs');
const W=60,H=90;
// Upright picture: four different corners, so every turn and mirror looks different.
const upright=(x,y)=>x<W/3&&y<H/3?[220,30,30]:x>=W/2&&y<H/2?[30,200,30]:x<W/2&&y>=H*2/3?[30,30,220]:[200,200,60];
// Stored pixel (column, row) of the EXIF orientation → pixel of the upright picture.
const stored={1:(c,r)=>[c,r],2:(c,r)=>[W-1-c,r],3:(c,r)=>[W-1-c,H-1-r],4:(c,r)=>[c,H-1-r],5:(c,r)=>[r,c],6:(c,r)=>[W-1-r,c],7:(c,r)=>[W-1-r,H-1-c],8:(c,r)=>[r,H-1-c]};
async function jpeg(orientation){
 const M=await mupdf,[w,h]=orientation>4?[H,W]:[W,H],pix=new M.Pixmap(M.ColorSpace.DeviceRGB,[0,0,w,h],false),data=pix.getPixels(),stride=pix.getStride();
 for(let r=0;r<h;r++)for(let c=0;c<w;c++)data.set(upright(...stored[orientation](c,r)),r*stride+c*3);
 try{return Buffer.from(pix.asJPEG(95));}finally{pix.destroy();}
}
function exif(orientation,little=true){
 const tiff=Buffer.alloc(8+2+2*12+4+20);tiff.write(little?'II':'MM',0,'latin1');
 const u16=(v,at)=>little?tiff.writeUInt16LE(v,at):tiff.writeUInt16BE(v,at),u32=(v,at)=>little?tiff.writeUInt32LE(v,at):tiff.writeUInt32BE(v,at);
 u16(42,2);u32(8,4);u16(2,8);u16(0x010f,10);u16(2,12);u32(20,14);u32(38,18);u16(0x0112,22);u16(3,24);u32(1,26);u16(orientation,30);tiff.write('GPS-37.5665-HOME',38,'latin1');
 const body=Buffer.concat([Buffer.from('Exif\0\0','latin1'),tiff]),head=Buffer.from([255,225,0,0]);head.writeUInt16BE(body.length+2,2);return Buffer.concat([head,body]);
}
const photo=async(orientation,little)=>{const bytes=await jpeg(orientation);return Buffer.concat([bytes.subarray(0,2),exif(orientation,little),bytes.subarray(2)]);};
function assertSamePicture(a,b,message){
 assert.deepEqual([a.width,a.height],[b.width,b.height],message+': size');let changed=0;
 for(let y=0;y<a.height;y++)for(let x=0;x<a.width;x++){let delta=0;for(let c=0;c<3;c++)delta=Math.max(delta,Math.abs(a.data[y*a.stride+x*3+c]-b.data[y*b.stride+x*3+c]));if(delta>70)changed++;}
 assert.ok(changed/(a.width*a.height)<.02,`${message}: ${Math.round(changed/(a.width*a.height)*100)}% differs`);
}

test('a photo becomes an upright page for every EXIF orientation',async()=>{
 const h=createExport(),expected=await pixels(await h.save(await h.load(['plain.jpg','image/jpeg',await jpeg(1)])));
 assert.ok(expected.height>expected.width);
 for(const orientation of [1,2,3,4,5,6,7,8])for(const little of [true,false]){
  const page=(await h.load(['IMG.jpg','image/jpeg',await photo(orientation,little)])).at(-1);
  assertSamePicture(expected,await pixels(await h.save([page])),`orientation ${orientation}`);
 }
});

test('a pasted photo is saved the way the screen shows it, also on turned pages',async()=>{
 const h=createExport(),doc=await h.P.PDFDocument.create();doc.addPage(h.size(300,400));const bytes=await doc.save();
 const plain=await h.paste('plain.jpg','image/jpeg',await jpeg(1),[W,H]);
 for(const orientation of [3,5,6,8])for(const [before,after] of [[0,0],[90,0],[0,90],[180,270]]){
  const stamp=await h.paste('IMG.jpg','image/jpeg',await photo(orientation),[W,H]);assert.equal(h.context.stamps.get(stamp).ratio,W/H);
  const render=async key=>{
   const [page]=await h.open('paper',bytes);if(before)h.rotate([page],before);
   page.annots=[{id:'a',shape:'image',stamp:key,nx:.2,ny:.3,nw:.3,nh:.34,opacity:1}];if(after)h.rotate([page],after);return pixels(await h.save([page]));
  };
  assertSamePicture(await render(plain),await render(stamp),`orientation ${orientation}, page ${before}° then ${after}°`);
 }
});

test('the saved file keeps the original pixels but no EXIF note, so the photo can be compressed',async()=>{
 const h=createExport(),P=h.P;h.run(fs.readFileSync(path.join(__dirname,'../src/compression-plan.js'),'utf8'),'compression-plan.js');h.run(fs.readFileSync(path.join(__dirname,'../src/pro-engine.js'),'utf8'),'pro-engine.js');
 for(const orientation of [1,6]){
  const page=(await h.load(['IMG.jpg','image/jpeg',await photo(orientation)])).at(-1),doc=await P.PDFDocument.load(await h.save([page]).then(h.bytes));
  const [[,image]]=[...doc.context.enumerateIndirectObjects()].filter(([,o])=>o instanceof P.PDFRawStream&&String(o.dict.get(P.PDFName.of('Subtype')))==='/Image');
  assert.ok(Buffer.from(image.getContents()).equals(await jpeg(orientation)),'picture data was re-encoded or still has EXIF');
  const report=await h.context.PDFPro.analyzeDocument(doc);assert.equal(report.eligible,1,JSON.stringify(report.reasons));
 }
});

// Where else phones, cameras and photo editors write the place, or a whole second picture.
const segment=(marker,...body)=>{const data=Buffer.concat(body.map(part=>Buffer.from(part,'latin1'))),head=Buffer.from([255,marker,0,0]);head.writeUInt16BE(data.length+2,2);return Buffer.concat([head,data]);};
const icc=segment(0xe2,'ICC_PROFILE\x00\x01\x01','colours'),notes=[
 segment(0xe1,'http://ns.adobe.com/xap/1.0/\x00','<x:xmpmeta exif:GPSLatitude="37,33.99N"/>'),segment(0xe1,'http://ns.adobe.com/xmp/extension/\x00','GPSLatitude'),
 segment(0xed,'Photoshop 3.0\x00','8BIM City GPSLatitude'),segment(0xe2,'MPF\x00','GPSLatitude'),segment(0xeb,'JP GPSLatitude'),segment(0xfe,'GPSLatitude')];
async function tellingPhoto(orientation){
 const bytes=await jpeg(orientation),second=await photo(1);
 // The phone's second picture, or a short video, follows the end of the first one.
 return {plain:Buffer.concat([bytes.subarray(0,2),icc,bytes.subarray(2)]),full:Buffer.concat([bytes.subarray(0,2),notes[0],exif(orientation),icc,...notes.slice(1),bytes.subarray(2),second,Buffer.from('....ftypmp42 GPSLatitude')])};
}

test('no other note and no second picture reaches the saved file, whichever way the photo is added',async()=>{
 const h=createExport(),P=h.P,doc=await P.PDFDocument.create();doc.addPage(h.size(300,400));const blank=await doc.save();
 for(const orientation of [1,6]){
  const {plain,full}=await tellingPhoto(orientation),added=(await h.load(['IMG.jpg','image/jpeg',full])).at(-1);
  const stamp=await h.paste('IMG.jpg','image/jpeg',full,[W,H]),[page]=await h.open('paper',blank);page.annots=[{id:'a',shape:'image',stamp,nx:.2,ny:.3,nw:.3,nh:.34,opacity:1}];
  for(const list of [[added],[page]]){
   const saved=await P.PDFDocument.load(h.bytes(await h.save(list))),objects=[...saved.context.enumerateIndirectObjects()].map(([,o])=>o);
   const images=objects.filter(o=>o instanceof P.PDFRawStream&&String(o.dict.get(P.PDFName.of('Subtype')))==='/Image');
   assert.equal(images.length,1);assert.ok(Buffer.from(images[0].getContents()).equals(plain),'the picture is not exactly the photo without its notes');
  }
 }
});

test('the end of a photo is found behind several scans, and a cut-off photo is kept whole',()=>{
 const h=createExport(),read=h.run('readJpeg'),scan=segment(0xda,'\x01\x01\x00\x00?\x00'),data=Buffer.from([1,255,0,217,2,255,208,3,255,215,4,255,0]);
 const start=Buffer.concat([Buffer.from([255,216]),segment(0xc2,'frame'),scan,data,segment(0xc4,'table')]),rest=Buffer.concat([scan,data,Buffer.from([255,217])]);
 const clean=raw=>Buffer.from(read(h.bytes(raw)).bytes),whole=Buffer.concat([start,rest]);
 assert.ok(clean(whole).equals(whole));
 assert.ok(clean(Buffer.concat([start,notes[0],rest,whole])).equals(whole));
 for(const cut of [whole.length-1,whole.length-2,start.length+3,start.length-2])assert.ok(clean(whole.subarray(0,cut)).equals(whole.subarray(0,cut)),'cut at '+cut);
});

test('pictures without EXIF, or with a damaged note, keep their bytes and orientation',async()=>{
 const h=createExport(),read=h.run('readJpeg'),plain=await jpeg(1);
 for(const bytes of [plain,Buffer.concat([plain.subarray(0,2),icc,segment(0xee,'Adobe\x00d'),plain.subarray(2)]),Buffer.from([255,216,255,225,255,255,69,120]),Buffer.from('not a jpeg')]){
  const result=read(h.bytes(bytes));assert.equal(result.orientation,1);assert.ok(Buffer.from(result.bytes).equals(bytes));
 }
 for(const value of [0,9,65535]){const bytes=Buffer.concat([plain.subarray(0,2),exif(value),plain.subarray(2)]);assert.equal(read(h.bytes(bytes)).orientation,1);}
 const cut=exif(6).subarray(0,20);cut.writeUInt16BE(18,2);const short=read(h.bytes(Buffer.concat([plain.subarray(0,2),cut,plain.subarray(2)])));assert.equal(short.orientation,1);assert.ok(Buffer.from(short.bytes).equals(plain));
});
