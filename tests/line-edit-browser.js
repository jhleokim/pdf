(async()=>{
 // Browser check for the Basic '글자 고치기' mode with the fake "샘플" receipt (issue #68).
 const out=document.createElement('pre');out.id='lineEditChecks';out.dataset.state='running';
 out.style='position:fixed;left:8px;bottom:4px;z-index:99999;max-height:22vh;overflow:auto;background:#fff;color:#000;white-space:pre-wrap;font:11px monospace;margin:0;padding:4px;opacity:.92';
 document.body.append(out);
 const checks=[],assert=(v,m)=>{if(!v)throw Error(m);},record=m=>{checks.push('ok - '+m);out.textContent=checks.join('\n');};
 const wait=ms=>new Promise(r=>setTimeout(r,ms));
 const until=async(fn,message,ms=20000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await wait(30);}throw Error('Timed out: '+message);};
 // The capture driver pauses on stages to take screenshots; plain runs do not wait.
 const stage=async name=>{if(!window.lineEditPauses)return;out.hidden=true;$('toast').className='';await wait(300);window.lineEditStage=name;await until(()=>window.lineEditStage===null,'stage '+name,60000);out.hidden=false;};
 const bytesOf=b64=>Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
 async function texts(bytes){const task=pdfjsLib.getDocument({data:bytes.slice(),...DOC_OPTS});try{const pdf=await task.promise,result=[];for(let n=1;n<=pdf.numPages;n++)result.push((await(await pdf.getPage(n)).getTextContent()).items.map(i=>i.str).join(' '));return result;}finally{await task.destroy();}}
 async function exported(list=pages){const doc=await buildEditedDocument(list);return new Uint8Array(await doc.save());}
 const external=[];new PerformanceObserver(list=>{for(const e of list.getEntries())if(!/^(blob|data):/.test(e.name)&&new URL(e.name,location.href).origin!==location.origin)external.push(e.name);}).observe({type:'resource',buffered:true});
 const toastText=()=>$('toast').textContent;
 const center=line=>({x:(line.box[0]+line.box[2])/2,y:(line.box[1]+line.box[3])/2});
 function clickLine(line){
  const r=$('pvCanvas').getBoundingClientRect(),p=center(line);
  $('pvOverlay').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,pointerId:1,isPrimary:true,button:0,clientX:r.left+p.x*r.width,clientY:r.top+p.y*r.height}));
 }
 async function load(bytes,name){
  const before=pages.length;await loadFiles([new File([bytes],name,{type:'application/pdf'})]);
  await until(()=>pages.length>before&&!document.body.classList.contains('is-busy'),'load '+name);
 }
 async function show(p){if(innerWidth<=880)setMobileView('preview');await showPreview(p);}
 try{
  await setProMode('basic');
  const sample=bytesOf(window.LINE_EDIT_SAMPLE);
  await load(sample,'sample-receipt.pdf');const page=pages[0];await show(page);
  setTool('textfix');
  await until(()=>lineEditState?.uid===page.uid&&document.querySelector('#pvOverlay .line-edit-guide'),'line guides');
  const guides=document.querySelectorAll('#pvOverlay .line-edit-guide'),blocked=document.querySelectorAll('#pvOverlay .line-edit-guide.blocked');
  assert(guides.length>=12&&blocked.length>=2,'guides '+guides.length+'/'+blocked.length);
  assert(!$('lineEditHint').hidden&&/초록 테두리/.test($('lineEditHint').textContent),'mode hint: '+$('lineEditHint').textContent);
  assert($('pvOverlay').classList.contains('line-edit-mode')&&document.querySelector('[data-tool="textfix"]').classList.contains('active'),'mode button state');
  record('글자 고치기 mode marks '+(guides.length-blocked.length)+' editable and '+blocked.length+' blocked lines');
  await stage('mode');

  const lines=lineEditState.lines,mark=lines.find(l=>l.text==='샘플'),hidden=lines.find(l=>l.text.includes('숨은 인식'));
  clickLine(mark);await until(()=>/기울어지거나/.test(toastText()),'rotated reason');assert($('textEditor').hidden&&!textEditing,'rotated text opened an editor');
  clickLine(hidden);await until(()=>/숨어 있는 인식/.test(toastText()),'invisible reason');assert($('textEditor').hidden,'invisible text opened an editor');
  record('Rotated watermark and hidden OCR-like text show a reason instead of an editor');

  const date=lines.find(l=>l.text.startsWith('발행일'));
  clickLine(date);await until(()=>textEditing?.a.lineEdit,'date editor');
  const a=textEditing.a,input=$('textInput'),canvas=$('pvCanvas').getBoundingClientRect(),box=$('textEditor').getBoundingClientRect();
  assert(input.value==='발행일: 2026-11-28 14:05','editor text '+input.value+' / toast: '+toastText());
  assert(a.font==='gothic'&&a.fontSize===11&&$('textFont').value==='gothic','font '+a.font+' '+a.fontSize);
  const rgb=[1,3,5].map(i=>parseInt(a.color.slice(i,i+2),16)),blue=[26,56,140];
  assert(Math.hypot(...rgb.map((v,i)=>v-blue[i]))<70,'sampled color '+a.color);
  assert(Math.abs(box.left+3-(canvas.left+date.box[0]*canvas.width))<6,'editor left '+box.left+' vs line '+(canvas.left+date.box[0]*canvas.width));
  const fontPx=parseFloat(input.style.fontSize),linePx=date.size/lineEditState.height*canvas.height;
  assert(Math.abs(fontPx-linePx)<Math.max(1.5,linePx*.08),'editor font px '+fontPx+' vs '+linePx);
  record('Clicking the date line opens the editor at the same place, size ('+a.fontSize+'pt), font and color ('+a.color+')');
  input.focus();input.value='발행일: 2026-12-03 09:30';input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));await textUpdate;
  await stage('editing');
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
  await until(()=>!textEditing,'apply with Enter');
  const edit=page.annots.find(x=>x.lineEdit);assert(edit?.text==='발행일: 2026-12-03 09:30','applied text');
  await until(()=>annoStyle.tool==='textfix','mode resumes');
  record('Enter applies the correction and the mode stays on for the next line');

  // Font, size and color can change; a longer line is fitted into the original width.
  clickLine(date);await until(()=>textEditing?.a===edit,'reopen edited line');
  $('textFont').value='myeongjo';$('textFont').dispatchEvent(new Event('change'));await textUpdate;
  $('textColor').value='#b42318';$('textColor').dispatchEvent(new Event('input'));await textUpdate;
  input.value='발행일: 2026-12-03 09:30 (시험용 샘플 수정본 줄 폭 맞춤 확인)';input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));await textUpdate;
  assert(edit.font==='myeongjo'&&edit.color==='#b42318'&&edit.lineEdit.fit.scaleX===.85&&edit.lineEdit.fit.scale<1,'style/fit '+JSON.stringify(edit.lineEdit.fit));
  assert(Math.abs(edit.nw-(date.x1-date.x0)/lineEditState.width)<.002,'fitted width '+edit.nw);
  $('textCancel').click();await until(()=>!textEditing,'cancel');
  assert(edit.text==='발행일: 2026-12-03 09:30'&&edit.font==='gothic','cancel restored the correction');
  record('Font, color and long text fitting work; cancel restores the applied correction');

  let saved=await exported(),[text]=await texts(saved);
  assert(!text.includes('2026-11-28')&&text.includes('발행일: 2026-12-03 09:30')&&text.includes('합계 12,500원')&&text.includes('SAMPLE-0001'),'saved text '+text);
  window.lineEditSaved=saved;
  record('Saved PDF: old date not extractable, new date searchable, other lines kept');
  await showComparison(sample,saved);await stage('compare');$('lineEditCompare').remove();

  // Undo / redo of the correction.
  await requestEditUndo();assert(!pages[0].annots.some(x=>x.lineEdit),'undo kept the correction');
  [text]=await texts(await exported());assert(text.includes('2026-11-28'),'undo did not restore the original line');
  await requestEditUndo(true);assert(pages[0].annots.some(x=>x.lineEdit&&x.text==='발행일: 2026-12-03 09:30'),'redo lost the correction');
  record('Undo restores the original line and redo the correction');

  // Rotation, reordering, duplication and selected-page export keep the correction attached.
  rotate([pages[0]],90);[text]=await texts(await exported());
  assert(!text.includes('2026-11-28')&&text.includes('2026-12-03 09:30'),'rotated export '+text);
  assert(document.querySelector('#pvOverlay .line-edit')?.style.pointerEvents==='none','rotated correction stays visible but locked');
  setTool('textfix');assert(/원래 방향/.test($('lineEditHint').textContent),'rotated page hint');
  rotate([pages[0]],-90);
  await insertBlankPage();commitMove([pages.find(p=>p!==page).uid],page.uid);
  assert(pages[1]===page,'reorder');
  const all=await texts(await exported());assert(all.length===2&&all[1].includes('2026-12-03 09:30')&&!all[1].includes('2026-11-28'),'reordered export');
  const selectedOnly=await texts(await exported([page]));assert(selectedOnly.length===1&&selectedOnly[0].includes('2026-12-03 09:30')&&!selectedOnly[0].includes('2026-11-28'),'selected export');
  await duplicatePages([page]);const copy=pages.find(p=>p!==page&&p.docId===page.docId);
  assert(copy?.annots.some(x=>x.lineEdit),'duplicate kept correction');
  const both=await texts(await exported());assert(both.filter(t=>t.includes('2026-12-03 09:30')&&!t.includes('2026-11-28')).length===2,'duplicate export');
  record('Rotation, reordering, duplication and selected-page export keep the correction');

  // Review fixes: partial bold survives apply; a line crossing the watermark is refused.
  await show(page);setTool('textfix');await until(()=>lineEditState?.uid===page.uid&&!$('lineEditHint').hidden,'mode again');
  clickLine(date);await until(()=>textEditing?.a.lineEdit,'reopen for bold');
  input.focus();input.setSelectionRange(5,9);toggleTextBold();await textUpdate;
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await until(()=>!textEditing,'apply bold');
  const bolded=page.annots.find(x=>x.lineEdit);assert(JSON.stringify(bolded?.boldRanges)==='[{"start":5,"end":9}]','partial bold lost '+JSON.stringify(bolded?.boldRanges));
  const footer=lineEditState.lines.find(l=>l.text.startsWith('이 문서는'));assert(footer&&!footer.editable&&footer.reason==='overlap','footer '+footer?.reason);
  clickLine(footer);await until(()=>/겹쳐/.test(toastText()),'overlap reason');assert(!textEditing,'overlap line opened an editor');
  [text]=await texts(await exported([page]));const flat=text.replace(/\s+/g,'');assert(flat.includes('발행일:2026-12-0309:30')&&!flat.includes('2026-11-28'),'bold export '+text);
  record('Partial bold ("2026") survives apply; the footer crossing the watermark is refused with a reason');
  // A layered document is refused with a reason.
  const layered=await PDFLib.PDFDocument.create(),lp=layered.addPage([300,200]);lp.drawText('LAYER SAMPLE 2026',{x:30,y:120,size:14});
  layered.catalog.set(PDFLib.PDFName.of('OCProperties'),layered.context.obj({OCGs:[],D:{Order:[]}}));
  await load(await layered.save(),'sample-layer.pdf');const layerPage=pages.at(-1);await show(layerPage);setTool('textfix');
  await until(()=>/레이어/.test($('lineEditHint').textContent),'layer hint');
  clickLine({box:[.1,.3,.6,.45]});await until(()=>/레이어/.test(toastText()),'layer toast');assert(!textEditing,'layer editor opened');
  record('Layered documents are refused with a reason');
  // A page with a pending Redact annotation: every guide is shown as blocked.
  const pending=await PDFLib.PDFDocument.create(),rp=pending.addPage([300,200]);rp.drawText('SAMPLE EDIT',{x:30,y:150,size:14});rp.drawText('SAMPLE KEEP',{x:30,y:40,size:14});
  rp.node.set(PDFLib.PDFName.of('Annots'),pending.context.obj([pending.context.register(pending.context.obj({Type:'Annot',Subtype:'Redact',Rect:[20,30,200,60]}))]));
  await load(await pending.save(),'sample-redact.pdf');const redactPage=pages.at(-1);await show(redactPage);setTool('textfix');
  await until(()=>lineEditState?.uid===redactPage.uid&&document.querySelector('#pvOverlay .line-edit-guide'),'redact guides');
  assert(/Redact/.test($('lineEditHint').textContent),'redact hint '+$('lineEditHint').textContent);
  assert(!document.querySelector('#pvOverlay .line-edit-guide:not(.blocked)'),'editable guide shown on a Redact page');
  record('A page with a pending Redact annotation shows only blocked lines and a reason');
  setTool('none');await show(page);
  assert(!external.length,'external requests: '+external.join(', '));
  record('No external network requests');
  out.dataset.state='passed';checks.push('PASS '+checks.length+' checks');out.textContent=checks.join('\n');
 }catch(e){out.dataset.state='failed';checks.push('FAIL - '+(e.stack||e.message||e));out.textContent=checks.join('\n');console.error(e);}
 window.lineEditStage='done';
 async function showComparison(before,after){
  const panel=document.createElement('div');panel.id='lineEditCompare';
  panel.style='position:fixed;inset:0;z-index:99998;background:#e9ecec;display:flex;flex-wrap:wrap;gap:12px;justify-content:center;align-items:flex-start;padding:12px;overflow:auto;font:13px sans-serif;color:#222';
  for(const [label,bytes] of [['저장 전 (원본 샘플)',before],['저장 후 (날짜 줄 수정)',after]]){
   const task=pdfjsLib.getDocument({data:bytes.slice(),...DOC_OPTS});
   try{
    const pdf=await task.promise,pg=await pdf.getPage(1),scale=Math.min(1.4,(innerWidth-48)/(innerWidth>700?2:1)/pg.getViewport({scale:1}).width),vp=pg.getViewport({scale});
    const figure=document.createElement('figure');figure.style='margin:0;background:#fff;padding:8px;box-shadow:0 1px 4px #0003';
    const c=document.createElement('canvas');c.width=vp.width;c.height=vp.height;await pg.render({canvasContext:c.getContext('2d'),viewport:vp}).promise;
    const cap=document.createElement('figcaption');cap.textContent=label;cap.style='padding:0 0 6px;font-weight:600';figure.append(cap,c);panel.append(figure);
   }finally{await task.destroy();}
  }
  document.body.append(panel);
 }
})();
