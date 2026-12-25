
"use strict";
/* ── 인라인 자산 어댑터 ──────────────────────────────────────────
   pdf.js가 네트워크로 받아오던 cmap/표준폰트를 파일 내부에서 공급 */
function b64bytes(s){
  const bin = atob(s), u = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) u[i] = bin.charCodeAt(i);
  return u;
}
class InlineCMapReaderFactory{
  constructor(){}
  async fetch({ name }){
    const d = INLINE_CMAPS[name];
    if(!d) throw new Error('내장되지 않은 CMap: ' + name);
    return { cMapData: b64bytes(d), compressionType: 1 };
  }
}
class InlineStandardFontDataFactory{
  constructor(){}
  async fetch({ filename }){
    const d = INLINE_FONTS[filename] || INLINE_FONTS[filename + '.pfb'] || INLINE_FONTS[filename + '.ttf'];
    if(!d) throw new Error('내장되지 않은 표준폰트: ' + filename);
    return b64bytes(d);
  }
}
const DOC_OPTS = {
  isEvalSupported: false,
  cMapUrl: 'inline/', cMapPacked: true, CMapReaderFactory: InlineCMapReaderFactory,
  standardFontDataUrl: 'inline/', StandardFontDataFactory: InlineStandardFontDataFactory,
};
// 워커 스크립트를 본문에 인라인했으므로 globalThis.pdfjsWorker 가 이미 존재한다.
// pdf.js는 이를 감지해 별도 파일 요청 없이 메인스레드 워커로 동작한다.
const { PDFDocument, degrees, rgb,
  pushGraphicsState, popGraphicsState, setGraphicsState,
  moveTo, appendBezierCurve, closePath, fillAndStroke, stroke: opStroke,
  setLineWidth, setStrokingColor, setFillingColor, setDashPattern, concatTransformationMatrix } = PDFLib;

/* ── 상태 ── */
const SWATCH = ['#00806a','#3B6FB6','#B5651D','#7B4EA8','#0E8A9E','#A8322F','#5D7A34','#8A6D1F'];
const docs = new Map();
const stamps = new Map();                 // 페이지 위에 붙인 사진 원본
let pages = [], origCount = 0, docSeq = 0, uidSeq = 0, stampSeq = 0;
let lastClicked = null, previewUid = null;
let leaveWarningActive = false;

function hasWorkspaceToLose(){
  return pages.length > 0 || docs.size > 0 || document.body.classList.contains('is-busy');
}
function warnBeforeLeaving(event){
  if(!hasWorkspaceToLose())return;
  event.preventDefault();
  event.returnValue = true;
}
function syncLeaveWarning(){
  const active = hasWorkspaceToLose();
  if(active === leaveWarningActive)return;
  leaveWarningActive = active;
  if(active)window.addEventListener('beforeunload', warnBeforeLeaving);
  else window.removeEventListener('beforeunload', warnBeforeLeaving);
}

const $ = id => document.getElementById(id);
const board = $('board');
const idle = () => new Promise(r => setTimeout(r, 0));
const esc = s => String(s).replace(/[&<>"]/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
const clamp = (v,a,b) => Math.max(a, Math.min(b, v));

function toast(msg, isErr){
  const t = $('toast');
  t.innerHTML = '<svg class="ic"><use href="#i-' + (isErr ? 'alert' : 'check') + '"/></svg><span></span>';
  t.querySelector('span').textContent = msg;
  t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(t._t); t._t = setTimeout(() => t.className = '', 3400);
}
const progress = p => { $('bar').style.width = (p <= 0 || p >= 100 ? 0 : p) + '%'; globalThis.PDFWorkProgress?.update(p); };
const busy = (on, label) => { const wasBusy=document.body.classList.contains('is-busy'); $('busyText').textContent = label || '처리 중…'; $('busy').classList.toggle('on', !!on); document.body.classList.toggle('is-busy',!!on); syncLeaveWarning(); if(on&&!wasBusy)globalThis.PDFWorkProgress?.start();else if(!on&&wasBusy)globalThis.PDFWorkProgress?.stop(); };
const buzz = ms => { try{ navigator.vibrate && navigator.vibrate(ms); }catch(_){} };

/* ════════════════════════════════════════════════════════════
   파일 적재 — PDF는 그대로, 사진은 1페이지 PDF로 변환해 합류
   ════════════════════════════════════════════════════════════ */
const IMG_RE = /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i;
const isImage = f => (f.type && f.type.startsWith('image/')) || IMG_RE.test(f.name);
const isPdf   = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

// 캔버스를 거쳐 PNG로 표준화 (webp·gif·bmp·avif 등 pdf-lib이 못 읽는 형식 대응)
async function toPngBytes(file){
  const url = URL.createObjectURL(file);
  try{
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i); i.onerror = () => rej(new Error('이미지 디코딩 실패'));
      i.src = url;
    });
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    return new Uint8Array(await blob.arrayBuffer());
  }finally{ URL.revokeObjectURL(url); }
}

// 휴대폰은 세로 사진을 누운 채로 저장하고 방향만 EXIF에 적는다. PDF에는 그런 정보가
// 없으므로 화소는 그대로 두고 방향을 읽어 그릴 때 돌린다. 촬영 위치는 EXIF 말고도 XMP·
// IPTC 등에 적히므로 색을 정하는 정보만 남기고 모두 빼며, 뒤에 붙은 다른 사진도 자른다.
const JPEG_COLOR_NOTES = { 0xe0:'JFIF', 0xe2:'ICC_PROFILE', 0xee:'Adobe' };
function readJpeg(raw){
  const parts = []; let orientation = 0, from = 0, at = 2;
  const cut = (start,end) => { parts.push(raw.subarray(from,start)); from = end; };
  if(raw[0] === 0xff && raw[1] === 0xd8) while(raw[at] === 0xff && at+2 <= raw.length){
    const marker = raw[at+1], end = at+2+raw[at+2]*256+raw[at+3], starts = name => Array.from(name).every((c,i) => raw[at+4+i] === c.charCodeAt(0));
    if(marker === 0xff){ at++; continue; }
    if(marker === 0xd9){ if(at+2 < raw.length) cut(at+2,raw.length); break; }    // end of the picture
    if(marker < 0xc0 || !(end >= at+4 && end <= raw.length)) break;              // damaged
    if(marker >= 0xe0 && marker <= 0xef || marker === 0xfe){
      if(marker === 0xe1 && starts('Exif')) orientation ||= exifOrientation(raw.subarray(at+10,end));
      if(!JPEG_COLOR_NOTES[marker] || !starts(JPEG_COLOR_NOTES[marker])) cut(at,end);
    }
    at = end;
    // Picture data runs up to the next marker that is neither padding (0) nor a restart.
    if(marker === 0xda) while((at = raw.indexOf(0xff,at)) >= 0 && (raw[at+1] === 0 || raw[at+1] >= 0xd0 && raw[at+1] <= 0xd7)) at += 2;
  }
  if(!parts.length) return { bytes: raw, orientation: 1 };
  parts.push(raw.subarray(from));
  const bytes = new Uint8Array(parts.reduce((n,part) => n+part.length, 0)); let offset = 0;
  for(const part of parts){ bytes.set(part,offset); offset += part.length; }
  return { bytes, orientation: orientation || 1 };
}
function exifOrientation(tiff){
  try{
    const view = new DataView(tiff.buffer,tiff.byteOffset,tiff.byteLength), little = view.getUint16(0) === 0x4949;
    const start = view.getUint32(4,little), count = view.getUint16(start,little);
    for(let i=0;i<count;i++){
      const entry = start+2+i*12; if(view.getUint16(entry,little) !== 0x0112) continue;
      const value = view.getUint16(entry+8,little); return value >= 1 && value <= 8 ? value : 1;
    }
  }catch(_){}                                                    // 잘린 EXIF: 저장된 방향 그대로 쓴다
  return 1;
}
// EXIF 방향별로, 저장된 사진(가로·세로 1, 아래쪽이 0)이 바로 선 사진의 어디에 놓이는지
const PHOTO_TURNS = { 2:[-1,0,0,1,1,0], 3:[-1,0,0,-1,1,1], 4:[1,0,0,-1,0,1], 5:[0,-1,-1,0,1,1], 6:[0,-1,1,0,0,1], 7:[0,1,1,0,0,0], 8:[0,1,-1,0,1,0] };
function drawPhoto(page, img, orientation, { x, y, width, height, rotate = degrees(0), opacity }){
  const turn = PHOTO_TURNS[orientation];
  if(!turn) return page.drawImage(img, { x, y, width, height, rotate, opacity });
  const angle = rotate.angle*Math.PI/180, cos = Math.cos(angle), sin = Math.sin(angle);
  page.pushOperators(pushGraphicsState(),
    concatTransformationMatrix(width*cos, width*sin, -height*sin, height*cos, x, y), concatTransformationMatrix(...turn));
  page.drawImage(img, { x: 0, y: 0, width: 1, height: 1, opacity });
  page.pushOperators(popGraphicsState());
}

async function embedAnyImage(doc, file){
  const type = (file.type || '').toLowerCase();
  const raw = new Uint8Array(await file.arrayBuffer());
  if(/jpe?g/.test(type) || /\.jpe?g$/i.test(file.name)){
    try{ const { bytes, orientation } = readJpeg(raw); return { img: await doc.embedJpg(bytes), bytes, orientation, mime: 'image/jpeg' }; }catch(_){}
  }
  if(/png/.test(type) || /\.png$/i.test(file.name)){
    try{ return { img: await doc.embedPng(raw), bytes: raw, mime: 'image/png' }; }catch(_){}
  }
  const png = await toPngBytes(file);                 // 그 외 형식·손상 헤더는 캔버스 경유
  return { img: await doc.embedPng(png), bytes: png, mime: 'image/png' };
}

// 사진 한 장 → A4 판형에 꽉 맞춘 1페이지 PDF
async function imageToPdfBytes(file){
  const doc = await PDFDocument.create();
  const { img, orientation } = await embedAnyImage(doc, file);
  const [iw, ih] = orientation > 4 ? [img.height, img.width] : [img.width, img.height];
  const land = iw > ih;
  const boxW = land ? 841.89 : 595.28, boxH = land ? 595.28 : 841.89;
  const s = Math.min(boxW / iw, boxH / ih);
  const w = Math.round(iw * s), h = Math.round(ih * s);
  const page = doc.addPage([w, h]);
  drawPhoto(page, img, orientation, { x: 0, y: 0, width: w, height: h });
  return doc.save({ useObjectStreams: true });
}

let importController=null;
async function loadFiles(fileList){
  if(importController||document.body.classList.contains('is-busy'))return;
  const all=[...fileList],files=all.filter(f=>isPdf(f)||isImage(f));
  if(!files.length){toast('PDF 또는 이미지 파일만 추가할 수 있습니다',true);return;}
  if(files.length<all.length)toast(`지원하지 않는 파일 ${all.length-files.length}개는 건너뜁니다`,true);
  const controller=new AbortController(),signal=controller.signal;importController=controller;
  const cancel=$('busyCancel');
  let history=null,started=false,priorCancel,priorHidden,priorDisabled;
  try{
    if(typeof textUpdate!=='undefined')await textUpdate;
    if(document.body.classList.contains('is-busy')||(typeof finishTextEdit==='function'&&!finishTextEdit(true)))return;
    history=typeof captureEditHistory==='function'?captureEditHistory():null;
    priorCancel=cancel.onclick;priorHidden=cancel.hidden;priorDisabled=cancel.disabled;
    busy(true,'문서를 읽는 중…');started=true;cancel.hidden=false;cancel.disabled=false;
    cancel.onclick=()=>{controller.abort();$('busyText').textContent='불러오기를 취소하는 중…';};
    await idle();
    for(let fileIndex=0;fileIndex<files.length;fileIndex++){
      const file=files[fileIndex];let loading=null,pdf=null,committed=false;
      const abort=()=>{void loading?.destroy().catch(()=>{});};
      try{
        signal.throwIfAborted();
        const image=!isPdf(file)&&isImage(file);
        busy(true,`${file.name} — ${image?'사진을 페이지로 변환 중…':'여는 중…'}`);await idle();
        const raw=image?await imageToPdfBytes(file):new Uint8Array(await file.arrayBuffer());signal.throwIfAborted();
        let libBytes=raw.slice(0);
        loading=pdfjsLib.getDocument({data:raw,...DOC_OPTS});signal.addEventListener('abort',abort,{once:true});pdf=await loading.promise;
        // An owner password restricts editing but does not ask to open. pdf.js shows such a
        // file, while pdf-lib refuses to load it for saving: keep an unencrypted copy.
        const restricted=!image&&!!(await pdf.getMetadata().catch(()=>null))?.info?.EncryptFilterName;
        if(restricted){
          signal.throwIfAborted();busy(true,`${file.name} — 편집 제한을 확인하는 중…`);
          try{
            const plain=await PDFPrivacyNative.unlock(libBytes,{signal});if(plain.pages!==pdf.numPages)throw Error('page count changed');
            libBytes=plain.bytes;
          }catch(e){signal.throwIfAborted();throw Object.assign(Error(e.message),{code:'RESTRICTED'});}
        }
        const entries=[];
        for(let i=1;i<=pdf.numPages;i++){
          signal.throwIfAborted();const sourcePage=await pdf.getPage(i),size=sourcePage.getViewport({scale:1});
          entries.push({thumbRatio:size.width/size.height,uid:'p'+(++uidSeq),srcIndex:i-1,rotation:0,canvas:null});
          if(pdf.numPages>1)busy(true,`${file.name} — ${i}/${pdf.numPages}페이지`);
          progress((fileIndex+i/pdf.numPages)/files.length*100);if(i%4===0)await idle();
        }
        signal.throwIfAborted();
        // Commit a complete readable file; cancellation or a corrupt later
        // page must not leave a silently truncated document in the workspace.
        const docId='d'+(++docSeq);
        docs.set(docId,{name:file.name,libBytes,pdfjsDoc:pdf,kind:image?'image':'pdf',color:SWATCH[(docSeq-1)%SWATCH.length],count:pdf.numPages,restricted});
        for(const p of entries){p.docId=docId;pages.push(p);}origCount+=entries.length;committed=true;
        if(restricted)toast(`${file.name} — 편집 제한이 걸린 문서입니다. 편집할 수 있지만 저장한 파일에는 제한이 남지 않습니다`);
      }catch(e){
        if(signal.aborted)break;
        console.error(e);const m=e?.message||'';
        const msg=e?.code==='RESTRICTED'?'편집 제한이 걸린 문서를 저장할 수 있게 준비하지 못했습니다. 연결을 확인하고 다시 열어 주세요':/password/i.test(m)?'암호가 설정된 파일입니다':/디코딩/.test(m)?'이미지를 읽을 수 없습니다':'손상되었거나 읽을 수 없는 파일입니다';
        toast(`${file.name} — ${msg}`,true);
      }finally{
        signal.removeEventListener('abort',abort);if(!committed)await loading?.destroy().catch(()=>{});
      }
    }
  }finally{
    try{
      if(started){render();if(pages.length&&!previewUid)void showPreview(pages[0]);if(typeof commitEditHistory==='function')commitEditHistory(history,'파일 추가');}
    }finally{
      if(started){busy(false);progress(0);if(signal.aborted)toast('불러오기를 취소했습니다. 완료된 파일과 기존 편집은 유지됩니다.');}
      if(started){cancel.onclick=priorCancel;cancel.hidden=priorHidden;cancel.disabled=priorDisabled;}
      importController=null;
    }
  }
}

async function renderThumb(pdf, pageNo, maxWidth=300){
  const page = await pdf.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const scale = Math.min(maxWidth / base.width, maxWidth*380/300 / base.height) * dpr;
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
  try{await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;return canvas;}
  catch(error){canvas.width=canvas.height=0;throw error;}
  finally{page.cleanup();}
}

/* ════════════════════════════════════════════════════════════
   렌더링
   ════════════════════════════════════════════════════════════ */
function render(){
  syncLeaveWarning();
  const has = pages.length > 0;
  $('empty').hidden = has;
  $('boardWrap').hidden = !has;
  $('previewPanel').hidden = !has;
  $('colsCtrl').hidden = !has;
  $('divider').hidden = !has;
  $('drawer').hidden = !has;
  $('btnPreview').hidden = !has;
  $('btnInfo').hidden = !has;
  $('viewSwitch').hidden = !has;
  $('actionBar').hidden = !has;
  measureActionBar();
  if(!has) setMobileView('board');
  syncPreviewVisible();

  if(previewUid && !pages.some(p => p.uid === previewUid)) previewUid = null;

  if(typeof resetThumbnailObserver==='function')resetThumbnailObserver();
  board.innerHTML = '';
  const frag = document.createDocumentFragment();
  pages.forEach((p, idx) => frag.appendChild(makeCard(p, idx)));
  board.appendChild(frag);

  renderInfo();

  const shown = pages.find(p => p.uid === previewUid);
  if(shown) setPvTitle(shown);
  syncCounts();
}

function renderInfo(){
  const list = PDFSource.groups(pages,docs).map(d => `
    <div class="doc-item">
      <div class="doc-swatch" style="background:${d.color}"></div>
      <div style="min-width:0">
        <div class="doc-name"><svg class="ic"><use href="#i-${d.kind === 'image' ? 'photo' : 'file'}"/></svg>${esc(d.name)}</div>
        <div class="doc-meta">원본 ${d.count}p · 현재 ${d.used}p 사용</div>
      </div>
    </div>`).join('') || '<div class="doc-meta">불러온 문서가 없습니다</div>';

  const stats = `
    <div class="stat-row"><span>원본 페이지</span><b>${origCount}</b></div>
    <div class="stat-row${pages.length !== origCount ? ' changed' : ''}"><span>현재 페이지</span><b>${pages.length}</b></div>
    <div class="stat-row"><span>선택됨</span><b>${selected().length}</b></div>
    <div class="stat-row"><span>강조 표시</span><b>${pages.reduce((n, p) => n + (p.annots ? p.annots.length : 0), 0)}</b></div>`;

  $('infoDesktop').innerHTML =
    `<div class="dc-block"><div class="label">불러온 문서</div>${list}</div>` +
    `<div class="dc-block"><div class="label">현황</div>${stats}</div>`;
  $('infoMobile').innerHTML =
    `<div class="dc-block"><div class="label">불러온 문서</div>${list}</div>` +
    `<div class="dc-block"><div class="label">현황</div>${stats}</div>`;
  if(typeof syncDocumentFilename==='function')syncDocumentFilename();
}

function syncCounts(){
  const n = selected().length, any = pages.length > 0;
  $('lgCount').textContent = pages.length;
  $('segBoardN').textContent = pages.length;
  $('dtBadge').textContent = pages.length + 'p';
  $('selN').textContent = n;
  $('selBar').style.display = n ? 'flex' : 'none';
  document.body.classList.toggle('selmode', n > 0);
  measureActionBar();

  ['btnRotL','btnRotR','btnDel','mbRotL','mbRotR','mbDel'].forEach(id => $(id).disabled = n === 0);
  ['btnAll','btnSave','btnSaveMore','btnReset','mbSave','btnPrint','mbPrint'].forEach(id => $(id).disabled = !any);
  const all = any && n === pages.length;
  $('btnAll').lastChild.textContent = all ? '전체 해제' : '전체 선택';
  $('mbAll').textContent = all ? '전체 해제' : '전체';
  for(const id of ['btnAll','mbAll']) $(id).setAttribute('aria-pressed',String(all));
  for(const p of pages)if(p.el)p.el.querySelector('.pick')?.setAttribute('aria-pressed',String(p.el.classList.contains('selected')));
  if(typeof syncPageNavigation==='function')syncPageNavigation();
  const stat = $('infoDesktop').querySelectorAll('.stat-row b')[2];
  if(stat) stat.textContent = n;
  const stat2 = $('infoMobile').querySelectorAll('.stat-row b')[2];
  if(stat2) stat2.textContent = n;
  if(typeof syncProState === 'function') syncProState();
  if(typeof syncPrivacy==='function')syncPrivacy();
  if(typeof scheduleCompressionDiagnosis==='function')scheduleCompressionDiagnosis();
}

// 하단 액션바가 가리는 높이를 CSS 변수로 알려 미리보기 맞춤 배율이 어긋나지 않게 한다
function measureActionBar(){
  const bar = $('actionBar');
  const h = (bar.hidden || getComputedStyle(bar).display === 'none') ? 0 : bar.offsetHeight;
  document.documentElement.style.setProperty('--abH', h + 'px');
}

function makeCard(p, idx){
  const d = PDFSource.page(p,docs);
  const el = document.createElement('div');
  el.className = 'page'; el.draggable = true; el.dataset.uid = p.uid; el.tabIndex = 0;
  el.setAttribute('role','listitem');
  el.setAttribute('aria-label',`${idx+1}페이지 · ${d.name} · 원본 ${d.index+1}페이지`);
  el.setAttribute('aria-posinset',idx+1);el.setAttribute('aria-setsize',pages.length);
  el.innerHTML = `
    <div class="sheet">
      <div class="spine" style="background:${d.color}"></div>
      ${p.rotation ? `<div class="rot-tag">${p.rotation}°</div>` : ''}
      ${d.kind === 'image' ? '<div class="img-tag" title="사진에서 만든 페이지"><svg class="ic"><use href="#i-photo"/></svg></div>' : ''}
    </div>
    <div class="plate">${idx + 1}</div>
    <button type="button" class="pick" aria-label="${idx+1}페이지 선택" aria-pressed="false"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg></button>
    <div class="pfoot">
      <span class="src" title="${esc(d.name)} · 원본 ${d.index + 1}p">${esc(d.name)}</span>
      <span class="acts">
        <button class="icon-btn" data-act="rot" title="오른쪽 회전"><svg class="ic"><use href="#i-rot-r"/></svg></button>
        <button class="icon-btn del" data-act="del" title="삭제"><svg class="ic"><use href="#i-trash"/></svg></button>
        <button type="button" class="icon-btn" data-act="menu" title="페이지 작업" aria-label="${idx+1}페이지 작업" aria-haspopup="menu" aria-expanded="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/></svg></button>
      </span>
    </div>`;
  // Keep the imported raster immutable; rotate a display copy and layer the
  // current markup over it in the same fitted page coordinates in both modes.
  const thumb=document.createElement('div');thumb.className='page-thumbnail';
  const c=document.createElement('canvas'),swap=p.rotation%180;
  if(p.canvas){
  c.width=swap?p.canvas.height:p.canvas.width;c.height=swap?p.canvas.width:p.canvas.height;
  const ctx=c.getContext('2d');ctx.translate(c.width/2,c.height/2);ctx.rotate(p.rotation*Math.PI/180);ctx.drawImage(p.canvas,-p.canvas.width/2,-p.canvas.height/2);
  }else c.width=c.height=1;
  const overlay=document.createElementNS(SVGNS,'svg');overlay.setAttribute('class','thumbnail-markup');overlay.setAttribute('viewBox',`0 0 ${c.width} ${c.height}`);overlay.setAttribute('aria-hidden','true');
  thumb.append(c,overlay);el.querySelector('.sheet').appendChild(thumb);
  p.el = el;
  if(typeof observeThumbnail==='function')observeThumbnail(p);
  syncPageThumbnail(p);
  if(p.uid === previewUid) el.classList.add('previewing');

  el.querySelector('[data-act="rot"]').onclick = e => { e.stopPropagation(); rotate([p], 90); };
  el.querySelector('[data-act="del"]').onclick = e => { e.stopPropagation(); remove([p]); };
  el.ondblclick = e => { if(e.target.closest('button'))return;if(typeof proMode!=='undefined'&&proMode==='pro'&&isMobile()){setLivePreviewOpen(true);showPreview(p);}else if(isMobile()) setMobileView('preview'); else preview(p); };
  el.onclick = e => select(pages.indexOf(p), e);
  el.querySelector('.pick').onclick=e=>{e.stopPropagation();select(pages.indexOf(p),{ctrlKey:true,shiftKey:e.shiftKey});};
  return el;
}

const thumbnailSignatures=new WeakMap();
function syncPageThumbnail(p){
  const overlay=p?.el?.querySelector('.thumbnail-markup');if(!overlay)return;
  const annotations=p.annots||[],signature=JSON.stringify(annotations);
  if(thumbnailSignatures.get(overlay)===signature)return;
  const c=p.el.querySelector('.page-thumbnail canvas');
  overlay.replaceChildren(...annotations.map(a=>annoToSVG(a,c.width,c.height,p.rotation)));
  thumbnailSignatures.set(overlay,signature);
}

/* ── 선택 ── */
const selected = () => pages.filter(p => p.el && p.el.classList.contains('selected'));
function select(idx, e){
  if(idx < 0) return;
  if(e.shiftKey && lastClicked !== null){
    const a = Math.min(lastClicked, idx), b = Math.max(lastClicked, idx);
    for(let i = a; i <= b; i++) pages[i].el.classList.add('selected');
  }else if(e.ctrlKey || e.metaKey || (isMobile() && selected().length > 1)){
    pages[idx].el.classList.toggle('selected');
  }else{
    pages.forEach(p => p.el.classList.remove('selected'));
    pages[idx].el.classList.add('selected');
  }
  lastClicked = idx;
  showPreview(pages[idx]);
  syncCounts();
}

/* ════════════════════════════════════════════════════════════
   미리보기
   ════════════════════════════════════════════════════════════ */
let pvToken = 0, pvZoom = 1, pvFitScale = 1, pvScale = 1, pvPointWidth=595, pvPointHeight=842, pvRenderTask=null;
const PV_ZOOM_MIN = 0.4, PV_ZOOM_MAX = 8;
const previewVisible = () => !$('previewPanel').hidden &&
  !(mainEl.classList.contains('preview-off')) &&
  !(mainEl.classList.contains('layout-mobile') && !mainEl.classList.contains('view-preview'));

function setPvTitle(p){
  const d = PDFSource.page(p,docs);
  $('pvT1').textContent = `${pages.indexOf(p) + 1}번 페이지`;
  $('pvT2').textContent = `${d.name} · 원본 ${d.index + 1}p`;
}

async function showPreview(p){
  if(!p) return;
  const my=++pvToken;pvRenderTask?.cancel();pvRenderTask=null;
  if(p.uid!==previewUid){
    if(typeof textUpdate!=='undefined')await textUpdate;
    if(my!==pvToken)return;
    if(typeof finishTextEdit==='function'&&!finishTextEdit(true))return;
    selAnno=null;
    if(typeof finishReviewStampForNavigation==='function')finishReviewStampForNavigation();
  }
  previewUid = p.uid;
  pages.forEach(x => x.el && x.el.classList.toggle('previewing', x.uid === p.uid));
  setPvTitle(p);
  if(typeof syncLivePreview === 'function') syncLivePreview();
  if(document.body.dataset.mode === 'pro') return;
  if(!previewVisible()) return;               // 안 보이면 렌더링 비용을 쓰지 않는다

  $('pvPlaceholder').hidden = true;
  $('pvZoomCtrl').hidden = false;

  const d = docs.get(p.docId);
  const page = await d.pdfjsDoc.getPage(p.srcIndex + 1);
  if(my !== pvToken) return;

  $('annoBar').hidden = false;
  const box = $('pvBody').getBoundingClientRect();
  const rot = (page.getViewport({ scale: 1 }).rotation + p.rotation) % 360;
  const probe = page.getViewport({ scale: 1, rotation: rot });
  const pad = isMobile() ? 20 : 36;
  pvFitScale = Math.max(0.05, Math.min((box.width - pad) / probe.width, (box.height - pad) / probe.height));
  if(document.body.classList.contains('editing-focus')&&!isMobile())pvFitScale=Math.max(.05,Math.min(box.width-pad,760)/probe.width);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let cssScale = Math.min(pvFitScale * pvZoom, 8, Math.sqrt(16000000/(probe.width*probe.height))/dpr);
  const vp = page.getViewport({ scale: cssScale * dpr, rotation: rot });

  const c = document.createElement('canvas');c.id='pvCanvas';
  c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  c.style.width = Math.floor(vp.width / dpr) + 'px';
  c.style.height = Math.floor(vp.height / dpr) + 'px';
  const task=page.render({canvasContext:c.getContext('2d'),viewport:vp});pvRenderTask=task;
  try{await task.promise;}catch(e){c.width=c.height=0;if(my!==pvToken||e.name==='RenderingCancelledException')return;throw e;}
  finally{if(pvRenderTask===task)pvRenderTask=null;page.cleanup();}
  if(my !== pvToken){c.width=c.height=0;return;}
  const old=$('pvCanvas');c.setAttribute('aria-label',old.getAttribute('aria-label')||'페이지 미리보기');old.replaceWith(c);old.width=old.height=0;

  $('pvStage').hidden = false;
  $('pvZoomVal').textContent = Math.round(pvZoom * 100) + '%';
  $('annoBar').hidden = false;
  pvScale = cssScale;                         // pt → CSS px
  pvPointWidth=probe.width*(page.userUnit||1);pvPointHeight=probe.height*(page.userUnit||1);
  layoutOverlay(c.width, c.height);
  renderAnnots();
  if(typeof syncLineEditMode==='function')syncLineEditMode();
  if(typeof renderHighlightLayer==='function')await renderHighlightLayer(page,page.getViewport({scale:c.clientWidth/probe.width,rotation:rot}),my);
}
function setZoom(z){
  pvZoom = clamp(z, PV_ZOOM_MIN, PV_ZOOM_MAX);
  $('pvZoomVal').textContent = Math.round(pvZoom * 100) + '%';
  const p = pages.find(x => x.uid === previewUid);
  if(p) showPreview(p);
}
function clearPreview(){
  if(typeof clearHighlightLayer==='function')clearHighlightLayer();
  if(typeof finishTextEdit==='function')finishTextEdit(false);
  pvRenderTask?.cancel();pvRenderTask=null;$('pvCanvas').width=$('pvCanvas').height=0;
  previewUid = null; pvToken++; pvZoom = 1; selAnno = null;
  $('pvStage').hidden = true; $('pvPlaceholder').hidden = false;
  $('pvZoomCtrl').hidden = true; $('annoBar').hidden = true;
  $('pvOverlay').innerHTML = '';
  $('pvT1').textContent = '미리보기'; $('pvT2').textContent = '페이지를 선택하세요';
  $('pvZoomVal').textContent = '100%';
}

/* ════════════════════════════════════════════════════════════
   영역 강조 · 사진 붙이기 (주석)
   좌표는 표시공간 정규화값(nx,ny,nw,nh: 0~1) → 줌/폭 변화에 안전
   ════════════════════════════════════════════════════════════ */
const SVGNS = 'http://www.w3.org/2000/svg';
let annoUidSeq = 0, selAnno = null, pendingStamp = null;
const annoStyle = { tool:'none', stroke:'#BF342E', fill:'#FFE082', lineWidth:2, dash:'solid', opacity:0.35 };
const curAnnots = () => { const p = pages.find(x => x.uid === previewUid); return p ? (p.annots ||= []) : []; };

function layoutOverlay(w, h){
  const ov = $('pvOverlay');
  ov.setAttribute('viewBox', `0 0 ${w} ${h}`);
}
function hexToRgb(hex){
  const n = parseInt(hex.slice(1), 16);
  return { r:(n>>16&255)/255, g:(n>>8&255)/255, b:(n&255)/255 };
}
// 사각형 둘레를 따라 바깥쪽 범프(구름) 제어점 생성 — 중심에서 바깥으로 밀어 방향 무관
function cloudSamples(x, y, w, h, r){
  const cx = x + w/2, cy = y + h/2;
  const corners = [[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
  const pts = [];
  for(let e=0;e<4;e++){
    const A = corners[e], B = corners[(e+1)%4];
    const len = Math.hypot(B[0]-A[0], B[1]-A[1]);
    const n = Math.max(1, Math.round(len/(2*r)));
    for(let i=0;i<n;i++) pts.push([A[0]+(B[0]-A[0])*i/n, A[1]+(B[1]-A[1])*i/n]);
  }
  const segs = [];
  for(let i=0;i<pts.length;i++){
    const P = pts[i], Q = pts[(i+1)%pts.length];
    const mx = (P[0]+Q[0])/2, my = (P[1]+Q[1])/2;
    let ox = mx-cx, oy = my-cy; const d = Math.hypot(ox,oy)||1; ox/=d; oy/=d;
    const push = r*1.15;
    segs.push({ P, Q, C1:[P[0]+ox*push, P[1]+oy*push], C2:[Q[0]+ox*push, Q[1]+oy*push] });
  }
  return { start:pts[0], segs };
}
function cloudPathD(x, y, w, h, r){
  const { start, segs } = cloudSamples(x, y, w, h, r);
  let d = `M ${start[0]} ${start[1]} `;
  for(const s of segs) d += `C ${s.C1[0]} ${s.C1[1]} ${s.C2[0]} ${s.C2[1]} ${s.Q[0]} ${s.Q[1]} `;
  return d + 'Z';
}
const cloudRadius = (w, h) => Math.max(5, Math.min(16, Math.min(w, h)/8));

// 사진 주석은 원본 비율을 유지한다
function fixAspect(a, w, h){
  const st = stamps.get(a.stamp); if(!st) return;
  const px = Math.abs(a.nw) * w;
  a.nh = (a.turn%180 ? px * st.ratio : px / st.ratio) / h;
}

function annoToSVG(a, w, h, rotation=0){
  if(a.shape==='arrow')return PDFArrow.svg(a,w,h);
  if(a.shape==='highlight'&&a.quads)return highlightToSVG(a,w,h);
  // Corrected PDF lines are stored in the source orientation and follow rotation.
  if(a.shape==='text')return a.lineEdit?PDFLineEdit.svg(a,w,h,rotation):PDFMarkupText.svg(a,w,h);
  const x = a.nx*w, y = a.ny*h, bw = a.nw*w, bh = a.nh*h;
  let el;
  if(a.shape === 'image'){
    const st = stamps.get(a.stamp);
    el = document.createElementNS(SVGNS,'image');
    // A photo pasted before the page was turned lies on its side with the page.
    const cx = x+bw/2, cy = y+bh/2, side = a.turn%180, iw = Math.abs(side?bh:bw), ih = Math.abs(side?bw:bh);
    el.setAttributeNS('http://www.w3.org/1999/xlink','href', st ? st.url : '');
    el.setAttribute('href', st ? st.url : '');
    el.setAttribute('x', cx-iw/2); el.setAttribute('y', cy-ih/2);
    el.setAttribute('width', iw); el.setAttribute('height', ih);
    if(a.turn) el.setAttribute('transform', `rotate(${a.turn} ${cx} ${cy})`);
    el.setAttribute('preserveAspectRatio','none');
    el.setAttribute('opacity', a.opacity);
    el.setAttribute('class','anno'); el.dataset.uid = a.id;
    return el;
  }
  const sw = a.lineWidth * pvScale;
  const dash = a.dash === 'dashed' ? `${sw*3} ${sw*2}` : '';
  if(a.shape === 'ellipse'){
    el = document.createElementNS(SVGNS,'ellipse');
    el.setAttribute('cx', x+bw/2); el.setAttribute('cy', y+bh/2);
    el.setAttribute('rx', Math.abs(bw/2)); el.setAttribute('ry', Math.abs(bh/2));
  }else if(a.shape === 'cloud'){
    el = document.createElementNS(SVGNS,'path');
    el.setAttribute('d', cloudPathD(x, y, bw, bh, cloudRadius(bw,bh)*pvScale));
  }else{
    el = document.createElementNS(SVGNS,'rect');
    el.setAttribute('x', Math.min(x, x+bw)); el.setAttribute('y', Math.min(y, y+bh));
    el.setAttribute('width', Math.abs(bw)); el.setAttribute('height', Math.abs(bh));
  }
  if(a.shape==='redaction')a={...a,fill:'#111111',opacity:1,stroke:'none',lineWidth:0};
  el.setAttribute('fill', a.fill || 'none');
  el.setAttribute('fill-opacity', a.fill ? a.opacity : 0);
  el.setAttribute('stroke', a.stroke);
  el.setAttribute('stroke-opacity', 1);
  el.setAttribute('stroke-width', sw);
  if(dash) el.setAttribute('stroke-dasharray', dash);
  el.setAttribute('class','anno'); el.dataset.uid = a.id;
  if(a.shape==='highlight'){el.setAttribute('stroke','none');el.style.mixBlendMode='multiply';}
  return el;
}
const textSVGCache=new WeakMap();
function renderAnnots(){
  const ov = $('pvOverlay'),nodes=[];
  const c = $('pvCanvas'), w = c.width, h = c.height;
  const list = curAnnots(),rotation=pages.find(p=>p.uid===previewUid)?.rotation||0;
  if(typeof lineEditGuides==='function')nodes.push(...lineEditGuides(w,h));
  list.forEach(a => {
    let el;
    if(a.shape==='text'){
      const signature=JSON.stringify([w,h,rotation,a]),cached=textSVGCache.get(a);
      if(cached?.signature===signature)el=cached.el;
      else{el=annoToSVG(a,w,h,rotation);textSVGCache.set(a,{signature,el});}
    }else el=annoToSVG(a,w,h);
    // While a corrected line is edited, keep its cover so the original stays hidden.
    (a.lineEdit?el.lastChild:el).style.visibility=typeof textEditing!=='undefined'&&textEditing?.a===a?'hidden':'';
    nodes.push(el);
  });
  if(selAnno&&annoStyle.tool==='none'&&!(typeof textEditing!=='undefined'&&textEditing)){
    const a = list.find(x => x.id === selAnno);
    if(a&&!(a.lineEdit&&rotation)){
      const x = a.nx*w, y = a.ny*h, bw = a.nw*w, bh = a.nh*h;
      const box = document.createElementNS(SVGNS,'rect');
      box.setAttribute('x', Math.min(x,x+bw)); box.setAttribute('y', Math.min(y,y+bh));
      box.setAttribute('width', Math.abs(bw)); box.setAttribute('height', Math.abs(bh));
      box.setAttribute('class','selbox'); if(a.shape!=='arrow')nodes.push(box);
      const hs = (isMobile()?6:4) * (c.width / (c.clientWidth || c.width));
      if(a.shape==='arrow')[[x,y,'start'],[x+bw,y+bh,'end']].forEach(([hx,hy,pos])=>{
        for(const hit of [true,false]){const hd=document.createElementNS(SVGNS,'circle');hd.setAttribute('cx',hx);hd.setAttribute('cy',hy);hd.setAttribute('r',hit?22*w/(c.clientWidth||w):hs);hd.dataset.h=pos;
          if(hit){hd.setAttribute('fill','transparent');hd.style.pointerEvents='all';}else hd.setAttribute('class','handle arrow-handle');nodes.push(hd);}
      });
      else if(a.shape!=='text')[[x,y,'nw'],[x+bw,y,'ne'],[x+bw,y+bh,'se'],[x,y+bh,'sw']].forEach(([hx,hy,pos]) => {
        const hd = document.createElementNS(SVGNS,'rect');
        hd.setAttribute('x', hx-hs); hd.setAttribute('y', hy-hs);
        hd.setAttribute('width', hs*2); hd.setAttribute('height', hs*2);
        hd.setAttribute('class','handle'); hd.dataset.h = pos; nodes.push(hd);
      });
    }
  }
  // Keep unchanged text attached between clicks so native double-click targets survive.
  const keep=new Set(nodes);for(const el of [...ov.children])if(!keep.has(el))el.remove();
  nodes.forEach((el,i)=>{if(ov.children[i]!==el)ov.insertBefore(el,ov.children[i]||null);});
  $('annoDel').disabled = !selAnno;
  $('annoClear').disabled = list.length === 0;
  syncAnnotationControls();
  syncPageThumbnail(pages.find(p=>p.uid===previewUid));
}

/* ── 오버레이 포인터: 그리기 / 선택 / 이동 / 리사이즈 ── */
let drag = null, pinch = null;
function stagePx(e){
  const c = $('pvCanvas'), r = c.getBoundingClientRect();
  return { x:(e.clientX - r.left) * (c.width / r.width), y:(e.clientY - r.top) * (c.height / r.height) };
}
$('pvOverlay').addEventListener('pointerdown', e => {
  if($('pvStage').hidden || pinch) return;
  if(typeof textEditPending!=='undefined'&&textEditPending)return;
  if(typeof finishTextEdit==='function'&&!finishTextEdit(true))return;
  const c = $('pvCanvas'), w = c.width, h = c.height;
  const pt = stagePx(e);
  const handle = e.target.dataset && e.target.dataset.h;
  const hit=e.target.closest('.anno');
  if(annoStyle.tool==='textfix'){e.preventDefault();if(typeof pickLineEdit==='function')void pickLineEdit({x:pt.x/w,y:pt.y/h});return;}
  if(annoStyle.tool==='text'){
    if(hit&&curAnnots().some(a=>a.id===hit.dataset.uid&&a.shape==='text'))setTool('none');
    else{e.preventDefault();openTextEditor({x:pt.x/w,y:pt.y/h});return;}
  }

  const history=typeof captureEditHistory==='function'?captureEditHistory():null;
  if(annoStyle.tool === 'none'){
    if(handle && selAnno){
      const a=curAnnots().find(x=>x.id===selAnno);if(!a||a.shape==='text')return;
      drag = { mode:'resize', a, pos: handle };
    }else if(hit){
      selAnno = hit.dataset.uid;
      const a = curAnnots().find(x => x.id === selAnno);
      if(a.shape !== 'image'&&a.shape!=='text'){ Object.assign(annoStyle,{stroke:a.stroke==='none'?annoStyle.stroke:a.stroke,fill:a.fill,lineWidth:a.lineWidth||2,dash:a.dash,opacity:a.opacity}); }
      // A corrected PDF line stays on the original line; double-click edits it.
      drag = a.lineEdit ? null : { mode:'move', a, ox: pt.x - a.nx*w, oy: pt.y - a.ny*h, startX:pt.x,startY:pt.y,moving:false };
      renderAnnots();
    }else{ selAnno = null; renderAnnots(); }
  }else if(annoStyle.tool === 'image'){
    if(!pendingStamp){ openStampPicker(); return; }
    const a = { id:'a'+(++annoUidSeq), shape:'image', stamp:pendingStamp,
      nx: pt.x/w, ny: pt.y/h, nw:0, nh:0, opacity:1 };
    curAnnots().push(a); selAnno = a.id;
    drag = { mode:'create', a, sx: pt.x, sy: pt.y };
  }else{
    const a = { id:'a'+(++annoUidSeq), shape: annoStyle.tool, nx: pt.x/w, ny: pt.y/h, nw:0, nh:0,
      stroke: annoStyle.stroke, fill: annoStyle.fill, lineWidth: annoStyle.lineWidth,
      dash: annoStyle.dash, opacity: annoStyle.opacity };
    if(a.shape==='highlight'){a.stroke='none';a.lineWidth=0;a.fill||='#ffe082';}
    if(a.shape==='arrow'){a.fill=null;a.opacity=1;a.pageWidth=pvPointWidth;a.pageHeight=pvPointHeight;}
    curAnnots().push(a); selAnno = a.id;
    drag = { mode:'create', a, sx: pt.x, sy: pt.y };
  }
  if(drag){drag.history=history;if(drag.mode!=='create')drag.snapshot=structuredClone(drag.a);if(drag.a.shape!=='text')try{ $('pvOverlay').setPointerCapture(e.pointerId); }catch(_){} e.preventDefault();}
});
$('pvOverlay').addEventListener('pointermove', e => {
  if(!drag || pinch) return;
  const c = $('pvCanvas'), w = c.width, h = c.height, pt = stagePx(e);
  const a = drag.a; if(!a) return;
  if(drag.mode === 'create'){
    a.nx = Math.min(drag.sx, pt.x)/w; a.ny = Math.min(drag.sy, pt.y)/h;
    a.nw = Math.abs(pt.x - drag.sx)/w; a.nh = Math.abs(pt.y - drag.sy)/h;
    if(a.shape==='arrow'){a.nx=drag.sx/w;a.ny=drag.sy/h;a.nw=clamp(pt.x/w,0,1)-a.nx;a.nh=clamp(pt.y/h,0,1)-a.ny;}
    if(a.shape === 'image') fixAspect(a, w, h);
  }else if(drag.mode === 'move'){
    if(a.shape==='text'&&!drag.moving){
      if(Math.hypot(pt.x-drag.startX,pt.y-drag.startY)<3*w/(c.clientWidth||w))return;
      drag.moving=true;try{$('pvOverlay').setPointerCapture(e.pointerId);}catch(_){}
    }
    a.nx = (pt.x - drag.ox)/w; a.ny = (pt.y - drag.oy)/h;
    if(a.shape==='arrow'){a.nx=clamp(a.nx,Math.max(0,-a.nw),Math.min(1,1-a.nw));a.ny=clamp(a.ny,Math.max(0,-a.nh),Math.min(1,1-a.nh));}
  }else if(drag.mode === 'resize'){
    if(a.shape==='text')return;
    if(a.shape==='arrow'){PDFArrow.endpoint(a,drag.pos,clamp(pt.x/w,0,1),clamp(pt.y/h,0,1));renderAnnots();return;}
    let x1 = a.nx*w, y1 = a.ny*h, x2 = x1 + a.nw*w, y2 = y1 + a.nh*h;
    if(drag.pos.includes('w')) x1 = pt.x;
    if(drag.pos.includes('e')) x2 = pt.x;
    if(drag.pos.includes('n')) y1 = pt.y;
    if(drag.pos.includes('s')) y2 = pt.y;
    a.nx = Math.min(x1,x2)/w; a.ny = Math.min(y1,y2)/h;
    a.nw = Math.abs(x2-x1)/w; a.nh = Math.abs(y2-y1)/h;
    if(a.shape === 'image'){ fixAspect(a, w, h); if(drag.pos.includes('n')) a.ny = Math.max(y1,y2)/h - a.nh; }
  }
  renderAnnots();
});
function endDrag(){
  const history=drag?.history,label=drag?.mode==='create'?'마크업 추가':drag?.mode==='move'?'마크업 이동':'마크업 크기';
  if(drag && drag.mode === 'create'){
    const a = drag.a;
    const c = $('pvCanvas'), w = c.width, h = c.height;
    if(a.shape === 'image' && (a.nw < 0.02 || a.nh < 0.02)){
      a.nw = 0.34; fixAspect(a, w, h);                    // 탭 한 번 = 기본 크기로 배치
      a.nx = clamp(a.nx, 0, 1 - a.nw); a.ny = clamp(a.ny, 0, Math.max(0, 1 - a.nh));
    }else if(a.shape !== 'image' && (a.shape==='arrow'?Math.hypot(a.nw*w,a.nh*h)<8*w/(c.clientWidth||w):(a.nw < 0.008 || a.nh < 0.008))){
      const arr = curAnnots(); const i = arr.indexOf(a); if(i >= 0) arr.splice(i,1);
      selAnno = null;
    }
    if(a.shape === 'image'){ pendingStamp = null; renderInfo(); }
    if(a.shape!=='highlight')setTool('none');
    else selAnno=null;
  }
  drag = null; renderAnnots(); syncCounts();
  if(typeof commitEditHistory==='function')commitEditHistory(history,label);
}
$('pvOverlay').addEventListener('pointerup', endDrag);
function cancelAnnotationDrag(){
  if(!drag)return;
  if(drag.mode==='create'){const list=curAnnots(),i=list.indexOf(drag.a);if(i>=0)list.splice(i,1);selAnno=null;}
  else if(drag.snapshot)Object.assign(drag.a,drag.snapshot);
  drag=null;renderAnnots();syncCounts();
}
$('pvOverlay').addEventListener('pointercancel',cancelAnnotationDrag);
window.addEventListener('pointerup',()=>{if(drag?.a.shape==='text')cancelAnnotationDrag();});
window.addEventListener('blur',cancelAnnotationDrag);
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&drag){e.preventDefault();e.stopImmediatePropagation();cancelAnnotationDrag();}},true);

/* ── 사진 붙이기 ── */
function openStampPicker(){ $('stampInput').click(); }
$('stampInput').onchange = async e => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if(!file) return;
  busy(true, '사진을 준비하는 중…');
  try{
    let bytes, mime, shown, orientation;
    const t = (file.type || '').toLowerCase();
    if(/jpe?g/.test(t)){ shown = new Uint8Array(await file.arrayBuffer()); ({ bytes, orientation } = readJpeg(shown)); mime = 'image/jpeg'; }
    else if(/png/.test(t)){ bytes = new Uint8Array(await file.arrayBuffer()); mime = 'image/png'; }
    else { bytes = await toPngBytes(file); mime = 'image/png'; }

    // 화면에는 원본을 보여 준다. 브라우저가 EXIF 방향대로 돌린다.
    const url = URL.createObjectURL(new Blob([shown || bytes], { type: mime }));
    const dim = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res({ w: i.naturalWidth, h: i.naturalHeight });
      i.onerror = () => rej(new Error('이미지 디코딩 실패'));
      i.src = url;
    });
    const key = 's' + (++stampSeq);
    stamps.set(key, { bytes, mime, orientation, url, name: file.name, ratio: dim.w / Math.max(1, dim.h) });
    pendingStamp = key;
    setTool('image');
    toast('페이지 위를 드래그하면 사진이 놓입니다');
  }catch(err){
    console.error(err); toast('사진을 읽을 수 없습니다', true); setTool('none');
  }finally{ busy(false); }
};

/* ════════════════════════════════════════════════════════════
   편집
   ════════════════════════════════════════════════════════════ */
async function insertBlankPage(options={}){
  if(document.body.classList.contains('is-busy')) return;
  if(typeof textUpdate!=='undefined')await textUpdate;
  if(document.body.classList.contains('is-busy')||(typeof finishTextEdit==='function'&&!finishTextEdit(true)))return;
  const selection=selected(),explicit=Object.hasOwn(options,'beforeUid');
  const at=explicit?(options.beforeUid?pages.findIndex(p=>p.uid===options.beforeUid):pages.length):(selection.length?pages.indexOf(selection.at(-1))+1:0);
  if(at<0)return;
  const anchor=pages[Math.max(0,at-1)];
  const positions=typeof captureBoardPositions==='function'?captureBoardPositions():null;
  const history=typeof captureEditHistory==='function'?captureEditHistory():null;
  busy(true,'빈 페이지를 추가하는 중…');
  let pdf;
  try{
    let width=595.28,height=841.89;
    if(anchor){
      const source=await docs.get(anchor.docId).pdfjsDoc.getPage(anchor.srcIndex+1);
      const [x1,y1,x2,y2]=source.view,unit=source.userUnit||1;
      width=(x2-x1)*unit;height=(y2-y1)*unit;
      if((source.rotate+anchor.rotation)%180!==0)[width,height]=[height,width];
    }
    const blank=await PDFDocument.create();blank.addPage([width,height]);
    const libBytes=await blank.save({useObjectStreams:true});
    pdf=await pdfjsLib.getDocument({data:libBytes.slice(),...DOC_OPTS}).promise;
    const canvas=await renderThumb(pdf,1),docId='d'+(++docSeq);
    const page={uid:'p'+(++uidSeq),docId,srcIndex:0,rotation:0,canvas};
    docs.set(docId,{name:'빈 페이지',libBytes,pdfjsDoc:pdf,kind:'blank',color:SWATCH[(docSeq-1)%SWATCH.length],count:1});
    pdf=null;
    pages.splice(at,0,page);render();
    page.el.classList.add('selected');lastClicked=at;syncCounts();
    if(positions)animateBoardFrom(positions,page.uid);
    if(typeof commitEditHistory==='function')commitEditHistory(history,'빈 페이지 추가');
    try{await showPreview(page);}catch(e){console.error(e);toast('빈 페이지는 추가됐습니다. 미리보기를 다시 열어 주세요.',true);return;}
    page.el.scrollIntoView({block:'nearest',inline:'nearest'});
    toast(`${at+1}번에 빈 페이지를 추가했습니다`);
  }catch(e){
    if(pdf)await pdf.destroy().catch(()=>{});
    toast('빈 페이지를 추가하지 못했습니다. 다시 시도해 주세요.',true);
  }finally{busy(false);}
}
function remove(list){
  if(document.body.classList.contains('is-busy'))return;
  if(!list.length) return;
  if(typeof deferHistoryEdit==='function'&&deferHistoryEdit(()=>remove(list)))return;
  if(typeof finishTextEdit==='function'&&!finishTextEdit(true))return;
  const history=typeof captureEditHistory==='function'?captureEditHistory():null;
  const set = new Set(list.map(p => p.uid));
  const focus=document.activeElement?.closest('.page'),focusAt=focus?pages.findIndex(p=>p.uid===focus.dataset.uid):-1;
  const hit = set.has(previewUid);
  pages = pages.filter(p => !set.has(p.uid));
  lastClicked = null;
  if(hit) clearPreview();
  render();
  if(focusAt>=0){if(pages.length)pages[Math.min(focusAt,pages.length-1)].el.focus({preventScroll:true});else $('btnBlank').focus();}
  toast(`${list.length}개 페이지를 삭제했습니다`);
  if(typeof commitEditHistory==='function')commitEditHistory(history,'페이지 삭제');
}
function rotate(list, deg){
  if(document.body.classList.contains('is-busy'))return;
  if(!list.length || !Number.isInteger(deg/90)) return;
  if(typeof deferHistoryEdit==='function'&&deferHistoryEdit(()=>rotate(list,deg)))return;
  if(typeof finishTextEdit==='function'&&!finishTextEdit(true))return;
  const history=typeof captureEditHistory==='function'?captureEditHistory():null;
  const turn = (deg % 360 + 360) % 360;
  list.forEach(p => {
    for(const a of p.annots||[]) turnMarkup(a, turn);
    p.rotation = (p.rotation + turn) % 360;
  });
  const keep = new Set(list.map(p => p.uid));
  render();
  pages.forEach(p => { if(keep.has(p.uid)) p.el.classList.add('selected'); });
  const shown = pages.find(p => p.uid === previewUid);
  if(shown && keep.has(shown.uid)) showPreview(shown);
  syncCounts();
  if(typeof commitEditHistory==='function')commitEditHistory(history,'페이지 회전');
}
// Markup is stored in normalized display coordinates, so it has to turn with the
// page. A mask left behind would keep the original text in the saved file.
const turnBox = (turn,x,y,w,h) => turn === 90 ? [1-y-h,x,h,w] : turn === 180 ? [1-x-w,1-y-h,w,h] : [y,1-x-w,h,w];
function turnMarkup(a, turn){
  if(!turn || a.lineEdit) return;            // corrected lines use the source orientation
  const box = (x,y,w,h) => turnBox(turn,x,y,w,h);
  if(a.shape === 'text') return turnText(a, turn);
  if(a.shape === 'arrow'){
    const [x,y] = box(a.nx,a.ny,0,0), [ex,ey] = box(a.nx+a.nw,a.ny+a.nh,0,0);
    Object.assign(a, { nx:x, ny:y, nw:ex-x, nh:ey-y });
    if(turn !== 180 && a.pageHeight) [a.pageWidth,a.pageHeight] = [a.pageHeight,a.pageWidth];
    return;
  }
  [a.nx,a.ny,a.nw,a.nh] = box(a.nx,a.ny,a.nw,a.nh);
  if(a.quads) a.quads = a.quads.map(q => { const [x,y,w,h] = box(q.x,q.y,q.w,q.h); return { x, y, w, h }; });
  if(a.shape === 'redaction'){ a.nx = Math.max(0,a.nx); a.ny = Math.max(0,a.ny); }   // rounding at the page edge
  if(a.shape === 'image') a.turn = ((a.turn||0) + turn) % 360;
}
// Typed text stays upright, editable and in proportion; its centre follows the content.
// Near an edge it has to give way to stay on the paper, so every angle is worked out from
// where the user put the text, never from the previous angle. `turned` keeps what that
// takes, and turning back restores the text exactly:
//   angle: degrees since the text was first turned; home: the angle the user placed it at
//   size, maxWidth: full size in points and wrap width, before a page was too narrow
//   boxes: its place at home and at the angles where it was edited
//   shown: its place after the last turn; anything else now is a change by the user
function turnText(a, turn){
  if(!(a.pageWidth > 0 && a.pageHeight > 0)) return;
  const paper = [a.pageWidth,a.pageHeight], now = [a.nx,a.ny,a.nw,a.nh];
  const { angle, maxWidth, shown } = a.turned || { angle:0, maxWidth:a.maxWidth, shown:now };
  let { home, size, boxes } = a.turned || { home:0, boxes:{} };
  const paperAt = at => (at-angle)%180 ? [paper[1],paper[0]] : paper;
  const boxAt = (at,place) => {              // at full size if the page allows it
    const [W,H] = paperAt(at), fit = Math.min(1, W/size[0], H/size[1]), w = size[0]*fit/W, h = size[1]*fit/H, [x,y] = place(w,h);
    return [clamp(x,0,1-w), clamp(y,0,1-h), w, h];
  };
  const follow = at => {
    const [x,y,w,h] = boxes[home], [cx,cy] = turnBox((at-home+360)%360, x+w/2, y+h/2, 0, 0);
    return boxAt(at, (w,h) => [cx-w/2, cy-h/2]);
  };
  const resized = now[2] !== shown[2] || now[3] !== shown[3];
  if(!size || resized) size = [a.nw*paper[0], a.nh*paper[1]];
  if(now[0] !== shown[0] || now[1] !== shown[1]){ home = angle; boxes = {}; }
  // An edit keeps the top left corner at every angle, as relayoutText() does on this one.
  else boxes = Object.fromEntries(Object.entries(boxes).map(([at,box]) => [at, resized ? boxAt(at, () => box) : box]));
  delete boxes[angle];
  if(angle === home || follow(angle).some((v,i) => v !== now[i])) boxes[angle] = now;

  const next = (angle+turn)%360, to = boxes[next] || follow(next);
  [a.pageWidth,a.pageHeight] = turn === 180 ? paper : [paper[1],paper[0]];
  [a.nx,a.ny,a.nw,a.nh] = to;
  if(maxWidth) a.maxWidth = next%180 ? Math.min(maxWidth, a.pageWidth-16) : maxWidth;   // wrap inside the turned page when edited again
  a.turned = { angle:next, home, size, maxWidth, boxes, shown:to };
  const whole = a.maxWidth === maxWidth && a.nw*a.pageWidth === size[0] && a.nh*a.pageHeight === size[1];
  if(next === home && whole && Object.keys(boxes).length === 1) delete a.turned;   // nothing left to remember
}

/* ── 순서 변경 공통 커밋 ── */
function commitMove(uids, anchorUid, positions=captureBoardPositions()){
  if(document.body.classList.contains('is-busy'))return;
  if(typeof deferHistoryEdit==='function'&&deferHistoryEdit(()=>commitMove(uids,anchorUid)))return;
  if(typeof finishTextEdit==='function'&&!finishTextEdit(true))return;
  const set = new Set(uids);
  const block = pages.filter(p => set.has(p.uid));
  if(!block.length) return;
  const history=typeof captureEditHistory==='function'?captureEditHistory():null;
  const rest = pages.filter(p => !set.has(p.uid));
  let at = anchorUid ? rest.findIndex(p => p.uid === anchorUid) : rest.length;
  if(at < 0) at = rest.length;
  rest.splice(at, 0, ...block);
  pages = rest;
  lastClicked = null;
  render();
  block.forEach(p => { const el = pages.find(x => x.uid === p.uid)?.el; if(el) el.classList.add('selected'); });
  animateBoardFrom(positions);
  syncCounts();
  if(typeof commitEditHistory==='function')commitEditHistory(history,'페이지 순서');
}

/* ── 데스크톱: HTML5 드래그 ── */
let dragUids = [];
const marker = document.createElement('div');
marker.className = 'drop-marker';

board.addEventListener('dragstart', e => {
  const card = e.target.closest('.page'); if(!card) return;
  const uid = card.dataset.uid;
  const sel = selected();
  dragUids = (sel.length > 1 && sel.some(p => p.uid === uid))
    ? pages.filter(p => sel.includes(p)).map(p => p.uid) : [uid];
  dragUids.forEach(u => { const p = pages.find(x => x.uid === u); if(p && p.el) p.el.classList.add('dragging'); });
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', uid);
});
board.addEventListener('dragend', () => {
  dragUids = []; removeBoardMarker();
  board.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
});
board.addEventListener('dragover', e => {
  if(!dragUids.length) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'move';
  const after = cardAfter(e.clientX, e.clientY);
  placeBoardMarker(after);
});
document.addEventListener('dragover',e=>{
  if(dragUids.length&&!board.contains(e.target))removeBoardMarker();
});
board.addEventListener('drop', e => {
  if(!dragUids.length) return;
  e.preventDefault();
  const set = new Set(dragUids);
  let anchorUid = null, sib = marker.nextElementSibling;
  while(sib){ if(!set.has(sib.dataset.uid)){ anchorUid = sib.dataset.uid; break; } sib = sib.nextElementSibling; }
  const positions=captureBoardPositions();marker.remove();
  const uids = dragUids; dragUids = [];
  commitMove(uids, anchorUid, positions);
});
function cardAfter(x, y){
  const cards = [...board.querySelectorAll('.page:not(.dragging):not(.ghosting)')];
  return cards.find(c => {
    const r = boardCardRect(c);
    return y < r.bottom && x < r.left + r.width / 2;
  }) || cards.find(c => y < boardCardRect(c).top);
}

/* ── 모바일: 길게 눌러 드래그 ── */
let tdrag = null;
const HOLD_MS = 330, MOVE_TOL = 12;

board.addEventListener('pointerdown', e => {
  if(e.pointerType === 'mouse' || e.isPrimary === false) return;
  const card = e.target.closest('.page'); if(!card) return;
  if(e.target.closest('button')) return;
  cancelHold();
  tdrag = { card, id:e.pointerId, x0:e.clientX, y0:e.clientY, x:e.clientX, y:e.clientY, active:false, timer:0 };
  tdrag.timer = setTimeout(() => startTouchDrag(), HOLD_MS);
}, { passive:true });

function cancelHold(){ if(tdrag){ clearTimeout(tdrag.timer); if(!tdrag.active) tdrag = null; } }

function startTouchDrag(){
  if(!tdrag||tdrag.active) return;
  const uid = tdrag.card.dataset.uid;
  const sel = selected();
  tdrag.uids = (sel.length > 1 && sel.some(p => p.uid === uid))
    ? pages.filter(p => sel.includes(p)).map(p => p.uid) : [uid];
  tdrag.active = true;
  buzz(18);
  document.body.classList.add('touch-dragging');
  tdrag.uids.forEach(u => { const p = pages.find(x => x.uid === u); if(p && p.el) p.el.classList.add('ghosting'); });

  const r = tdrag.card.getBoundingClientRect();
  const g = document.createElement('div');
  g.id = 'ghost';
  g.style.width = r.width + 'px';
  const src = tdrag.card.querySelector('canvas');
  if(src){
    const cv = document.createElement('canvas');
    cv.width = src.width; cv.height = src.height;
    cv.getContext('2d').drawImage(src, 0, 0);
    cv.style.width = '100%';
    g.appendChild(cv);
  }
  if(tdrag.uids.length > 1){
    const b = document.createElement('span');
    b.className = 'gcount'; b.textContent = tdrag.uids.length; g.appendChild(b);
  }
  document.body.appendChild(g);
  tdrag.ghost = g; tdrag.gw = r.width; tdrag.gh = g.offsetHeight;
  moveGhost(tdrag.x, tdrag.y);
}
function moveGhost(x, y){
  if(!tdrag || !tdrag.ghost) return;
  tdrag.ghost.style.transform =
    `translate(${x - tdrag.gw/2}px, ${y - tdrag.gh/2}px) rotate(-1.5deg)`;
}
document.addEventListener('pointermove', e => {
  if(!tdrag || e.pointerId !== tdrag.id) return;
  tdrag.x = e.clientX; tdrag.y = e.clientY;
  if(!tdrag.active){
    if(Math.hypot(e.clientX - tdrag.x0, e.clientY - tdrag.y0) > MOVE_TOL){ clearTimeout(tdrag.timer); tdrag = null; }
    return;
  }
  moveGhost(e.clientX, e.clientY);
  placeMarker(e.clientX, e.clientY);
  if(marker.parentNode===board)autoScroll(e.clientY);
}, { passive:true });

document.addEventListener('touchmove', e => {        // 드래그 중 스크롤 억제
  if(tdrag && tdrag.active && e.cancelable) e.preventDefault();
}, { passive:false });

function placeMarker(x, y){
  const wrap=$('boardWrap'),r=wrap.getBoundingClientRect();
  if(wrap.hidden||x<r.left||x>r.right||y<r.top||y>r.bottom){removeBoardMarker();cancelAnimationFrame(scrollRaf);return;}
  placeBoardMarker(cardAfter(x,y));
}
let scrollRaf = 0;
function autoScroll(y){
  const wrap = $('boardWrap'), r = wrap.getBoundingClientRect(), EDGE = 72;
  let dy = 0;
  if(y < r.top + EDGE) dy = -Math.ceil((r.top + EDGE - y) / 4);
  else if(y > r.bottom - EDGE) dy = Math.ceil((y - (r.bottom - EDGE)) / 4);
  cancelAnimationFrame(scrollRaf);
  if(dy) scrollRaf = requestAnimationFrame(() => {
    wrap.scrollTop += dy;
    if(tdrag && tdrag.active){placeMarker(tdrag.x,tdrag.y);if(marker.parentNode===board)autoScroll(tdrag.y);}
    else if(typeof blankPointer!=='undefined'&&blankPointer?.active&&marker.parentNode===board){
      updateBlankMarker(blankPointer.clientX,blankPointer.clientY);autoScroll(blankPointer.clientY);
    }
  });
}
function endTouchDrag(commit=true){
  if(!tdrag) return;
  clearTimeout(tdrag.timer);
  if(!tdrag.active){ tdrag = null; return; }
  cancelAnimationFrame(scrollRaf);
  document.body.classList.remove('touch-dragging');
  if(tdrag.ghost) tdrag.ghost.remove();
  board.querySelectorAll('.ghosting').forEach(el => el.classList.remove('ghosting'));

  const set = new Set(tdrag.uids);
  let anchorUid = null, sib = marker.nextElementSibling;
  while(sib){ if(!set.has(sib.dataset.uid)){ anchorUid = sib.dataset.uid; break; } sib = sib.nextElementSibling; }
  const inBoard = marker.parentNode === board;
  const positions=captureBoardPositions();
  if(commit&&inBoard)marker.remove();else removeBoardMarker();
  const uids = tdrag.uids; tdrag = null;
  if(commit&&inBoard){ buzz(10); commitMove(uids, anchorUid, positions); }
}
document.addEventListener('pointerup', e => { if(tdrag && e.pointerId === tdrag.id) endTouchDrag(); });
document.addEventListener('pointercancel', e => { if(tdrag && e.pointerId === tdrag.id) endTouchDrag(false); });
document.addEventListener('keydown',e=>{if(e.key==='Escape')endTouchDrag(false);});
window.addEventListener('blur',()=>endTouchDrag(false));

/* ── 파일 드롭 ── */
['dragenter','dragover'].forEach(ev => document.addEventListener(ev, e => {
  if(dragUids.length || !e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
  e.preventDefault(); $('dropzone').classList.add('over');
}));
['dragleave','drop'].forEach(ev => document.addEventListener(ev, e => {
  if(e.type === 'dragleave' && e.relatedTarget) return;
  $('dropzone').classList.remove('over');
}));
document.addEventListener('drop', e => {
  if(dragUids.length || !e.dataTransfer || !e.dataTransfer.files.length) return;
  e.preventDefault(); loadFiles(e.dataTransfer.files);
});

/* ── 전체화면 보기 ── */
let modalSequence=0,modalRenderTask=null,modalReturnFocus=null,modalController=null;
let modalPageUid=null,modalZoom=1,modalSource=null,modalZoomTimer=null,modalPaintSequence=0;
const modalFrame=$('modal').querySelector('.frame');
const modalStatus=document.createElement('p');
modalStatus.id='modalStatus';modalStatus.setAttribute('role','status');modalStatus.style.cssText='padding:12px;color:var(--ink);font-size:13px';modalStatus.hidden=true;
$('modal').querySelector('.frame').appendChild(modalStatus);
$('modal').setAttribute('role','dialog');$('modal').setAttribute('aria-modal','true');$('modal').setAttribute('aria-label','페이지 전체 미리보기');
function closeFullPreview(restoreFocus=true){
  modalController?.abort();modalController=null;
  modalSequence++;modalRenderTask?.cancel();modalRenderTask=null;
  modalPaintSequence++;clearTimeout(modalZoomTimer);modalZoomTimer=null;
  modalSource?.owned?.destroy().catch(()=>{});modalSource=null;modalPageUid=null;
  $('modal').classList.remove('open');$('modal').removeAttribute('aria-busy');modalStatus.hidden=true;
  $('modalCanvas').width=$('modalCanvas').height=0;
  if(restoreFocus&&modalReturnFocus?.isConnected)modalReturnFocus.focus({preventScroll:true});
}
function syncFullPreviewControls(){
  const at=pages.findIndex(p=>p.uid===modalPageUid);
  $('modalPrev').disabled=at<=0;$('modalNext').disabled=at<0||at>=pages.length-1;
  $('modalPageCount').textContent=`${at+1} / ${pages.length}페이지`;
  $('modalZoom').textContent=`${Math.round(modalZoom*100)}%${modalZoom===1?' · 맞춤':''}`;
  $('modalZoom').setAttribute('aria-label',`확대 ${Math.round(modalZoom*100)}%, 페이지 맞춤으로 돌아가기`);
}
function fullPreviewFit(base){
  return Math.max(.01,Math.min((modalFrame.clientWidth-24)/base.width,(modalFrame.clientHeight-24)/base.height,3));
}
function sizeFullPreviewCanvas(canvas){
  if(!modalSource)return;
  canvas.style.width=(modalSource.base.width*modalSource.fit*modalZoom)+'px';
  canvas.style.height=(modalSource.base.height*modalSource.fit*modalZoom)+'px';
}
async function paintFullPreview(){
  const source=modalSource;if(!source)return;
  const seq=++modalPaintSequence;modalRenderTask?.cancel();
  const dpr=Math.min(window.devicePixelRatio||1,2),base=source.base;
  // Keep only the current page; high zoom is capped at 16 MP / 8192 px per side.
  const scale=Math.min(source.fit*modalZoom*dpr,Math.sqrt(16000000/(base.width*base.height)),8192/Math.max(base.width,base.height));
  const vp=source.page.getViewport({scale,rotation:base.rotation});
  let canvas=document.createElement('canvas'),task=null;
  canvas.width=Math.ceil(vp.width);canvas.height=Math.ceil(vp.height);sizeFullPreviewCanvas(canvas);
  try{
    task=source.page.render({canvasContext:canvas.getContext('2d'),viewport:vp});modalRenderTask=task;
    await task.promise;if(seq!==modalPaintSequence||source!==modalSource)return;
    sizeFullPreviewCanvas(canvas);
    const old=$('modalCanvas');canvas.id='modalCanvas';canvas.setAttribute('aria-label','편집 내용이 포함된 페이지');old.replaceWith(canvas);old.width=old.height=0;canvas=null;
    modalStatus.hidden=true;
  }catch(e){
    if(seq===modalPaintSequence&&source===modalSource&&e.name!=='RenderingCancelledException')throw e;
  }finally{
    if(modalRenderTask===task)modalRenderTask=null;
    if(canvas)canvas.width=canvas.height=0;
  }
}
function zoomFullPreview(value,point){
  if(!modalSource)return;
  const next=Math.max(.25,Math.min(5,value));if(Math.abs(next-modalZoom)<.0001)return;
  const canvas=$('modalCanvas'),r=canvas.getBoundingClientRect(),frame=modalFrame.getBoundingClientRect();
  const x=point?.x??frame.left+frame.width/2,y=point?.y??frame.top+frame.height/2;
  const nx=r.width?(x-r.left)/r.width:.5,ny=r.height?(y-r.top)/r.height:.5;
  modalZoom=next;sizeFullPreviewCanvas(canvas);syncFullPreviewControls();
  const after=canvas.getBoundingClientRect();
  if(r.width&&r.height){modalFrame.scrollLeft+=after.left+nx*after.width-x;modalFrame.scrollTop+=after.top+ny*after.height-y;}
  clearTimeout(modalZoomTimer);
  modalZoomTimer=setTimeout(()=>{modalZoomTimer=null;paintFullPreview().catch(()=>{modalStatus.textContent='선명한 미리보기를 불러오지 못했습니다. 배율을 다시 조절해 주세요.';modalStatus.hidden=false;});},120);
}
function navigateFullPreview(delta){
  const at=pages.findIndex(p=>p.uid===modalPageUid),next=pages[at+delta];
  if(at>=0&&next)return preview(next,{keepZoom:true});
}
async function preview(p,{keepZoom=false}={}){
  const continuing=keepZoom&&$('modal').classList.contains('open'),focus=modalReturnFocus;
  closeFullPreview(false);const seq=modalSequence;
  if(typeof textUpdate!=='undefined')await textUpdate;
  if(seq!==modalSequence||!pages.includes(p)||(typeof finishTextEdit==='function'&&!finishTextEdit(true)))return;
  if(document.body.dataset.mode === 'pro'){ previewUid=p.uid;setLivePreviewOpen(true);return; }
  if(!continuing)modalZoom=1;
  modalPageUid=p.uid;syncFullPreviewControls();
  modalReturnFocus=continuing?focus:(document.activeElement.getClientRects().length?document.activeElement:p.el);
  $('modal').classList.add('open');$('modal').setAttribute('aria-busy','true');$('modalClose').focus({preventScroll:true});
  $('modalCanvas').style.display='none';modalStatus.textContent='편집 내용을 불러오는 중…';modalStatus.hidden=false;
  const current=()=>seq===modalSequence&&pages.includes(p);
  const controller=new AbortController();modalController=controller;
  modalFrame.scrollLeft=modalFrame.scrollTop=0;
  let loaded=null,loading=null;
  try{
    let pdf=docs.get(p.docId).pdfjsDoc,pageNumber=p.srcIndex+1,rotation=p.rotation;
    if(p.annots?.length){
      // Use the export path so text, highlights, shapes and images agree with
      // the saved PDF, including font metrics, CropBox and page rotation.
      const edited=await buildEditedDocument([p],{signal:controller.signal});if(!current())return;
      const data=await edited.save({useObjectStreams:true,updateFieldAppearances:false});if(!current())return;
      loading=pdfjsLib.getDocument({data,...DOC_OPTS});loaded=await loading.promise;if(!current())return;
      pdf=loaded;pageNumber=1;rotation=0;
    }
    const page=await pdf.getPage(pageNumber);if(!current())return;
    const base=page.getViewport({scale:1,rotation:(page.rotate+rotation)%360});
    modalSource={page,base,fit:fullPreviewFit(base),owned:loaded};loaded=null;loading=null;
    await paintFullPreview();
  }catch(e){
    if(current()&&e.name!=='RenderingCancelledException'){modalStatus.textContent='미리보기를 열지 못했습니다. 닫고 다시 시도해 주세요.';modalStatus.hidden=false;}
  }finally{
    if(loaded)await loaded.destroy().catch(()=>{});else if(loading)await loading.destroy().catch(()=>{});
    if(current())$('modal').setAttribute('aria-busy','false');
  }
}
$('modalClose').onclick = () => closeFullPreview();
$('modalPrev').onclick=()=>navigateFullPreview(-1);$('modalNext').onclick=()=>navigateFullPreview(1);
$('modalZoom').onclick=()=>zoomFullPreview(1);
$('modal').onclick = e => { if(e.target.id === 'modal'||e.target===modalFrame||e.target.classList.contains('page-stage')) closeFullPreview(); };
$('modal').addEventListener('wheel',e=>{
  if(!e.ctrlKey||!$('modal').classList.contains('open'))return;
  e.preventDefault();
  const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?modalFrame.clientHeight:1);
  zoomFullPreview(modalZoom*Math.exp(-Math.max(-300,Math.min(300,delta))*.002),{x:e.clientX,y:e.clientY});
},{passive:false});
$('modal').addEventListener('keydown',e=>{
  if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();e.stopPropagation();navigateFullPreview(e.key==='ArrowLeft'?-1:1);}
  if(e.key==='Tab'){
    const buttons=[...$('modal').querySelectorAll('button:not(:disabled)')],at=buttons.indexOf(document.activeElement);
    e.preventDefault();buttons[(at+(e.shiftKey?-1:1)+buttons.length)%buttons.length].focus();
  }
});
window.addEventListener('resize',()=>{
  if(!modalSource)return;modalSource.fit=fullPreviewFit(modalSource.base);sizeFullPreviewCanvas($('modalCanvas'));
  clearTimeout(modalZoomTimer);modalZoomTimer=setTimeout(()=>paintFullPreview().catch(()=>{}),120);
});

/* ════════════════════════════════════════════════════════════
   저장 — 화면의 강조·사진을 PDF에 벡터/이미지로 실제로 굽는다
   ════════════════════════════════════════════════════════════ */
async function embedStamp(outDoc, st, cache){
  if(cache.has(st)) return cache.get(st);
  const emb = st.mime === 'image/jpeg' ? await outDoc.embedJpg(st.bytes) : await outDoc.embedPng(st.bytes);
  cache.set(st, emb);
  return emb;
}

async function bakeAnnots(outDoc, pg, p, imgCache, signal){
  const pjPage = await docs.get(p.docId).pdfjsDoc.getPage(p.srcIndex + 1);
  const R = (pjPage.getViewport({ scale:1 }).rotation + p.rotation) % 360;
  const vp = pjPage.getViewport({ scale:1, rotation:R });   // 표시공간(회전 반영) 치수

  for(const a of [...p.annots.filter(a=>a.shape!=='redaction'),...p.annots.filter(a=>a.shape==='redaction')]){
    if(a.shape==='arrow'){PDFArrow.bake(pg,a,vp);continue;}
    const dx = a.nx*vp.width, dy = a.ny*vp.height, dw = a.nw*vp.width, dh = a.nh*vp.height;
    const cs = [[dx,dy],[dx+dw,dy],[dx+dw,dy+dh],[dx,dy+dh]].map(([x,y]) => vp.convertToPdfPoint(x,y));
    const xs = cs.map(c => c[0]), ys = cs.map(c => c[1]);
    const X = Math.min(...xs), Y = Math.min(...ys), W = Math.max(...xs)-X, H = Math.max(...ys)-Y;
    if(a.shape==='redaction')continue;
    if(W < 1 || H < 1) continue;
    if(a.shape==='text'){
      // Corrected lines use the source orientation, so page rotation turns them with the content.
      if(a.lineEdit){const base=pjPage.getViewport({scale:1});await PDFMarkupText.bake(outDoc,pg,a,base,base.rotation,imgCache);}
      else await PDFMarkupText.bake(outDoc,pg,a,vp,R,imgCache);
      continue;
    }
    if(a.shape==='highlight'){
      bakeHighlight(pg,a,vp);continue;
    }

    if(a.shape === 'image'){
      const st = stamps.get(a.stamp); if(!st) continue;
      const emb = await embedStamp(outDoc, st, imgCache);
      // 페이지 /Rotate가 나중에 적용되므로, 그 반대로 미리 돌려 화면과 같은 방향으로 보이게 한다
      const A = (R - (a.turn||0) + 360) % 360;
      let x = X, y = Y, w = W, h = H;
      if(A === 90){ w = H; h = W; x = X + W; y = Y; }
      else if(A === 180){ x = X + W; y = Y + H; }
      else if(A === 270){ w = H; h = W; x = X; y = Y + H; }
      drawPhoto(pg, emb, st.orientation, { x, y, width:w, height:h, rotate: degrees(A),
        opacity: a.opacity < 1 ? a.opacity : undefined });
      continue;
    }

    const s = hexToRgb(a.stroke), f = a.fill ? hexToRgb(a.fill) : null;
    const sColor = rgb(s.r,s.g,s.b), fColor = f ? rgb(f.r,f.g,f.b) : undefined;
    const dash = a.dash === 'dashed' ? [a.lineWidth*3, a.lineWidth*2] : undefined;
    const common = { borderColor:sColor, borderWidth:a.lineWidth, borderOpacity:1,
      color:fColor, opacity: f ? a.opacity : undefined, borderDashArray:dash };

    if(a.shape === 'ellipse'){
      pg.drawEllipse({ x:X+W/2, y:Y+H/2, xScale:W/2, yScale:H/2, ...common });
    }else if(a.shape === 'cloud'){
      const r = cloudRadius(W, H);
      const { start, segs } = cloudSamples(X, Y, W, H, r);
      const gs = outDoc.context.obj({ Type:'ExtGState', ca:(f ? a.opacity : 0), CA:1 });
      const gsName = pg.node.newExtGState('GSa'+(annoUidSeq++), outDoc.context.register(gs));
      const ops = [ pushGraphicsState(), setGraphicsState(gsName),
        setLineWidth(a.lineWidth), setStrokingColor(sColor) ];
      if(f) ops.push(setFillingColor(fColor));
      if(dash) ops.push(setDashPattern(dash, 0));
      ops.push(moveTo(start[0], start[1]));
      for(const g of segs) ops.push(appendBezierCurve(g.C1[0],g.C1[1], g.C2[0],g.C2[1], g.Q[0],g.Q[1]));
      ops.push(closePath(), f ? fillAndStroke() : opStroke(), popGraphicsState());
      pg.pushOperators(...ops);
    }else{
      pg.drawRectangle({ x:X, y:Y, width:W, height:H, ...common });
    }
  }
}

async function buildEditedDocument(list = pages, {signal,onProgress} = {}){
  signal?.throwIfAborted();
  if(typeof textUpdate!=='undefined')await textUpdate;
  signal?.throwIfAborted();
  if(typeof finishTextEdit==='function'&&!finishTextEdit(true))throw new Error('텍스트 입력을 먼저 완료해 주세요.');
  if(PDFPrivacy.isMasked(list)){const cached=await PDFPrivacy.cached(list,docs,signal);if(cached)return cached;}
  else PDFPrivacy.clearCache();
  const first = list.length && docs.get(list[0].docId);
  const complete = first && list.length === first.count && list.every(p=>p.docId===list[0].docId) && new Set(list.map(p=>p.srcIndex)).size===first.count;
  // Keep catalog-level forms/bookmarks when the complete source remains intact.
  let out = complete ? await PDFDocument.load(first.libBytes) : await PDFDocument.create();
  if(complete&&list.some((p,i)=>p.srcIndex!==i)){const originalPages=out.getPages().slice();while(out.getPageCount())out.removePage(0);for(const p of list)out.addPage(originalPages[p.srcIndex]);}
  const imgCache = new Map(), copied = new Map();
  if(!complete){
    const need = new Map();
    for(const p of list){ if(!need.has(p.docId)) need.set(p.docId,[]); need.get(p.docId).push(p.srcIndex); }
    for(const [docId,indices] of need){
      signal?.throwIfAborted();
      const source=docs.get(docId),src=await PDFDocument.load(source.libBytes);
      const unique=[...new Set(indices)];
      detachOtherPages(src,unique);
      if(need.size===1&&unique.length===indices.length&&!PDFPrivacy.isMasked(list)&&PDFPrivacy.hasLayers(src)){
        copied.set(docId,await PDFPrivacy.copyLayeredPages(out,src,indices,signal));
        await idle();continue;
      }
      // Merging layer configurations or redacting layered content requires a
      // separate policy. Keep those paths closed instead of exposing hidden data.
      await PDFPrivacy.assertSupportedSource(source,signal,src);
      const firstCopies=await out.copyPages(src,unique);
      const remaining=new Map(unique.map((index,i)=>[index,firstCopies[i]])),sourceCopies=[];
      for(const index of indices){
        signal?.throwIfAborted();
        if(remaining.has(index)){sourceCopies.push(remaining.get(index));remaining.delete(index);}
        else{
          // One PDF-lib copier reuses the source page's mutable content/resource
          // arrays. A separate copier keeps edits and Pro marks on this copy.
          sourceCopies.push((await out.copyPages(src,[index]))[0]);await idle();
        }
      }
      copied.set(docId,sourceCopies);
      await idle();
    }
  }
  const cursor = new Map(), lineEdits = typeof PDFLineEdit!=='undefined' && PDFLineEdit.hasEdits(list);
  for(let n=0;n<list.length;n++){
    signal?.throwIfAborted();
    const p=list[n], i=cursor.get(p.docId)||0;
    cursor.set(p.docId,i+1);
    const pg=complete ? out.getPage(n) : copied.get(p.docId)[i];
    if(p.rotation) pg.setRotation(degrees((pg.getRotation().angle+p.rotation)%360));
    if(!lineEdits && p.annots?.length) await bakeAnnots(out,pg,p,imgCache,signal);
    if(!complete) out.addPage(pg);
    if(onProgress && !lineEdits){onProgress(n+1,list.length);await idle();}
  }
  if(!complete) linkCopiedPages(out,list);
  if(lineEdits){
    // Remove the original glyphs of corrected lines first (MuPDF, text only),
    // then write the corrections and other markup so they are never erased.
    out = await PDFLineEdit.erase(out,list,{signal});
    const written = out.getPages();
    for(let n=0;n<list.length;n++){
      signal?.throwIfAborted();
      if(list[n].annots?.length) await bakeAnnots(out,written[n],list[n],imgCache,signal);
      if(onProgress){onProgress(n+1,list.length);await idle();}
    }
  }
  signal?.throwIfAborted();
  return PDFPrivacy.redact(out,list,{signal,onProgress,sources:docs});
}

/* ── 저장하지 않는 페이지 떼어 내기 ──
   pdf-lib copies everything a page can reach. A link, article, form field or shared
   resource leads to other pages, so a deleted page would travel along inside the file:
   invisible, but extractable. These paths are cut on the freshly parsed source. Links
   between pages that stay carry a marker until the copies have their own references. */
const KEPT_PAGE = 'PDFStudioPage', keptIndex = mark => mark instanceof PDFLib.PDFName && mark.decodeText().startsWith(KEPT_PAGE) ? Number(mark.decodeText().slice(KEPT_PAGE.length)) : -1;
// Rewrites every destination a page holds: link /Dest and GoTo actions, also chained
// ones. `destination` returns the new array, or null when its page is not in the file.
function mapPageLinks(context, node, destination){
  const { PDFArray, PDFDict, PDFName } = PDFLib, N = PDFName.of, checked = new Map();
  const action = value => {                  // false: this action has nowhere to go
    const a = context.lookup(value);
    if(a instanceof PDFArray){
      for(let i=a.size()-1;i>=0;i--) if(!action(a.get(i))) a.remove(i);
      return a.size() > 0;
    }
    if(!(a instanceof PDFDict)) return false;
    if(checked.has(a)) return checked.get(a);
    checked.set(a,true);
    const kind = String(a.get(N('S'))), to = kind === '/GoTo' ? destination(a.get(N('D'))) : null;
    if(to){ a.set(N('D'),to); a.delete(N('SD')); }
    if(a.has(N('Next')) && !action(a.get(N('Next')))) a.delete(N('Next'));
    // Article threads of the same file are not copied either.
    const works = kind === '/GoTo' ? !!to : kind !== '/Thread' || a.has(N('F'));
    checked.set(a,works); return works;
  };
  const triggers = owner => {
    const events = context.lookup(owner.get(N('AA')));
    if(events instanceof PDFDict) for(const [key,value] of events.entries()) if(!action(value)) events.delete(key);
  };
  triggers(node);
  const annots = context.lookup(node.get(N('Annots')));
  if(!(annots instanceof PDFArray)) return;
  for(let i=annots.size()-1;i>=0;i--){
    const annot = context.lookup(annots.get(i)); if(!(annot instanceof PDFDict)) continue;
    let cut = false;
    if(annot.has(N('Dest'))){
      const to = destination(annot.get(N('Dest')));
      if(to) annot.set(N('Dest'),to); else { annot.delete(N('Dest')); cut = true; }
    }
    if(annot.has(N('A')) && !action(annot.get(N('A')))){ annot.delete(N('A')); cut = true; }
    triggers(annot);
    if(cut && String(annot.get(N('Subtype'))) === '/Link' && !annot.has(N('Dest')) && !annot.has(N('A'))) annots.remove(i);
  }
}
function detachOtherPages(src, indices){
  const { PDFArray, PDFCatalog, PDFDict, PDFHexString, PDFName, PDFNumber, PDFPageLeaf, PDFPageTree, PDFStream, PDFString } = PDFLib;
  const N = PDFName.of, context = src.context, find = value => context.lookup(value);
  const sheets = src.getPages().map(page => page.node), kept = new Set(indices.map(i => sheets[i]));
  // Named destinations live in the catalog, which is not copied. Resolve them now.
  const bytesOf = name => String(name.asBytes());
  let names = null;
  const named = name => {
    if(!names){
      names = new Map();
      const old = find(src.catalog.get(N('Dests'))), root = find(src.catalog.get(N('Names')));
      if(old instanceof PDFDict) for(const [key,value] of old.entries()) names.set(bytesOf(key),value);
      const branches = [root instanceof PDFDict ? root.get(N('Dests')) : undefined], seen = new Set();
      while(branches.length){
        const branch = find(branches.pop()); if(!(branch instanceof PDFDict) || seen.has(branch)) continue;
        seen.add(branch);
        const pairs = find(branch.get(N('Names'))), kids = find(branch.get(N('Kids')));
        if(pairs instanceof PDFArray) for(let i=0;i+1<pairs.size();i+=2){ const key = find(pairs.get(i)); if(key?.asBytes) names.set(bytesOf(key),pairs.get(i+1)); }
        if(kids instanceof PDFArray) branches.push(...kids.asArray());
      }
    }
    return find(names.get(bytesOf(name)));
  };
  const destination = value => {
    let to = find(value);
    if(to instanceof PDFName || to instanceof PDFString || to instanceof PDFHexString) to = named(to);
    if(to instanceof PDFDict) to = find(to.get(N('D')));
    if(!(to instanceof PDFArray) || !to.size()) return null;
    const page = to.get(0);
    // A marker is already there when several links share one action.
    const index = page instanceof PDFName ? keptIndex(page) : page instanceof PDFNumber ? page.asNumber() : sheets.indexOf(find(page));
    if(!kept.has(sheets[index])) return null;
    // A file may list one page twice. Name a place that is saved.
    const saved = indices.includes(index) ? index : indices.find(i => sheets[i] === sheets[index]);
    return context.obj([N(KEPT_PAGE+saved), ...to.asArray().slice(1)]);
  };
  for(const node of kept) mapPageLinks(context,node,destination);

  // Notes and form fields: a field may have widgets on several pages.
  const annotations = node => { const list = find(node.get(N('Annots'))); return list instanceof PDFArray ? list.asArray().map(find) : []; };
  const appearances = node => annotations(node).flatMap(item => {      // /AP: one stream or one per state
    const looks = item instanceof PDFDict ? find(item.get(N('AP'))) : null, values = dict => dict instanceof PDFDict ? dict.values().map(find) : [];
    return values(looks).flatMap(look => look instanceof PDFStream ? [look] : values(look));
  });
  const family = (nodes,skip) => {
    const all = new Set();
    for(const node of nodes) for(let item of annotations(node)) for(;item instanceof PDFDict && !all.has(item) && !skip?.has(item);item=find(item.get(N('Parent')))) all.add(item);
    return all;
  };
  const gone = sheets.filter(node => !kept.has(node)), ours = family(kept), theirs = family(gone,ours);
  // Some producers (jsPDF, FPDF) list the images and fonts of every page in one shared dictionary.
  const shared = ['XObject','Pattern','Properties','ExtGState','Shading','Font'], elsewhere = new Set();
  for(const node of gone) for(const kind of shared){
    const group = find(find(node.getInheritableAttribute(N('Resources')))?.get?.(N(kind)));
    if(group instanceof PDFDict) for(const value of group.values()) elsewhere.add(value);
  }
  const text = bytes => { let s = ''; for(let i=0;i<bytes.length;i+=8192) s += String.fromCharCode(...bytes.subarray(i,i+8192)); return s; };
  const entries = (resources,kind) => { const group = find(resources.get(N(kind))); return group instanceof PDFDict ? group.entries() : []; };
  const tables = new Map(), mentions = new Map(), trimmed = new Set();
  const lookUp = (resources,kind,name) => {  // the entry a content name stands for
    if(!tables.has(resources)) tables.set(resources,{});
    return (tables.get(resources)[kind] ||= new Map(entries(resources,kind).map(([key,value]) => [text(key.asBytes()),value]))).get(name);
  };
  const namesIn = stream => {
    if(!mentions.has(stream)){
      if(String(find(stream.dict.get(N('DecodeParms')))).includes('/Predictor')) throw Error('Cannot decode this content');
      const found = text(PDFLib.decodePDFRawStream(stream).decode()).matchAll(/\/([^\x00\t\n\f\r ()<>\[\]{}\/%]+)/g);
      mentions.set(stream,new Set(Array.from(found,([,name]) => name.replace(/#([0-9a-f]{2})/gi,(_,hex) => String.fromCharCode(parseInt(hex,16))))));
    }
    return mentions.get(stream);
  };
  // What drawing an entry runs in turn: a form, a pattern, a soft mask or Type 3 glyphs.
  const contentOf = (value,scope) => {
    const item = find(value);
    if(item instanceof PDFStream) return String(find(item.dict.get(N('Subtype')))) === '/Image' ? [] : [[item,scope]];
    if(!(item instanceof PDFDict)) return [];
    const mask = find(item.get(N('SMask'))), font = find(item.get(N('Font'))), glyphs = find(item.get(N('CharProcs'))), own = find(item.get(N('Resources')));
    return [
      ...(mask instanceof PDFDict ? contentOf(mask.get(N('G')),scope) : []), ...(font instanceof PDFArray ? contentOf(font.get(0),scope) : []),
      ...(glyphs instanceof PDFDict ? glyphs.values().flatMap(glyph => contentOf(glyph,own instanceof PDFDict ? own : scope)) : [])
    ];
  };
  // The entries of `resources` that content may draw, and the forms sharing the dictionary.
  // Content without its own dictionary, or without an entry for the name, takes the page's.
  const drawnBy = (streams,resources) => {
    const used = new Set(), forms = [], seen = new Map(), queue = streams.map(stream => [stream,resources]);
    while(queue.length){
      const [stream,outer] = queue.pop(); if(!(stream instanceof PDFStream)) continue;
      const own = find(stream.dict.get(N('Resources'))), scope = own instanceof PDFDict ? own : outer;
      if(!seen.has(stream)) seen.set(stream,new Set()); else if(seen.get(stream).has(scope)) continue;
      seen.get(stream).add(scope); if(own === resources) forms.push(stream.dict);
      for(const name of namesIn(stream)) for(const kind of shared){
        let value = scope === resources ? undefined : lookUp(scope,kind,name);
        if(value === undefined && (value = lookUp(resources,kind,name))) used.add(value);
        if(value) queue.push(...contentOf(value,scope));
      }
    }
    return { used, forms };
  };
  // Drops the entries of other pages that none of the owners' content draws.
  const trimResources = (resources,streams,owners) => {
    if(!(resources instanceof PDFDict) || trimmed.has(resources)) return;
    let drop = shared.flatMap(kind => entries(resources,kind).filter(([,value]) => elsewhere.has(value)).map(([key,value]) => ({ kind, key, value })));
    if(!drop.length){ trimmed.add(resources); return; }
    let drawn; try{ drawn = drawnBy(streams,resources); }catch(_){ return; }   // unreadable content: keep whatever it might draw
    drop = drop.filter(entry => !drawn.used.has(entry.value));
    if(!drop.length) return;
    const own = resources.clone(context), ref = context.register(own); trimmed.add(own);
    for(const kind of new Set(drop.map(entry => entry.kind))){
      const group = find(own.get(N(kind))).clone(context);
      for(const entry of drop) if(entry.kind === kind) group.delete(entry.key);
      own.set(N(kind),group);
    }
    for(const owner of [...owners,...drawn.forms]) owner.set(N('Resources'),ref);
  };

  // Everything still reachable from the kept pages must lead to no other page.
  const foreignTypes = new Set(['/Bead','/Thread','/DPart','/StructElem','/StructTreeRoot']);
  const foreign = item => item instanceof PDFPageLeaf || item instanceof PDFPageTree || item instanceof PDFCatalog || theirs.has(item) || item instanceof PDFDict && foreignTypes.has(String(item.get(N('Type'))));
  const queue = [], seen = new Set(), follow = item => { if(item instanceof PDFDict || item instanceof PDFArray || item instanceof PDFStream) queue.push(item); };
  const resourcesOf = node => find(node.getInheritableAttribute(N('Resources'))), sharing = new Map();
  for(const node of kept){
    node.delete(N('B')); node.delete(N('DPart'));
    const contents = find(node.get(N('Contents'))), resources = resourcesOf(node);
    if(!sharing.has(resources)) sharing.set(resources,{ owners:[], streams:[] });
    sharing.get(resources).owners.push(node);
    sharing.get(resources).streams.push(...(contents instanceof PDFArray ? contents.asArray().map(find) : [contents]),...appearances(node));
  }
  for(const [resources,{ owners, streams }] of sharing) trimResources(resources,streams,owners);
  for(const node of kept){ follow(resourcesOf(node)); queue.push(node); }
  while(queue.length){
    const item = queue.pop(); if(seen.has(item)) continue;
    seen.add(item);
    if(item instanceof PDFArray){
      for(let i=item.size()-1;i>=0;i--){ const value = find(item.get(i)); if(foreign(value)) item.remove(i); else follow(value); }
      continue;
    }
    const dict = item instanceof PDFStream ? item.dict : item;
    const glyphs = find(dict.get(N('CharProcs'))), content = item instanceof PDFStream ? [item] : glyphs instanceof PDFDict ? glyphs.values().map(find) : null;
    if(content) trimResources(find(dict.get(N('Resources'))),content,[dict]);
    if(ours.has(dict)){
      const kids = find(dict.get(N('Kids')));
      if(kids instanceof PDFArray) for(let i=kids.size()-1;i>=0;i--) if(!ours.has(find(kids.get(i)))) kids.remove(i);
    }
    for(const [key,entry] of dict.entries()){
      if(kept.has(dict) && key === N('Parent')) continue;
      const value = find(entry); if(foreign(value)) dict.delete(key); else follow(value);
    }
  }
}
function linkCopiedPages(out, list){
  const { PDFArray, PDFDict, PDFName } = PDFLib, N = PDFName.of, context = out.context, copies = out.getPages();
  copies.forEach((page,n) => {
    mapPageLinks(context,page.node,value => {
      const to = context.lookup(value), index = to instanceof PDFArray ? keptIndex(to.get(0)) : -1, { docId, srcIndex } = list[n];
      if(index < 0) return to;               // linked already through a shared action
      // A repeated page that links to itself stays on its own copy.
      const target = srcIndex === index ? n : list.findIndex(p => p.docId === docId && p.srcIndex === index);
      to.set(0,copies[target].ref); return to;
    });
    const annots = context.lookup(page.node.get(N('Annots')));
    if(annots instanceof PDFArray) for(const value of annots.asArray()){ const annot = context.lookup(value); if(annot instanceof PDFDict) annot.set(N('P'),page.ref); }
  });
}

function downloadPdf(bytes,name){
  const url=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
  const a=document.createElement('a'); a.href=url; a.download=name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),8000);
}

async function save(){
  // The save dialog serializes requests and waits for the latest text layout.
  // Waiting once here can swallow a save when newer input replaces that task.
  if(!pages.length || document.body.classList.contains('is-busy')) return;
  if(document.body.dataset.mode==='pro' && typeof proPrimaryAction==='function') return proPrimaryAction();
  return openBasicSaveDialog();
}

/* ════════════════════════════════════════════════════════════
   툴바 · 단축키
   ════════════════════════════════════════════════════════════ */
function pickFiles(imagesOnly){
  const inp = $('fileInput');
  inp.accept = imagesOnly ? 'image/*' : 'application/pdf,.pdf,image/*';
  inp.click();
}
$('btnAdd').onclick = $('btnPick').onclick = $('mbAdd').onclick = () => pickFiles(false);
$('btnAddImg').onclick = $('btnPickImg').onclick = $('mbImg').onclick = () => pickFiles(true);
$('fileInput').onchange = e => { loadFiles(e.target.files); e.target.value = ''; };

const selectAll = () => { pages.forEach(p => p.el.classList.add('selected')); syncCounts(); };
const selectNone = () => { pages.forEach(p => p.el.classList.remove('selected')); lastClicked = null; syncCounts(); };
const toggleAll = () => selected().length === pages.length ? selectNone() : selectAll();
$('btnAll').onclick = $('mbAll').onclick = toggleAll;
$('mbNone').onclick = selectNone;
$('btnDel').onclick = $('mbDel').onclick = () => remove(selected());
$('btnBlank').onclick = $('mbBlank').onclick = () => {if(typeof blankDragClickBlocked!=='function'||!blankDragClickBlocked())insertBlankPage();};
$('btnRotL').onclick = $('mbRotL').onclick = () => rotate(selected(), -90);
$('btnRotR').onclick = $('mbRotR').onclick = () => rotate(selected(), 90);
$('btnSave').onclick = $('mbSave').onclick = save;
$('btnReset').onclick = () => {
  if(document.body.classList.contains('is-busy'))return;
  if(!confirm('불러온 문서와 편집 내용을 모두 지웁니다. 계속할까요?')) return;
  if(typeof releasePrintJob==='function')releasePrintJob();
  if(typeof clearEditHistory==='function')clearEditHistory();
  stamps.forEach(s => URL.revokeObjectURL(s.url)); stamps.clear();
  clearPreview();
  for(const d of docs.values())void d.pdfjsDoc?.destroy().catch(()=>{});
  docs.clear(); pages = []; origCount = 0; docSeq = 0; lastClicked = null;
  if(typeof resetDocumentFilename==='function')resetDocumentFilename();
  if(typeof resetTools==='function')resetTools();
  clearPreview(); render();
};

/* 열 수 (2~6) */
const COLS_MIN = 2, COLS_MAX = 6;
let colCount = 4;
function applyCols(n){
  colCount = clamp(n, COLS_MIN, COLS_MAX);
  board.style.setProperty('--cols', colCount);
  $('colsVal').textContent = colCount;
  $('colsRange').value = colCount;
}
$('colsRange').oninput = e => applyCols(+e.target.value);
applyCols(4);

$('boardWrap').addEventListener('wheel', e => {
  if(!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  applyCols(colCount + (e.deltaY > 0 ? 1 : -1));
}, { passive:false });

$('pvExpand').onclick = () => { const p = pages.find(x => x.uid === previewUid); if(p) preview(p); };
$('pvZoomIn').onclick = () => setZoom(pvZoom * 1.25);
$('pvZoomOut').onclick = () => setZoom(pvZoom / 1.25);
$('pvZoomVal').onclick = () => setZoom(1);
$('pvBody').addEventListener('wheel', e => {
  if(!(e.ctrlKey || e.metaKey) || !previewUid) return;
  e.preventDefault();
  setZoom(pvZoom * (e.deltaY > 0 ? 0.9 : 1.1));
}, { passive:false });

/* 미리보기 핀치 줌 — 손가락을 뗄 때 한 번만 다시 그린다 */
(() => {
  const body = $('pvBody'), stage = $('pvStage');
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  body.addEventListener('touchstart', e => {
    if(e.touches.length !== 2 || !previewUid || $('pvStage').hidden) return;
    drag = null;
    pinch = { d0: Math.max(1, dist(e.touches)), z0: pvZoom, k: 1 };
    stage.style.transformOrigin = 'center center';
  }, { passive:true });
  body.addEventListener('touchmove', e => {
    if(!pinch || e.touches.length !== 2) return;
    if(e.cancelable) e.preventDefault();
    pinch.k = clamp(dist(e.touches) / pinch.d0, 0.25, 4);
    stage.style.transform = 'scale(' + pinch.k + ')';
  }, { passive:false });
  const done = () => {
    if(!pinch) return;
    const z = pinch.z0 * pinch.k; pinch = null;
    stage.style.transform = '';
    setZoom(z);
  };
  body.addEventListener('touchend', done);
  body.addEventListener('touchcancel', done);
})();

/* 문서 정보 */
$('drawerTab').onclick = () => $('drawer').classList.toggle('open');
$('btnInfo').onclick = () => { renderInfo(); $('sheet').classList.add('open'); };
$('sheetScrim').onclick = () => $('sheet').classList.remove('open');

function syncAnnotationControls(){
  const a=curAnnots().find(x=>x.id===selAnno);
  const shape=annoStyle.tool==='none'?a?.shape:annoStyle.tool;
  const imageSelected=shape==='image';
  $('annoProperties').hidden=!shape||imageSelected||shape==='text'||shape==='highlight'||shape==='textfix';
  $('annoStrokeGroup').hidden=shape==='highlight';
  $('annoFillGroup').hidden=shape==='arrow'||shape==='redaction';
  $('annoNoFill').hidden=shape==='highlight';
  $('annoImageHint').hidden=!imageSelected;
  $('annoStroke').value=annoStyle.stroke;
  if(annoStyle.fill) $('annoFill').value=annoStyle.fill;
  $('annoNoFill').classList.toggle('on',!annoStyle.fill);
  $('annoNoFill').setAttribute('aria-pressed',String(!annoStyle.fill));
  $('fillSwatch').classList.toggle('off',!annoStyle.fill);
  $('annoWidth').value=annoStyle.lineWidth;
  $('annoOpacity').value=Math.round(annoStyle.opacity*100);
  $('annoOpacity').disabled=!annoStyle.fill;
  $('annoOpacityVal').textContent=Math.round(annoStyle.opacity*100)+'%';
  document.querySelectorAll('.ab-dbtn').forEach(b=>b.classList.toggle('active',b.dataset.dash===annoStyle.dash));
  $('annoDash').value=annoStyle.dash;
  document.querySelectorAll('.ab-tool').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tool===annoStyle.tool)));
  if(typeof syncTextControls==='function')syncTextControls();
  $('markupIdle').hidden=!!shape;
  $('markupContext').dataset.kind=shape||'none';
  if(typeof syncHighlightControls==='function')syncHighlightControls();
}
/* 강조 툴바 */
function setTool(t){
  if(typeof textEditPending!=='undefined'&&textEditPending&&!textEditing){void textUpdate.then(()=>setTool(t));return;}
  if(typeof finishTextEdit==='function'&&t!=='none'&&!finishTextEdit(true))return;
  annoStyle.tool = t;
  if(t==='highlight'&&typeof highlightStyle!=='undefined'){annoStyle.fill=highlightStyle.color;annoStyle.opacity=highlightStyle.opacity;}
  if(t!=='none')selAnno=null;
  if(t !== 'image') pendingStamp = null;
  document.querySelectorAll('.ab-tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  $('pvOverlay').classList.toggle('draw', t !== 'none');
  renderAnnots();
  if(typeof syncLineEditMode==='function')syncLineEditMode();
}
document.querySelectorAll('.ab-tool').forEach(b => b.onclick = async () => {
  const t = b.dataset.tool;
  if(t === 'image'){ setTool('image'); openStampPicker(); return; }
  setTool(t);
  if((t==='text'||t==='highlight')&&annoStyle.tool===t&&typeof setEditingFocus==='function'&&!isMobile())await setEditingFocus(true);
});
$('annoDash').onchange=e=>{
  annoStyle.dash = e.target.value;
  applyStyleToSelected();
};
$('annoStroke').oninput = e => { annoStyle.stroke = e.target.value; applyStyleToSelected(); };
$('annoFill').oninput = e => {
  annoStyle.fill = e.target.value;
  $('annoNoFill').classList.remove('on'); $('fillSwatch').classList.remove('off');
  applyStyleToSelected();
};
$('annoNoFill').onclick = () => {
  const off = !$('annoNoFill').classList.contains('on');
  $('annoNoFill').classList.toggle('on', off);
  $('fillSwatch').classList.toggle('off', off);
  annoStyle.fill = off ? null : $('annoFill').value;
  applyStyleToSelected();
};
$('annoWidth').oninput = e => { annoStyle.lineWidth = clamp(+e.target.value || 2, 0.5, 12); applyStyleToSelected(); };
$('annoOpacity').oninput = e => {
  annoStyle.opacity = (+e.target.value) / 100;
  $('annoOpacityVal').textContent = e.target.value + '%';
  applyStyleToSelected();
};
function applyStyleToSelected(){
  syncAnnotationControls();
  if(!selAnno) return;
  const a = curAnnots().find(x => x.id === selAnno); if(!a) return;
  if(a.shape === 'image'||a.shape==='text') return;
  const history=typeof captureEditHistory==='function'?captureEditHistory():null;
  a.stroke = a.shape==='highlight'?'none':annoStyle.stroke; a.fill = annoStyle.fill; a.lineWidth = a.shape==='highlight'?0:annoStyle.lineWidth;
  a.dash = annoStyle.dash; a.opacity = annoStyle.opacity;
  if(a.shape==='arrow'){a.fill=null;a.opacity=1;}
  renderAnnots();
  if(typeof commitEditHistory==='function')commitEditHistory(history,'마크업 서식',document.activeElement?.matches('input')?a.id+':'+document.activeElement.id:null);
}
$('annoDel').onclick = () => {
  if(!selAnno) return;
  if(typeof textEditing!=='undefined'&&textEditing){const id=selAnno;finishTextEdit(false);selAnno=id;}
  const history=typeof captureEditHistory==='function'?captureEditHistory():null;
  const arr = curAnnots(); const i = arr.findIndex(x => x.id === selAnno);
  if(i >= 0) arr.splice(i, 1);
  selAnno = null; renderAnnots(); syncCounts();
  if(typeof commitEditHistory==='function')commitEditHistory(history,'마크업 삭제');
};
$('annoClear').onclick = () => {
  const arr = curAnnots(); if(!arr.length) return;
  if(!confirm('이 페이지의 마크업을 모두 지울까요?')) return;
  if(typeof finishTextEdit==='function')finishTextEdit(false);
  const history=typeof captureEditHistory==='function'?captureEditHistory():null;
  arr.length = 0; selAnno = null; renderAnnots(); syncCounts();
  if(typeof commitEditHistory==='function')commitEditHistory(history,'페이지 마크업 삭제');
};

/* ════════════════════════════════════════════════════════════
   레이아웃 — 데스크톱 분할 / 모바일 전환
   ════════════════════════════════════════════════════════════ */
const mainEl = document.querySelector('main');
const LAYOUT_COL_BREAK = 1180;
const MOBILE_BREAK = 880;
let curLayout = '', previewOn = true, userToggled = false, mobileView = 'board';

const isMobile = () => window.innerWidth <= MOBILE_BREAK;

function setMobileView(v){
  mobileView = v;
  mainEl.classList.toggle('view-board', v === 'board');
  mainEl.classList.toggle('view-preview', v === 'preview');
  $('segBoard').classList.toggle('on', v === 'board');
  $('segPreview').classList.toggle('on', v === 'preview');
  if(v === 'preview'){
    const p = pages.find(x => x.uid === previewUid) || pages[0];
    if(p) showPreview(p);
  }
}
$('segBoard').onclick = () => setMobileView('board');
$('segPreview').onclick = () => setMobileView('preview');

function applyLayout(){
  const w = window.innerWidth;
  const want = isMobile() ? 'mobile' : (w <= LAYOUT_COL_BREAK ? 'col' : 'row');
  board.style.setProperty('--mcols', w <= 620 ? 2 : 3);
  if(want === curLayout){ return; }
  $('previewPanel').style.flexBasis = '';
  mainEl.classList.toggle('layout-mobile', want === 'mobile');
  mainEl.classList.toggle('layout-col', want === 'col');
  mainEl.classList.toggle('layout-row', want === 'row');
  curLayout = want;
  if(want === 'mobile'){
    setMobileView(mobileView);
  }else{
    if(!userToggled) previewOn = true;
    syncPreviewVisible();
  }
  const p = pages.find(x => x.uid === previewUid);
  if(p) showPreview(p);
}
function syncPreviewVisible(){
  mainEl.classList.toggle('preview-off', !previewOn && curLayout !== 'mobile');
  $('btnPreview').classList.toggle('active', previewOn);
}
$('btnPreview').onclick = () => {
  previewOn = !previewOn; userToggled = true;
  syncPreviewVisible();
  if(previewOn){ const p = pages.find(x => x.uid === previewUid); if(p) showPreview(p); }
};

let resizeT = 0;
window.addEventListener('resize', () => {
  applyLayout(); measureActionBar();
  clearTimeout(resizeT);
  resizeT = setTimeout(() => { const p = pages.find(x => x.uid === previewUid); if(p) showPreview(p); }, 220);
});

/* 분할 divider 드래그 */
(() => {
  const div = $('divider'), panel = $('previewPanel');
  let dragging = false;
  const onMove = e => {
    if(!dragging) return;
    const r = mainEl.getBoundingClientRect();
    const cx = e.touches ? e.touches[0].clientX : e.clientX;
    const cy = e.touches ? e.touches[0].clientY : e.clientY;
    if(curLayout === 'row'){
      panel.style.flexBasis = clamp(r.right - cx - 4, 280, r.width - 340) + 'px';
    }else if(curLayout === 'col'){
      panel.style.flexBasis = clamp(r.bottom - cy - 4, 180, r.height - 220) + 'px';
    }
  };
  const stop = () => {
    if(!dragging) return;
    dragging = false; div.classList.remove('active');
    document.body.classList.remove('resizing','rz-col','rz-row');
    const p = pages.find(x => x.uid === previewUid); if(p) showPreview(p);
  };
  const start = e => {
    dragging = true; div.classList.add('active');
    document.body.classList.add('resizing', curLayout === 'row' ? 'rz-col' : 'rz-row');
    if(e.cancelable) e.preventDefault();
  };
  div.addEventListener('mousedown', start);
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', stop);
  div.addEventListener('touchstart', start, { passive:false });
  document.addEventListener('touchmove', onMove, { passive:true });
  document.addEventListener('touchend', stop);
  div.addEventListener('dblclick', () => {
    panel.style.flexBasis = '';
    const p = pages.find(x => x.uid === previewUid); if(p) showPreview(p);
  });
})();

/* ── 단축키 ── */
document.addEventListener('keydown', e => {
  if(document.querySelector('dialog[open]'))return;
  if(document.body.classList.contains('is-busy')){
    const cancel=$('busyCancel'),canCancel=!cancel.hidden&&!cancel.disabled;
    if(e.key==='Tab'){
      e.preventDefault();const target=canCancel?cancel:$('busy');if(!canCancel)target.tabIndex=-1;target.focus({preventScroll:true});return;
    }
    if(canCancel&&e.target===cancel&&['Enter',' '].includes(e.key))return;
    if(e.key==='Escape'&&canCancel)cancel.click();
    e.preventDefault();return;
  }
  if($('proCompare')?.open) return;
  if($('modal').classList.contains('open')){if(e.key==='Escape')closeFullPreview();return;}
  if($('sheet').classList.contains('open') && e.key === 'Escape'){ $('sheet').classList.remove('open'); return; }
  if((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's'){ e.preventDefault(); if(!e.isComposing)void save(); return; }
  if(e.target.matches('input,textarea,select')) return;
  if(e.key === 'Escape' && annoStyle.tool !== 'none'){ setTool('none'); return; }
  if(e.key === 'Delete' || e.key === 'Backspace'){
    if(selAnno){ e.preventDefault(); $('annoDel').click(); return; }
    if(selected().length){ e.preventDefault(); remove(selected()); }
  }
  if((e.ctrlKey || e.metaKey) && e.key === 'a' && pages.length && !selAnno){ e.preventDefault(); selectAll(); }
});

/* ── 기동 ── */
PDFStudioAppearance.init();
applyLayout();
render();
console.log('PDF 페이지 편집기 — 오프라인 모드 준비 완료 (워커: %s)',
  globalThis.pdfjsWorker ? '메인스레드 내장' : '미검출');
