/* Native regional redaction preserves the remaining PDF text and graphics. */
(function(root){
  'use strict';
  const isMasked=pages=>pages.some(p=>p.annots?.some(a=>a.shape==='redaction'));
  // Turning a page and turning it back leaves a coordinate about 1e-16 off. Compare on a grid
  // of 1e-9 of the page, far finer than any edit. With a power of two, no pixel fraction or
  // short decimal lies halfway between two steps, where such a residue would still show.
  const gridStep=value=>Math.round(value*2**30);
  const maskKey=p=>JSON.stringify([p.docId,p.srcIndex,p.rotation,(p.annots||[]).filter(a=>a.shape==='redaction').map(a=>[a.nx,a.ny,a.nw,a.nh].map(gridStep))]);
  const currentOCR=(record,page)=>page.uid!=null&&record.uid===page.uid&&record.privacyKey===maskKey(page)&&record.words?.some(w=>w.text?.trim());
  const layerChecks=new WeakMap();
  const hasLayers=doc=>doc.catalog.has(PDFLib.PDFName.of('OCProperties'));
  async function copyLayeredPages(target,source,indices,signal){
    signal?.throwIfAborted();
    if(!hasLayers(source)||hasLayers(target)||target.getPageCount()||new Set(indices).size!==indices.length)throw Error('레이어 페이지를 복사할 구성을 확인하지 못했습니다.');
    await source.flush();signal?.throwIfAborted();
    const originals=source.getPages();
    if(indices.some(index=>!Number.isInteger(index)||index<0||index>=originals.length))throw Error('복사할 페이지를 확인하지 못했습니다.');
    // The catalog and page resources must share one reference map. Separate
    // copyPages/catalog copiers create different OCGs and lose hidden states.
    const copier=PDFLib.PDFObjectCopier.for(source.context,target.context),pages=[];
    for(const index of indices){
      signal?.throwIfAborted();
      const node=copier.copy(originals[index].node);
      pages.push(PDFLib.PDFPage.of(node,target.context.register(node),target));
    }
    copyLayerSettings(copier,source,target);
    signal?.throwIfAborted();return pages;
  }
  // A layer that no copied page refers to belongs to the pages left out. Its name may tell
  // what they showed, so it is not copied. The layers in use keep their state and order.
  function copyLayerSettings(copier,source,target){
    const {PDFArray,PDFDict,PDFName,PDFNull,PDFRef,PDFString,PDFHexString}=PDFLib,key=PDFName.of('OCProperties'),type=PDFName.of('Type'),isLayer=item=>item instanceof PDFDict&&String(item.get(type))==='/OCG';
    for(const [ref,item] of source.context.enumerateIndirectObjects())if(isLayer(item)&&!copier.traversedObjects.has(ref))copier.traversedObjects.set(ref,PDFNull);
    const settings=copier.copy(source.catalog.get(key)),checked=new Map(),dropped=[];
    const clean=value=>{                       // true: a group without layers, at most its label
      const item=target.context.lookup(value);if(checked.has(item))return checked.get(item);checked.set(item,false);
      if(item instanceof PDFDict&&!isLayer(item))item.values().forEach(clean);
      if(!(item instanceof PDFArray))return false;
      for(let i=item.size()-1;i>=0;i--){const entry=item.get(i);if(entry===PDFNull||clean(entry)){item.remove(i);if(entry instanceof PDFRef)dropped.push(entry);}}
      const empty=item.asArray().every(entry=>entry instanceof PDFString||entry instanceof PDFHexString);
      checked.set(item,empty);return empty;
    };
    // A dropped group that is an object of its own would stay in the file with its label.
    clean(settings);dropped.forEach(ref=>target.context.delete(ref));target.catalog.set(key,settings);
  }
  async function assertSupportedSource(source,signal,parsed){
    signal?.throwIfAborted();if(!source)throw Error('처리할 원본 문서를 확인하지 못했습니다.');
    if(!layerChecks.has(source)){
      const inspect=hasLayers;
      if(parsed)layerChecks.set(source,inspect(parsed));
      else{const check=PDFLib.PDFDocument.load(source.libBytes).then(inspect);layerChecks.set(source,check);check.catch(()=>layerChecks.delete(source));}
    }
    const layered=await layerChecks.get(source);signal?.throwIfAborted();
    if(layered)throw Object.assign(Error('레이어 표시 설정이 있는 PDF를 안전하게 재구성할 수 없어 처리를 중단했습니다. 원본 프로그램에서 필요한 레이어만 포함한 PDF로 다시 저장한 뒤 사용해 주세요.'),{code:'PRIVACY_OPTIONAL_CONTENT'});
  }
  async function assertSupportedSources(list,sources,signal){
    for(const id of new Set(list.map(p=>p.docId)))await assertSupportedSource(sources.get(id),signal);
  }
  function nativeRecord(content,viewport,uid){
    const v=viewport.transform,w=viewport.width,h=viewport.height,words=[];
    for(const item of content.items||[]){
      const m=item.transform;if(!item.str?.trim()||!Array.isArray(m)||m.length!==6||!m.every(Number.isFinite)||!(item.width>0))continue;
      const length=Math.hypot(m[0],m[1]);if(!length)continue;
      const x=v[0]*m[4]+v[2]*m[5]+v[4],y=v[1]*m[4]+v[3]*m[5]+v[5];
      const dx=(v[0]*m[0]+v[2]*m[1])*item.width/length,dy=(v[1]*m[0]+v[3]*m[1])*item.width/length;
      const ux=v[0]*m[2]+v[2]*m[3],uy=v[1]*m[2]+v[3]*m[3];
      const xs=[x,x+dx,x+ux,x+dx+ux],ys=[y,y+dy,y+uy,y+dy+uy];
      const box=[Math.max(0,Math.min(...xs)/w),Math.max(0,Math.min(...ys)/h),Math.min(1,Math.max(...xs)/w),Math.min(1,Math.max(...ys)/h)];
      if(!box.every(Number.isFinite)||box[2]<=box[0]||box[3]<=box[1])continue;
      words.push({text:item.str,separator:'',box,nativeBasis:[x/w,y/h,dx/w,dy/h,ux/w,uy/h]});
    }
    return {uid,words,granularity:'line'};
  }

  const safe=new WeakSet(),sourceIds=new WeakMap();let seq=0,cache=null;
  function cacheKey(list,sources){return JSON.stringify(list.map(p=>{const source=sources.get(p.docId);if(source&&!sourceIds.has(source))sourceIds.set(source,++seq);return [sourceIds.get(source),p.uid,p.srcIndex,p.rotation,p.annots||[]];}));}
  function clearCache(){cache=null;}
  async function cached(list,sources,signal){
    const key=cacheKey(list,sources);if(cache?.key!==key)return null;
    signal?.throwIfAborted();const doc=await PDFLib.PDFDocument.load(cache.bytes);signal?.throwIfAborted();
    if(key!==cacheKey(list,sources))throw new DOMException('마스킹 설정이 바뀌었습니다.','AbortError');safe.add(doc);return doc;
  }
  const masksFor=list=>list.map(p=>(p.annots||[]).filter(a=>a.shape==='redaction').map(a=>[a.nx,a.ny,a.nw,a.nh]));
  async function redact(doc,list,{signal,onProgress,sources}={}){
    if(!isMasked(list))return doc;signal?.throwIfAborted();
    const key=sources?cacheKey(list,sources):null,masks=masksFor(list);
    // Page copying can drop catalog layer visibility before this document reaches
    // MuPDF. Check the original sources, including unmasked pages in this export.
    if(sources)await assertSupportedSources(list,sources,signal);
    const bytes=await doc.save({useObjectStreams:true,updateFieldAppearances:false});
    const result=await PDFPrivacyNative.run(bytes,masks,{signal,onProgress});signal?.throwIfAborted();
    if(sources&&key!==cacheKey(list,sources))throw new DOMException('마스킹 설정이 바뀌었습니다.','AbortError');
    // One bounded cache of the sanitized document only. Never cache source
    // pixels, rendering canvases, PDF instances or results of Pro settings here.
    cache=sources&&result.bytes.length<=24*1024*1024?{key,bytes:result.bytes}:null;
    const clean=await PDFLib.PDFDocument.load(result.bytes);clean.setProducer('PDF Studio 6.1.2; MuPDF 1.28.1 (AGPL-3.0-or-later); pdf-lib');safe.add(clean);return clean;
  }
  async function flatten(doc,{signal,docOptions={},onProgress,onText,pageSources=[],ocr=[],ocrApplied=false}={}){
    signal?.throwIfAborted();if(pageSources.length!==doc.getPageCount())throw Error('마스킹 문서의 페이지 대응을 확인하지 못했습니다.');
    if(!safe.has(doc))doc=await redact(doc,pageSources,{signal,onProgress});
    const accepted=ocr.filter(r=>pageSources.some(p=>currentOCR(r,p)));
    if(!ocrApplied&&accepted.length)await PDFOCR.apply(doc,accepted,{signal,pageIds:pageSources.map(p=>p.uid)});
    const result=await PDFPrivacyNative.run(await doc.save({useObjectStreams:true,updateFieldAppearances:false}),pageSources.map(()=>[]),{signal,onProgress});signal?.throwIfAborted();
    const clean=await PDFLib.PDFDocument.load(result.bytes);clean.setProducer('PDF Studio 6.1.2; MuPDF 1.28.1 (AGPL-3.0-or-later); pdf-lib');safe.add(clean);
    if(onText){
      let searchable=0,pendingOCR=0;
      const task=pdfjsLib.getDocument({data:result.bytes.slice(),...docOptions});
      try{const pdf=await task.promise;for(let i=0;i<pageSources.length;i++){signal?.throwIfAborted();const p=await pdf.getPage(i+1),has=(await p.getTextContent()).items.some(t=>t.str?.trim());if(has)searchable++;else if(isMasked([pageSources[i]]))pendingOCR++;p.cleanup();}}
      finally{await task.destroy();}
      onText({pages:searchable,ocrPages:accepted.length,pendingOCR,preservedPages:pageSources.length,rasterizedPages:0,maskedPages:pageSources.filter(p=>isMasked([p])).length});
    }
    return clean;
  }
  const inherit=(target,source)=>{if(safe.has(source))safe.add(target);return target;};
  root.PDFPrivacy={isMasked,gridStep,maskKey,nativeRecord,flatten,redact,cached,clearCache,inherit,hasLayers,copyLayeredPages,assertSupportedSource,assertSupportedSources};
  if(typeof module!=='undefined')module.exports={isMasked,maskKey,nativeRecord,currentOCR};
})(globalThis);
