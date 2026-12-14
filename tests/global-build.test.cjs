const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),zlib=require('node:zlib');
const root=path.resolve(__dirname,'..');
const build=import('../scripts/build.mjs'),globalBuild=import('../scripts/build-global.mjs'),i18n=import('../scripts/i18n.mjs');
let built;
// One real build into a temporary folder, shared by the tests below.
const output=()=>built??=(async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pdf-global-'));
 return (await globalBuild).buildGlobal({outputDirectory:path.join(directory,'global')}).then(result=>({...result,directory}));
})();
test.after(async()=>{if(built)fs.rmSync((await built).directory,{recursive:true,force:true});});

test('global build writes a complete edition to its own folder, apart from the domestic output',{timeout:180000},async()=>{
 const {globalOutput}=await globalBuild,{files,outputDirectory,html}=await output();
 assert.equal(path.relative(root,globalOutput).split(path.sep).join('/'),'dist/global');
 assert.notEqual(globalOutput,path.join(root,'.deploy'));
 for(const file of ['index.html','_headers','ocr/ppocr-v5/manifest.json'])assert.ok(files.includes(file),'missing '+file);
 // Every asset the page asks for is in the folder, with the size it names.
 const manifest=name=>JSON.parse(html.match(new RegExp('globalThis\\.'+name+'=(\\{[^\\r\\n<]+?\\});?(?:</script>|globalThis|\\n)'))[1]);
 for(const name of ['PDFMarkupManifest','PDFTesseractManifest','PDFPrivacyAssets'])for(const asset of Object.values(manifest(name))){
  assert.equal(fs.statSync(path.join(outputDirectory,asset.url.slice(1))).size,asset.bytes,asset.url);
 }
 const paddle=JSON.parse(fs.readFileSync(path.join(outputDirectory,'ocr/ppocr-v5/manifest.json'),'utf8'));
 assert.ok(html.includes('const runtimeURL='+JSON.stringify(paddle.runtimeURL)+';'));
 for(const asset of Object.values(paddle.assets))assert.equal(fs.statSync(path.join(outputDirectory,'ocr/ppocr-v5',asset.file)).size,asset.bytes);
 // The domestic page is not rewritten by the global build.
 assert.ok(fs.readFileSync(path.join(root,'index.html'),'utf8').includes('<html lang="ko"'));
});
test('global screen text is English',{timeout:180000},async()=>{
 const {html}=await output(),{audit}=await i18n;
 assert.ok(html.includes('<html lang="en"'));
 for(const text of ['>Add PDF<','Save as PDF','Text recognition','Correct recognition result','Rotate 90° right','Start working on your documents'])assert.ok(html.includes(text),'missing English text '+text);
 const text=audit(html);
 assert.deepEqual(text.keys,[],'Korean screen messages remain');assert.equal(text.stray,0);
 let scripts=0;
 for(const match of html.matchAll(/<script(?![^>]*type="(?:application\/octet-stream|text\/plain)")[^>]*>([\s\S]*?)<\/script>/g)){new vm.Script(match[1]);scripts++;}
 assert.ok(scripts>40);
 new vm.Script(html.match(/<script type="text\/plain" id="ocr-table-worker-source">([\s\S]*?)<\/script>/)[1].split('<\\/script').join('</script'));
});
test('global build has no domestic-only parts: no Hana 2.0 typeface, no Korean notices',{timeout:180000},async()=>{
 const {html,files,outputDirectory}=await output(),{domesticOnlyProblems}=await globalBuild,{HANGUL}=await i18n;
 assert.deepEqual(domesticOnlyProblems(html,files),[]);
 assert.ok(!/hana/i.test(files.join('\n')));
 for(const mark of ['Hana2','하나2','hana-regular','hana-bold','PDFStudioHana','markup-font-hana','hanatrust'])assert.ok(!html.includes(mark),'global page contains '+mark);
 assert.deepEqual(Object.keys(JSON.parse(html.match(/globalThis\.PDFMarkupManifest=(\{.+?\});<\/script>/)[1])).sort(),['markup-font-gothic','markup-font-myeongjo','markup-fontkit']);
 assert.deepEqual([...html.matchAll(/<option value="([^"]+)">[^<]+<\/option>/g)].map(m=>m[1]).filter(value=>/gothic|myeongjo|hana/.test(value)),['gothic','myeongjo']);
 // Worker files are separate assets: their messages are English too.
 for(const file of files.filter(name=>/^ocr\/ppocr-v5\/(?:adapter|engine|worker)-/.test(name)))assert.ok(!HANGUL.test(fs.readFileSync(path.join(outputDirectory,file),'utf8')),'Korean left in '+file);
 const workers=files.filter(name=>name.startsWith('privacy/')).map(name=>zlib.inflateSync(fs.readFileSync(path.join(outputDirectory,name)))).filter(bytes=>bytes.subarray(0,4).toString('latin1')!=='\0asm');
 assert.equal(workers.length,1);
 const worker=workers[0].toString('utf8');
 assert.ok(worker.includes('Could not start the private-data removal engine'));
 // The bundler may write non-ASCII text as \uXXXX escapes; decode them before looking.
 assert.ok(!HANGUL.test(worker.replace(/\\u([0-9a-f]{4})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)))),'Korean left in the privacy worker');
});
test('joined text and page numbers read as English, and the domestic page keeps its own joins',{timeout:180000},async()=>{
 const {html}=await output();
 // Text that follows a value starts with a space; a page number comes after "Page".
 for(const text of [
  "'Gemini')+' is reading text…'","total+' pages applied'","total+' pages converted'","copies.length+' page(s) duplicated'","?' (no text)':''",
  "targets.length+' pages selected':`Page ${pages.indexOf(p)+1}`",
  "`Pages ${savePageRange(pageIndices)} · saved in the current document order`",
  "`Page ${recognizingPage} · ${label}${detail} (${position+1}/${list.length})`",
  "`Page ${idx+1} · ${d.name} · source page ${d.index+1}`"
 ])assert.ok(html.includes(text),'missing '+text);
 // The marks that name a sense are for the build only.
 assert.ok(!html.includes('i18n:')&&!html.includes("' p.'"));
 const domestic=fs.readFileSync(path.join(root,'index.html'),'utf8');
 assert.ok(domestic.includes("(pages.indexOf(p)+1)+'페이지'")&&domestic.includes("savePageRange(pageIndices)+'쪽 · 현재 문서 순서대로 저장'")&&!domestic.includes('i18n:'));
});
test('the check itself fails a page that mixes in domestic-only parts',async()=>{
 const {domesticOnlyProblems}=await globalBuild,clean='<html lang="en"><body><button title="Save">Save</button></body></html>';
 assert.deepEqual(domesticOnlyProblems(clean,['index.html']),[]);
 assert.ok(domesticOnlyProblems(clean.replace('</body>','<script>f={"markup-font-hana-regular":1}</script></body>')).some(p=>/domestic-only/.test(p)));
 assert.ok(domesticOnlyProblems(clean,['markup/abc-Hana2-Regular.ttf.zlib']).some(p=>/domestic-only file/.test(p)));
 assert.ok(domesticOnlyProblems(clean.replace('>Save<','>저장<')).some(p=>/Korean screen message/.test(p)));
 assert.ok(domesticOnlyProblems(clean.replace('lang="en"','lang="ko"')).some(p=>/lang/.test(p)));
});
test('domestic build keeps the Hana 2.0 typeface and its own language list; only the global one adds Vision languages',async()=>{
 const {buildHTML,markupWebAssets,markupWebAssetsFor}=await build;
 const domestic=buildHTML(),global=buildHTML({target:'global'});
 for(const mark of ['markup-font-hana-regular','markup-font-hana-bold','하나2.0 Regular','<html lang="ko"'])assert.ok(domestic.includes(mark),'domestic page lost '+mark);
 assert.deepEqual(Object.keys(markupWebAssetsFor('kr')),Object.keys(markupWebAssets));
 const languages=html=>[...html.match(/<select id="ocrLanguage">([\s\S]*?)<\/select>/)[1].matchAll(/<option value="([^"]+)">([^<]+)</g)].map(m=>[m[1],m[2]]);
 assert.deepEqual(languages(domestic),[['kor+eng','한국어 + 영어'],['eng','영어']]);
 assert.deepEqual(languages(global),[['kor+eng','Korean + English'],['eng','English']]);
 // The Vision-only languages come from a script that only the global page carries.
 const extra=global.match(/<script id="global-ocr-languages">([\s\S]*?)<\/script>/);
 assert.ok(extra&&extra[1].includes("[['ja','Japanese'],['zh-Hant','Chinese (Traditional)'],['zh-Hans','Chinese (Simplified)']]"));
 assert.ok(!domestic.includes('global-ocr-languages')&&!domestic.includes('zh-Hant'));
 assert.throws(()=>buildHTML({target:'jp'}),/Unknown build target/);
});
test('the image-read error is still recognised after translation',async()=>{
 const en=JSON.parse(fs.readFileSync(path.join(root,'src/locales/en.json'),'utf8'));
 assert.match(en['이미지 디코딩 실패'],/decoding/i);
 assert.ok((await build).buildHTML({target:'global'}).includes('/decoding/i.test(m)'));
});
test('global wrangler config targets dist/global and pdf.kokzipper.net apart from the domestic worker',()=>{
 const stripComments=text=>text.replace(/^\s*\/\/.*$/gm,'');
 const domestic=JSON.parse(stripComments(fs.readFileSync(path.join(root,'wrangler.jsonc'),'utf8')));
 const globalRaw=fs.readFileSync(path.join(root,'wrangler.global.jsonc'),'utf8');
 const globalCfg=JSON.parse(stripComments(globalRaw));
 assert.notEqual(globalCfg.name,domestic.name);
 assert.equal(globalCfg.name,'pdf-global');
 assert.equal(globalCfg.main,'server/worker.mjs');
 assert.equal(globalCfg.workers_dev,false);
 assert.equal(globalCfg.preview_urls,false);
 assert.deepEqual(globalCfg.routes,[{pattern:'pdf.kokzipper.net',custom_domain:true}]);
 assert.equal(globalCfg.build?.command,'node scripts/build-global.mjs');
 assert.equal(globalCfg.assets?.directory,'./dist/global');
 assert.notEqual(globalCfg.ratelimits?.[0]?.namespace_id,domestic.ratelimits?.[0]?.namespace_id);
 assert.equal(globalCfg.ratelimits?.some(r=>r.name==='OCR_IP_RATE_LIMIT'),true);
 assert.equal(globalCfg.d1_databases?.[0]?.binding,'OCR_QUOTA_DB');
 assert.equal(globalCfg.vars?.REQUIRE_SAME_ORIGIN,'true');
 assert.equal(globalCfg.vars?.VISION_DAILY_LIMIT,'500');
 assert.equal(globalCfg.vars?.VISION_IP_DAILY_LIMIT,'50');
 assert.ok(!/hanatrust/i.test(globalRaw),'global wrangler config must not reference domestic host');
});
