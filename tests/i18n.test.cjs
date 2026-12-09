const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..');
const i18n=import('../scripts/i18n.mjs');
const catalog=import('../scripts/i18n-catalog.mjs');
const json=file=>JSON.parse(fs.readFileSync(path.join(root,file),'utf8'));
let collected;
const messages=async()=>collected??=(await catalog).collectMessages();

test('JS messages are string and template literals; comments and regular expressions are not',async()=>{
 const {extractMessages,translate,audit}=await i18n;
 const source="// 주석은 문구가 아님\nconst a='저장',b=\"닫기\",c=n/2/1;/* 블록 주석 */if(/[가-힣]+/.test(x))toast(`${n}쪽 중 ${done?'완료':`${m}개 남음`}`);return /디코딩/.test(m)?a:b;";
 assert.deepEqual(extractMessages(source,'js'),['저장','닫기','완료','{0}개 남음','{0}쪽 중 {1}']);
 const {text,missing}=translate(source,{'저장':'Save','닫기':'Close','완료':'done','{0}개 남음':'{0} left','{0}쪽 중 {1}':'{1} of {0} pages'},'js');
 assert.deepEqual(missing,[]);
 assert.equal(text,"// 주석은 문구가 아님\nconst a='Save',b=\"Close\",c=n/2/1;/* 블록 주석 */if(/[가-힣]+/.test(x))toast(`${done?'done':`${m} left`} of ${n} pages`);return /디코딩/.test(m)?a:b;");
 new vm.Script('function f(n,x,m,done,toast){'+text+'}');
 const counted=audit(source,'js');assert.equal(counted.stray,0);assert.ok(counted.skipped>0);
});
test('markup inside a JS literal is read as HTML, with placeholders numbered per message',async()=>{
 const {extractMessages,translate}=await i18n;
 const source="el.innerHTML=`<div class=\"row\" title=\"${a} · 원본 ${b}p\"><b>${count}</b>개 선택됨</div><span>${name}</span>`;x='<strong>'+t+'</strong><br>원래 모습 유지';";
 assert.deepEqual(extractMessages(source,'js'),['{0} · 원본 {1}p','개 선택됨','원래 모습 유지']);
 const {text}=translate(source,{'{0} · 원본 {1}p':'{0} · source p.{1}','개 선택됨':' selected','원래 모습 유지':'Keeps the original look'},'js');
 assert.equal(text,"el.innerHTML=`<div class=\"row\" title=\"${a} · source p.${b}\"><b>${count}</b> selected</div><span>${name}</span>`;x='<strong>'+t+'</strong><br>Keeps the original look';");
});
test('HTML messages are text nodes and attribute values; license text and comments are skipped',async()=>{
 const {extractMessages,translate,audit}=await i18n;
 const html='<!-- 한국어 주석 --><button title="인쇄 (Ctrl+P)" onclick="toast(\'인쇄 준비\')">\n  인쇄\n</button><style>.a:after{content:" · 반영 중"}/* 스타일 주석 */</style><pre>라이선스 원문</pre><script type="application/octet-stream">AAAA</script><script>busy(\'처리 중…\');</script>';
 assert.deepEqual(extractMessages(html),['인쇄 (Ctrl+P)','인쇄 준비','인쇄',' · 반영 중','처리 중…']);
 const {text,missing}=translate(html,{'인쇄 (Ctrl+P)':'Print (Ctrl+P)','인쇄':'Print',' · 반영 중':' · applying','처리 중…':'Processing…'});
 assert.deepEqual(missing,['인쇄 준비']);
 assert.ok(text.includes('<button title="Print (Ctrl+P)"')&&text.includes('>\n  Print\n</button>')&&text.includes('content:" · applying"')&&text.includes("busy('Processing…')"));
 assert.ok(text.includes('<pre>라이선스 원문</pre>')&&text.includes('<!-- 한국어 주석 -->'));
 assert.equal(audit(html).stray,0);
});
test('the same source text can be worded by where it is used',async()=>{
 const {translate}=await i18n;
 const html='<button><svg></svg>페이지</button><span><b>3</b>페이지</span><script>label=n+\'페이지\';</script>';
 assert.equal(translate(html,{'페이지':{'':'Pages',suffix:' pages',string:' p.'}}).text,'<button><svg></svg>Pages</button><span><b>3</b> pages</span><script>label=n+\' p.\';</script>');
});
test('Hangul where code is expected is reported instead of silently skipped',async()=>{
 const {audit}=await i18n;
 assert.equal(audit('const 이름=1;','js').stray,2);
});
test('a translation may only use the delimiters and placeholders of its source text',async()=>{
 const {translationProblem}=await i18n;
 assert.equal(translationProblem('{0}쪽 중 {1}','{1} of {0}'),null);
 assert.equal(translationProblem('‘TSV 저장’을 누르세요','Press ‘Save TSV’'),null);
 assert.match(translationProblem('저장','Don\'t save'),/uses "'"/);
 assert.match(translationProblem('저장','<b>Save</b>'),/uses "<"/);
 assert.match(translationProblem('저장','Save & close'),/uses "&"/);
 assert.match(translationProblem('{0}쪽','pages'),/placeholders/);
 assert.match(translationProblem('저장',''),/empty/);
 assert.match(translationProblem('저장',{string:'Save'}),/default/);
 assert.match(translationProblem('저장',{'':'Save',button:'Save'}),/unknown kind/);
});

test('domestic screen text is unchanged: every message of the domestic build is the text recorded in ko.json',async()=>{
 const {domestic}=await messages(),ko=json('src/locales/ko.json');
 assert.ok(domestic.length>1000);
 for(const key of domestic)assert.equal(ko[key],key,'domestic text is not recorded in ko.json: '+key);
 // The committed page shows exactly the recorded text: nothing added, reworded or lost.
 const {extractMessages}=await i18n,{versionKey}=await import('../scripts/build.mjs');
 const version=fs.readFileSync(path.join(root,'VERSION'),'utf8').trim();
 const shipped=extractMessages(fs.readFileSync(path.join(root,'index.html'),'utf8')).map(key=>versionKey(key,version));
 const fromPage=domestic.filter(key=>shipped.includes(key));
 assert.deepEqual(shipped,fromPage);
});
test('ko.json lists every message of both editions and nothing else',async()=>{
 const {koreanCatalog}=await catalog;
 assert.deepEqual(json('src/locales/ko.json'),koreanCatalog(await messages()));
});
test('en.json translates every message of the global edition with valid text',async()=>{
 const {catalogProblems}=await catalog;
 assert.deepEqual(catalogProblems(await messages()),[]);
 const {global,domestic}=await messages(),en=json('src/locales/en.json'),{HANGUL}=await i18n;
 assert.deepEqual(Object.keys(en).sort(),[...global].sort());
 for(const [key,value] of Object.entries(en))for(const text of typeof value==='string'?[value]:Object.values(value))assert.ok(!HANGUL.test(text),'Korean left in the English text for '+key);
 // Domestic-only messages (for example the Hana 2.0 font names) need no translation.
 assert.ok(domestic.some(key=>!Object.hasOwn(en,key)));
});
test('global edition edits must match their source exactly once',async()=>{
 const {globalSource,globalEdits}=await import('../scripts/global-edition.mjs');
 const edits={'src/a.js':[['hana();','']]};
 assert.equal(globalSource('src/a.js','x();hana();y();',edits),'x();y();');
 assert.equal(globalSource('src/other.js','hana();',edits),'hana();');
 assert.throws(()=>globalSource('src/a.js','x();y();',edits),/matched 0 times/);
 assert.throws(()=>globalSource('src/a.js','hana();hana();',edits),/matched 2 times/);
 // The real edits still fit the current sources, and leave the files on disk alone.
 for(const file of Object.keys(globalEdits)){
  const source=fs.readFileSync(path.join(root,file),'utf8');
  assert.notEqual(globalSource(file,source),source,file);
 }
});
