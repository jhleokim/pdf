// Runs the line-edit browser check in headless Edge/Chrome and saves screenshots.
// Prerequisites: npm run build, node scripts/build-deploy.mjs (web assets),
// npm run build:standalone, node tests/create-line-edit.cjs [--standalone].
// Usage: node tests/line-edit-capture.cjs [--browser <exe>] [--shots docs/images]
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os'),{spawn}=require('node:child_process');
const root=path.resolve(__dirname,'..'),arg=(name,fallback)=>{const i=process.argv.indexOf(name);return i>0?process.argv[i+1]:fallback;};
const browser=arg('--browser',['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/google-chrome','/usr/bin/chromium'].find(f=>fs.existsSync(f)));
const shots=arg('--shots',null);
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.json':'application/json','.pdf':'application/pdf','.wasm':'application/wasm'};
function serve(){
  const server=http.createServer((req,res)=>{
    let url=decodeURIComponent(new URL(req.url,'http://x').pathname);
    if(/^\/(markup|privacy|ocr)\//.test(url))url='/.deploy'+url;
    const file=path.join(root,url);
    if(!file.startsWith(root)||!fs.existsSync(file)||fs.statSync(file).isDirectory()){res.writeHead(404);return res.end();}
    res.writeHead(200,{'content-type':types[path.extname(file)]||'application/octet-stream'});fs.createReadStream(file).pipe(res);
  });
  return new Promise(r=>server.listen(0,'127.0.0.1',()=>r(server)));
}
async function cdp(port){
  for(let i=0;i<100;i++){try{const list=await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(),page=list.find(t=>t.type==='page');if(page)return page.webSocketDebuggerUrl;}catch(_){}await new Promise(r=>setTimeout(r,100));}
  throw Error('browser did not start');
}
async function run(){
  if(!browser)throw Error('No Edge/Chrome executable found; pass --browser');
  const server=await serve(),origin='http://127.0.0.1:'+server.address().port,port=9300+Math.floor(Math.random()*500);
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'line-edit-'));
  const proc=spawn(browser,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port='+port,'--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
  const ws=new WebSocket(await cdp(port));await new Promise(r=>ws.onopen=r);
  let id=0;const waiting=new Map(),requests=[];
  ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.id&&waiting.has(m.id)){const w=waiting.get(m.id);waiting.delete(m.id);m.error?w.reject(Error(m.error.message)):w.resolve(m.result);}
    else if(m.method==='Network.requestWillBeSent')requests.push(m.params.request.url);
    else if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')console.log('  console.error:',m.params.args.map(a=>a.value??a.description).join(' ').slice(0,300));};
  const send=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;waiting.set(n,{resolve,reject});ws.send(JSON.stringify({id:n,method,params}));});
  const evaluate=async expr=>(await send('Runtime.evaluate',{expression:expr,returnByValue:true,awaitPromise:true})).result.value;
  await send('Network.enable');await send('Runtime.enable');await send('Page.enable');
  const results=[];
  try{
    for(const [fixture,width,height,label] of [['line-edit.html',1280,900,'web-1280'],['line-edit.html',360,780,'web-360'],['line-edit-standalone.html',1280,900,'standalone-1280']]){
      requests.length=0;
      await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<600});
      await send('Emulation.setTouchEmulationEnabled',{enabled:width<600});
      await send('Page.navigate',{url:`${origin}/tests/fixtures/${fixture}${shots&&!fixture.includes('standalone')?'?pause':''}`});
      const end=Date.now()+180000;let state;
      while(Date.now()<end){
        const stage=await evaluate('window.lineEditStage||null').catch(()=>null);
        if(stage&&stage!=='done'){
          if(shots){fs.mkdirSync(path.join(root,shots),{recursive:true});const {data}=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(root,shots,`line-edit-${label}-${stage}.png`),Buffer.from(data,'base64'));}
          await evaluate('window.lineEditStage=null');
        }
        state=await evaluate("document.getElementById('lineEditChecks')?.dataset.state").catch(()=>null);
        if(state==='passed'||state==='failed')break;
        await new Promise(r=>setTimeout(r,200));
      }
      const report=await evaluate("document.getElementById('lineEditChecks')?.textContent");
      const outside=requests.filter(u=>!u.startsWith(origin)&&!/^(data|blob):/.test(u));
      console.log(`\n# ${label} (${fixture}, ${width}px): ${state}\n${report}\nnon-local requests: ${outside.length}${outside.length?' '+outside.join(', '):''}`);
      results.push(state==='passed'&&!outside.length);
    }
  }finally{ws.close();proc.kill();server.close();setTimeout(()=>{try{fs.rmSync(profile,{recursive:true,force:true});}catch(_){}},1500);}
  if(!results.every(Boolean)){process.exitCode=1;console.log('\nFAILED');}else console.log('\nALL PASSED');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
