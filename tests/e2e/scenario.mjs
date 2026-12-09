// Browser scenario for both editions: open a file, organise pages, run local OCR,
// open the correction window.
//   npm run build && npm run build:global && npm run test:e2e
//   node tests/e2e/scenario.mjs kr        (or: global)
// Uses an installed Chrome or Edge through playwright-core; no browser download.
// Set PW_EXECUTABLE to a browser binary, or PW_CHANNEL to chrome / msedge.
import http from 'node:http';
import {createReadStream,existsSync,statSync} from 'node:fs';
import {resolve,dirname,extname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const HANGUL=/[ᄀ-ᇿ㄰-㆏가-힣]/;
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.wasm':'application/wasm','.txt':'text/plain; charset=utf-8'};
// The domestic page is the repository's index.html with its assets in .deploy/;
// the global edition is the self-contained dist/global folder.
const editions={
  kr:{label:'국내판 (index.html + .deploy)',resolve:path=>resolve(root,/^\/(?:markup|privacy|ocr)\//.test(path)?'.deploy':'.',path.slice(1)),allow:path=>path==='/index.html'||/^\/(?:markup|privacy|ocr)\//.test(path),
    text:{lang:'ko',title:'PDF Studio',addPDF:'PDF 추가',ocrRun:'텍스트 인식',correct:'인식 결과 교정',correctionTitle:'인식 텍스트 교정',korean:true}},
  global:{label:'글로벌판 (dist/global)',resolve:path=>resolve(root,'dist/global',path.slice(1)),allow:()=>true,
    text:{lang:'en',title:'PDF Studio',addPDF:'Add PDF',ocrRun:'Text recognition',correct:'Correct recognition result',correctionTitle:'Correct recognized text',korean:false}}
};

function serve(edition){
  const server=http.createServer((request,response)=>{
    let path=decodeURIComponent(new URL(request.url,'http://localhost').pathname);if(path==='/')path='/index.html';
    const file=edition.resolve(path);
    if(!edition.allow(path)||!file.startsWith(root+sep)||!existsSync(file)||!statSync(file).isFile()){response.writeHead(404).end();return;}
    response.writeHead(200,{'Content-Type':types[extname(file)]||'application/octet-stream','Cache-Control':'no-store'});
    createReadStream(file).pipe(response);
  });
  return new Promise(done=>server.listen(0,'127.0.0.1',()=>done(server)));
}
async function launch(){
  if(process.env.PW_EXECUTABLE)return chromium.launch({executablePath:process.env.PW_EXECUTABLE});
  const errors=[];
  // A browser that is just closing can refuse the next launch once, so each is tried twice.
  for(const channel of process.env.PW_CHANNEL?[process.env.PW_CHANNEL]:['chrome','msedge','chrome','msedge']){
    try{return await chromium.launch({channel});}catch(error){errors.push(channel+': '+String(error.message).split('\n')[0]);}
  }
  throw new Error('No Chrome or Edge found. Set PW_EXECUTABLE to a Chromium-based browser.\n'+errors.join('\n'));
}

// A three-page scan: each page is one JPEG with no text layer, drawn in the browser.
const makeScan=async()=>{
  const doc=await PDFLib.PDFDocument.create();
  for(let n=1;n<=3;n++){
    const canvas=document.createElement('canvas');canvas.width=1240;canvas.height=1754;
    const g=canvas.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,canvas.width,canvas.height);g.fillStyle='#111';
    g.font='bold 64px Arial';g.fillText('PDF STUDIO PAGE '+n,110,220);
    g.font='52px Arial';g.fillText('CONTRACT 1234567890',110,420);g.fillText('TOTAL 150,000',110,540);
    const bytes=Uint8Array.from(atob(canvas.toDataURL('image/jpeg',.92).split(',')[1]),c=>c.charCodeAt(0));
    const image=await doc.embedJpg(bytes),page=doc.addPage([595,842]);
    page.drawImage(image,{x:0,y:0,width:595,height:842});
  }
  return doc.saveAsBase64();
};

async function run(name,browser){
  const edition=editions[name],text=edition.text,server=await serve(edition),checks=[];
  const context=await browser.newContext({viewport:{width:1440,height:900},locale:text.lang==='ko'?'ko-KR':'en-US'});
  const page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(String(error)));
  // Uncaught exceptions and missing files fail the run. The OCR runtime logs its own
  // model warnings through console.error, so console output is not counted.
  page.on('response',response=>{if(response.status()>=400&&!response.url().endsWith('/favicon.ico'))errors.push(response.status()+' '+response.url());});
  const check=(condition,message)=>{if(!condition)throw new Error(message);};
  const pass=message=>{checks.push(message);console.log('  ✔ '+message);};
  // Visible text only: what a person reading the screen sees right now.
  const visibleText=()=>page.evaluate(()=>document.body.innerText+'\n'+[...document.querySelectorAll('[title],[aria-label],[placeholder]')].filter(el=>el.getClientRects().length).map(el=>[el.title,el.getAttribute('aria-label'),el.getAttribute('placeholder')].join(' ')).join('\n'));
  const language=async where=>{
    const seen=await visibleText();
    if(text.korean)check(HANGUL.test(seen),where+': domestic screen shows no Korean');
    else{const line=seen.split('\n').find(row=>HANGUL.test(row));check(!line,where+': Korean on the global screen: '+line);}
  };
  try{
    console.log(edition.label);
    await page.goto('http://127.0.0.1:'+server.address().port+'/');
    await page.waitForFunction(()=>typeof loadFiles==='function'&&typeof PDFLib==='object');
    check(await page.evaluate(()=>document.documentElement.lang)===text.lang,'wrong page language');
    check((await page.title()).includes(text.title),'wrong title');
    check((await visibleText()).includes(text.addPDF),'"'+text.addPDF+'" is not on the start screen');
    await language('start screen');
    pass('page loads in '+text.lang+' ("'+text.addPDF+'")');

    // 1. Open a file through the real file input.
    const scan=Buffer.from(await page.evaluate(makeScan),'base64');
    await page.setInputFiles('#fileInput',{name:'scan.pdf',mimeType:'application/pdf',buffer:scan});
    await page.waitForFunction(()=>pages.length===3&&!document.querySelector('#busy.on, #busy[open]'),null,{timeout:60000});
    await page.waitForFunction(()=>document.querySelectorAll('#board [data-act="rot"]').length===3);
    check(await page.evaluate(()=>pages.map(p=>p.srcIndex).join())==='0,1,2','pages are not in file order');
    await language('after opening a file');
    pass('file opens: 3 pages on the board');

    // 2. Organise pages: rotate the first, move the last to the front, delete one.
    await page.locator('#board [data-act="rot"]').first().click();
    await page.waitForFunction(()=>pages[0].rotation===90);
    // Keyboard reorder: Alt + arrow moves the focused page one place.
    for(const expected of ['0,2,1','2,0,1']){
      await page.locator('#board .page').nth(expected==='0,2,1'?2:1).focus();
      await page.keyboard.press('Alt+ArrowLeft');
      await page.waitForFunction(order=>pages.map(p=>p.srcIndex).join()===order,expected,{timeout:15000});
    }
    await page.waitForFunction(()=>document.querySelectorAll('#board [data-act="del"]').length===3);
    await page.locator('#board [data-act="del"]').nth(2).click();
    await page.waitForFunction(()=>pages.length===2);
    check(await page.evaluate(()=>pages.map(p=>p.srcIndex+':'+p.rotation).join())==='2:0,0:90','unexpected pages after organising');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(()=>pages.length===3);
    await page.keyboard.press('Control+y');
    await page.waitForFunction(()=>pages.length===2);
    pass('pages organised: rotate, reorder, delete, undo and redo');

    // 3. Local OCR on the current page with the default on-device engine.
    await page.locator('#board [data-act="rot"]').first().click();   // page 3 of the scan, turned sideways…
    await page.waitForFunction(()=>pages[0].rotation===90);
    for(let i=0;i<3;i++)await page.locator('#board [data-act="rot"]').first().click();   // …and back upright
    await page.waitForFunction(()=>pages[0].rotation===0);
    await page.click('#modePro');
    await page.waitForFunction(()=>proMode==='pro'&&!document.getElementById('ocrRun').disabled,null,{timeout:60000});
    if(!await page.evaluate(()=>document.getElementById('ocrSection').open))await page.click('#ocrSection > summary',{position:{x:12,y:12}});
    await page.waitForFunction(()=>document.getElementById('ocrSection').open);
    check(await page.evaluate(()=>ocrDefaultProvider())==='paddle-v5','default OCR engine is not the local Paddle engine');
    check((await page.innerText('#ocrRun')).trim()===text.ocrRun,'OCR button reads "'+await page.innerText('#ocrRun')+'"');
    const requests=[];page.on('request',request=>{if(request.url().includes('/api/'))requests.push(request.url());});
    await page.evaluate(()=>showPreview(pages[0]));
    await page.waitForFunction(()=>!ocrRunning&&!proAbort&&document.getElementById('proCompare').getAttribute('aria-busy')!=='true',null,{timeout:60000});
    await page.selectOption('#ocrScope','current');
    await page.click('#ocrRun');
    await page.waitForFunction(()=>!ocrRunning&&ocrRecords.length>0&&!document.getElementById('ocrResults').hidden,null,{timeout:300000});
    const recognized=await page.evaluate(()=>({source:ocrRecords[0].source,text:ocrRecords[0].text,shown:document.getElementById('ocrText').innerText,status:document.getElementById('ocrStatus').innerText}));
    check(recognized.source==='paddle-v5','OCR ran with '+recognized.source);
    check(recognized.text.replace(/\s/g,'').includes('1234567890')&&/CONTRACT/i.test(recognized.text),'OCR text is wrong: '+recognized.text);
    check(recognized.shown.replace(/\s/g,'').includes('1234567890'),'recognised text is not shown');
    check(requests.length===0,'local OCR called the server: '+requests.join(', '));
    await language('after local OCR');
    pass('local OCR recognises the scan on the device ('+recognized.text.replace(/\s+/g,' ').trim().slice(0,48)+'…)');

    // 4. Open the correction window.
    // Click the label itself: the summary also holds a small help button.
    await page.click('#ocrResults details.ocr-advanced > summary',{position:{x:12,y:10}});
    await page.waitForFunction(()=>document.querySelector('#ocrResults details.ocr-advanced').open);
    check((await page.innerText('#ocrCorrect')).trim()===text.correct,'correction button reads "'+await page.innerText('#ocrCorrect')+'"');
    await page.click('#ocrCorrect');
    await page.waitForFunction(()=>document.getElementById('ocrCorrectionDialog').open&&document.querySelectorAll('#ocrCorrectionFields input, #ocrCorrectionFields textarea').length>0,null,{timeout:60000});
    check((await page.innerText('#ocrCorrectionTitle')).trim()===text.correctionTitle,'correction title reads "'+await page.innerText('#ocrCorrectionTitle')+'"');
    const lines=await page.evaluate(()=>[...document.querySelectorAll('#ocrCorrectionFields input, #ocrCorrectionFields textarea')].map(field=>field.value));
    check(lines.some(line=>line.replace(/\s/g,'').includes('1234567890')),'correction lines lack the recognised text');
    await language('correction window');
    await page.click('#ocrCorrectionClose');
    await page.waitForFunction(()=>!document.getElementById('ocrCorrectionDialog').open);
    pass('correction window opens with '+lines.length+' editable lines');

    if(name==='global'){
      // Vision language hints are offered only while Google Vision is the chosen model.
      const options=()=>page.evaluate(()=>[...document.getElementById('ocrLanguage').options].map(o=>o.value+(o.disabled?'-':'+')).join(' '));
      check(await options()==='kor+eng+ eng+ ja- zh-Hant- zh-Hans-','local engine offers '+await options());
      await page.selectOption('#ocrProvider','vision');
      check(await options()==='kor+eng+ eng+ ja+ zh-Hant+ zh-Hans+','Vision offers '+await options());
      await page.selectOption('#ocrLanguage','zh-Hant');
      await page.selectOption('#ocrProvider','tesseract');
      check(await page.evaluate(()=>document.getElementById('ocrLanguage').value)==='kor+eng','a Vision-only language stayed selected for a local engine');
      check(requests.length===0,'choosing Vision sent a request before consent');
      await page.selectOption('#ocrProvider','paddle-v5');
      pass('Vision language hints (ja, zh-Hant, zh-Hans) appear only for Google Vision');
    }else{
      check(await page.evaluate(()=>[...document.getElementById('ocrLanguage').options].map(o=>o.value).join())==='kor+eng,eng','domestic language list changed');
      pass('domestic OCR language list is unchanged (kor+eng, eng)');
    }
    check(errors.length===0,'page errors: '+errors.join(' | '));
    pass('no page errors');
    return {name,checks};
  }finally{await context.close();server.close();}
}

const wanted=process.argv[2]&&process.argv[2]!=='all'?[process.argv[2]]:['kr','global'];
for(const name of wanted)if(!editions[name]){console.error('Unknown edition: '+name);process.exit(2);}
const browser=await launch();
let failed=0;
try{
  console.log('Browser: '+browser.browserType().name()+' '+browser.version());
  for(const name of wanted){
    try{const result=await run(name,browser);console.log('PASS · '+editions[name].label+' · '+result.checks.length+' checks\n');}
    catch(error){failed++;console.error('FAIL · '+editions[name].label+' · '+error.message+'\n');}
  }
}finally{await browser.close();}
process.exit(failed?1:0);
