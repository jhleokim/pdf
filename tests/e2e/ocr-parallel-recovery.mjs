// Browser check for multi-page local OCR: parallel lanes, crash recovery and
// that handing pages to the Paddle worker as an ImageBitmap keeps the result.
//   npm run build && node scripts/build-deploy.mjs && node tests/e2e/ocr-parallel-recovery.mjs [pages]
// Optional: BASELINE_HTML=path/to/earlier/index.html compares single-lane text with that build
// (its Paddle runtime must still be in .deploy/ocr/ppocr-v5, which keeps earlier assets).
// Uses an installed Chrome or Edge through playwright-core; no browser download.
import http from 'node:http';
import {createReadStream,existsSync,statSync} from 'node:fs';
import {resolve,dirname,extname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const count=Number(process.argv[2]||12);
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.wasm':'application/wasm','.txt':'text/plain; charset=utf-8'};
function serve(){
  const baseline=process.env.BASELINE_HTML&&resolve(process.env.BASELINE_HTML);
  const server=http.createServer((request,response)=>{
    let path=decodeURIComponent(new URL(request.url,'http://localhost').pathname);if(path==='/')path='/index.html';
    const file=path==='/baseline.html'&&baseline?baseline:resolve(root,/^\/(?:markup|privacy|ocr)\//.test(path)?'.deploy':'.',path.slice(1));
    const allowed=path==='/index.html'||path==='/baseline.html'&&baseline||/^\/(?:markup|privacy|ocr)\//.test(path);
    if(!allowed||!(file===baseline||file.startsWith(root+sep))||!existsSync(file)||!statSync(file).isFile()){response.writeHead(404).end();return;}
    response.writeHead(200,{'Content-Type':types[extname(file)]||'application/octet-stream','Cache-Control':'no-store'});
    createReadStream(file).pipe(response);
  });
  return new Promise(done=>server.listen(0,'127.0.0.1',()=>done(server)));
}
async function launch(){
  // PW_ARGS, e.g. --disable-gpu, checks the WASM fallback on a machine that has a GPU.
  const args=(process.env.PW_ARGS||'').split(' ').filter(Boolean);
  if(process.env.PW_EXECUTABLE)return chromium.launch({executablePath:process.env.PW_EXECUTABLE,args});
  for(const channel of process.env.PW_CHANNEL?[process.env.PW_CHANNEL]:['chrome','msedge']){try{return await chromium.launch({channel,args});}catch(_){}}
  throw new Error('No Chrome or Edge found. Set PW_EXECUTABLE.');
}
// Scanned pages: one JPEG each, Korean and English lines, no text layer.
const makeScan=async n=>{
  const doc=await PDFLib.PDFDocument.create(),lines=['계약서 제{p}조 (목적) 본 계약은 갑과 을 사이의 용역에 관한 사항을 정한다.','CONTRACT NO. 2026-{p}-1234567890  TOTAL 150,000 KRW','제2항 을은 계약 기간 동안 성실히 업무를 수행하여야 한다.','서울특별시 중구 세종대로 110 · 전화 02-1234-5678','검토 의견: 지급 조건과 납품 일정을 다시 확인할 것.','Payment is due within 30 days of the invoice date.'];
  for(let p=1;p<=n;p++){
    const canvas=document.createElement('canvas');canvas.width=1240;canvas.height=1754;
    const g=canvas.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,canvas.width,canvas.height);g.fillStyle='#111';
    g.font='bold 54px "Malgun Gothic", sans-serif';g.fillText('문서 '+p+'쪽 · PAGE '+p,100,170);
    g.font='34px "Malgun Gothic", sans-serif';
    for(let i=0;i<24;i++)g.fillText(lines[i%lines.length].replace('{p}',p),100,270+i*58);
    const bytes=Uint8Array.from(atob(canvas.toDataURL('image/jpeg',.9).split(',')[1]),c=>c.charCodeAt(0));
    const image=await doc.embedJpg(bytes),page=doc.addPage([595,842]);page.drawImage(image,{x:0,y:0,width:595,height:842});
  }
  return doc.saveAsBase64();
};
const pass=message=>console.log('  ✔ '+message),check=(ok,message)=>{if(!ok)throw new Error(message);};

async function openPage(context,origin,path='/'){
  const page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(String(error)));
  await page.goto(origin+path);
  await page.waitForFunction(()=>typeof loadFiles==='function'&&typeof PDFLib==='object');
  return {page,errors};
}
async function loadScan(page,scan){
  await page.setInputFiles('#fileInput',{name:'scan.pdf',mimeType:'application/pdf',buffer:scan});
  await page.waitForFunction(n=>pages.length===n&&!document.querySelector('#busy.on, #busy[open]'),count,{timeout:120000});
  await page.click('#modePro');
  await page.waitForFunction(()=>proMode==='pro'&&!document.getElementById('ocrRun').disabled,null,{timeout:60000});
  if(!await page.evaluate(()=>document.getElementById('ocrSection').open))await page.click('#ocrSection > summary',{position:{x:12,y:12}});
  await page.waitForFunction(()=>!ocrRunning&&!proAbort&&document.getElementById('proCompare').getAttribute('aria-busy')!=='true',null,{timeout:60000});
  await page.selectOption('#ocrScope','all');
}
async function recognizeAll(page){
  const started=Date.now();await page.click('#ocrRun');
  await page.waitForFunction(()=>!ocrRunning&&!proAbort&&ocrRecords.length>0,null,{timeout:900000});
  const seconds=(Date.now()-started)/1000;
  return {seconds,...await page.evaluate(()=>({texts:ocrRecords.map(r=>r.text),status:document.getElementById('ocrStatus').textContent,backend:ocrRecords[0]?.backend}))};
}
// Lane count follows navigator.deviceMemory; pin it so the comparison is explicit.
const deviceMemory=memory=>`Object.defineProperty(Navigator.prototype,'deviceMemory',{configurable:true,get:()=>${memory}});`;

const browser=await launch(),server=await serve(),origin='http://127.0.0.1:'+server.address().port;
try{
  console.log(`Local OCR · ${count} scanned pages · ${await browser.version()}`);
  const seed=await browser.newContext();const {page:maker}=await openPage(seed,origin);
  const scan=Buffer.from(await maker.evaluate(makeScan,count),'base64');await seed.close();

  // 1. One lane (as before) and three lanes give the same text; time both.
  let one={texts:null},page,errors;if(!process.env.SKIP_SPEED){
  const single=await browser.newContext();await single.addInitScript(deviceMemory(2));
  ({page,errors}=await openPage(single,origin));await loadScan(page,scan);
  // Warm the model download/compile once so both timings measure recognition.
  await page.selectOption('#ocrScope','current');await page.click('#ocrRun');await page.waitForFunction(()=>!ocrRunning&&ocrRecords.length===1,null,{timeout:300000});
  await page.evaluate(()=>{ocrRecords=[];ocrCheckpoints.clear();});await page.selectOption('#ocrScope','all');
  one=await recognizeAll(page);check(one.texts.length===count,'single lane recognized '+one.texts.length);
  check(one.texts.every(t=>/계약|CONTRACT/.test(t)),'single lane text looks wrong: '+one.texts[0].slice(0,80));
  check(errors.length===0,'page errors: '+errors.join('; '));await single.close();
  pass(`1 lane (${one.backend}): ${one.seconds.toFixed(1)}s (${(one.seconds/count).toFixed(2)}s/page)`);

  const multi=await browser.newContext();await multi.addInitScript(deviceMemory(8));
  ({page,errors}=await openPage(multi,origin));await loadScan(page,scan);
  check(await page.evaluate(n=>ocrLaneCount('paddle-v5',n),count)===3,'expected 3 lanes');
  await page.selectOption('#ocrScope','current');await page.click('#ocrRun');await page.waitForFunction(()=>!ocrRunning&&ocrRecords.length===1,null,{timeout:300000});
  await page.evaluate(async()=>{ocrRecords=[];ocrCheckpoints.clear();await PDFOCRRecovery.clearAll();});await page.selectOption('#ocrScope','all');
  const three=await recognizeAll(page);
  check(three.texts.length===count,'3 lanes recognized '+three.texts.length);
  check(three.status.includes('동시에 3쪽씩'),'status does not mention lanes: '+three.status);
  const differing=three.texts.map((t,i)=>t===one.texts[i]?null:i+1).filter(Boolean);
  check(!differing.length,'3-lane text differs from 1-lane on pages '+differing.join());
  check(errors.length===0,'page errors: '+errors.join('; '));await multi.close();
  pass(`3 lanes (${three.backend}): ${three.seconds.toFixed(1)}s (${(three.seconds/count).toFixed(2)}s/page) · ${(one.seconds/three.seconds).toFixed(2)}× faster · identical text on all ${count} pages`);
  }

  // 2. Crash the tab partway, reopen the file in a new tab and resume.
  const crash=await browser.newContext();await crash.addInitScript(deviceMemory(8));
  ({page,errors}=await openPage(crash,origin));await loadScan(page,scan);
  await page.click('#ocrRun');
  const target=Math.max(3,Math.floor(count/2));
  // waitForFunction takes a returned Promise as truthy, so poll the async count from here.
  const kept=()=>page.evaluate(async()=>PDFOCRRecovery.countFor(await openFileDigests()));
  for(const deadline=Date.now()+600000;await kept()<target;){check(Date.now()<deadline,'pages were not kept');await new Promise(r=>setTimeout(r,250));}
  const before=await kept();
  // A real renderer crash, as when a tab runs out of memory. Page.crash never answers.
  (await crash.newCDPSession(page)).send('Page.crash').catch(()=>{});await new Promise(r=>setTimeout(r,1500));
  check(!await Promise.race([page.evaluate(()=>true).catch(()=>false),new Promise(r=>setTimeout(()=>r(false),3000))]),'tab did not crash');
  pass(`tab crashed after ${before}/${count} pages were kept`);
  ({page,errors}=await openPage(crash,origin));
  await page.setInputFiles('#fileInput',{name:'scan.pdf',mimeType:'application/pdf',buffer:scan});
  // The status line can sit in a closed section, so read its text rather than what is painted; a toast also shows it.
  await page.waitForFunction(()=>document.getElementById('ocrStatus').textContent.includes('보관되어 있습니다'),null,{timeout:60000});
  pass('reopening the file announces the kept pages: '+await page.evaluate(()=>document.getElementById('ocrStatus').textContent.slice(0,60))+'…');
  await page.waitForFunction(n=>pages.length===n&&!document.querySelector('#busy.on, #busy[open]'),count,{timeout:120000});
  await page.click('#modePro');await page.waitForFunction(()=>proMode==='pro'&&!document.getElementById('ocrRun').disabled,null,{timeout:60000});
  if(!await page.evaluate(()=>document.getElementById('ocrSection').open))await page.click('#ocrSection > summary',{position:{x:12,y:12}});
  await page.waitForFunction(()=>!ocrRunning&&!proAbort&&document.getElementById('proCompare').getAttribute('aria-busy')!=='true',null,{timeout:60000});
  await page.selectOption('#ocrScope','all');
  const resumed=await recognizeAll(page);
  const restored=Number((resumed.status.match(/보관한 (\d+)쪽을 이어받았습니다/)||[])[1]||0);
  check(restored>=before,`restored ${restored} pages, expected at least ${before}: ${resumed.status}`);
  check(resumed.texts.length===count&&(!one.texts||resumed.texts.every((t,i)=>t===one.texts[i])),'resumed text differs from an uninterrupted run');
  check(errors.length===0,'page errors: '+errors.join('; '));
  pass(`resumed: ${restored} pages from this device, ${count-restored} recognized in ${resumed.seconds.toFixed(1)}s, text identical`);
  // Clearing results also forgets this device's copy.
  await page.click('#ocrClear');
  for(const deadline=Date.now()+10000;await page.evaluate(async()=>PDFOCRRecovery.countFor(await openFileDigests()))>0;){check(Date.now()<deadline,'kept pages were not cleared');await new Promise(r=>setTimeout(r,200));}
  pass('"인식 결과 지우기" removes the kept pages');
  await crash.close();

  // 3. Optional: the earlier build (pixels copied on the main thread) gives the same text.
  if(process.env.BASELINE_HTML){
    const old=await browser.newContext();await old.addInitScript(deviceMemory(2));
    ({page,errors}=await openPage(old,origin,'/baseline.html'));await loadScan(page,scan);
    const earlier=await recognizeAll(page);
    const changed=earlier.texts.map((t,i)=>t===one.texts[i]?null:i+1).filter(Boolean);
    check(earlier.texts.length===count&&!changed.length,'ImageBitmap hand-off changed text on pages '+changed.join());
    await old.close();
    pass(`baseline build: ${earlier.seconds.toFixed(1)}s, same text on all ${count} pages as the ImageBitmap hand-off`);
  }
  console.log('All checks passed.');
}finally{await browser.close();server.close();}
