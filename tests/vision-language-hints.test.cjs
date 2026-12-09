const test=require('node:test'),assert=require('node:assert/strict');
const mod=import('../server/worker.mjs');
const image='/9j/AAAAAAAAAAAA';
const env={GOOGLE_VISION_API_KEY:'test-vision-key',OCR_RATE_LIMIT:{limit:async()=>({success:true})}};
const word={symbols:[{text:'本'}],boundingBox:{vertices:[{}, {x:50}, {x:50,y:10},{y:10}]},confidence:.9};
const fixture=()=>({responses:[{fullTextAnnotation:{text:'本\n',pages:[{width:100,height:200,blocks:[{paragraphs:[{words:[structuredClone(word)]}]}]}]}}]});
const jsonRequest=language=>new Request('https://pdf.test/api/ocr/vision',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consent:true,language,mimeType:'image/jpeg',image})});
const binaryRequest=language=>new Request('https://pdf.test/api/ocr/vision',{method:'POST',headers:{'Content-Type':'image/jpeg','X-OCR-Consent':'true',...(language===undefined?{}:{'X-OCR-Language':language})},body:Buffer.from(image,'base64')});
async function hintsFor(request){
 let sent=null;const worker=(await mod).createWorker(async(url,init)=>{sent=init;return Response.json(fixture());});
 const response=await worker.fetch(request,env);await response.arrayBuffer();
 return {status:response.status,hints:sent&&JSON.parse(sent.body).requests[0].imageContext.languageHints,sent};
}

test('domestic languages keep their Vision hints on both transports',async()=>{
 for(const request of [jsonRequest,binaryRequest]){
  assert.deepEqual(await hintsFor(request('kor+eng')).then(r=>[r.status,r.hints]),[200,['ko','en']]);
  assert.deepEqual(await hintsFor(request('eng')).then(r=>[r.status,r.hints]),[200,['en']]);
 }
});
test('Japanese, Traditional and Simplified Chinese and English can be given as Vision language hints',async()=>{
 for(const request of [jsonRequest,binaryRequest])for(const [language,expected] of [['ja',['ja']],['zh-Hant',['zh-Hant']],['zh-Hans',['zh-Hans']],['en',['en']]]){
  const {status,hints,sent}=await hintsFor(request(language));
  assert.equal(status,200,language);assert.deepEqual(hints,expected);
  const payload=JSON.parse(sent.body);
  assert.deepEqual(payload.requests[0].features,[{type:'DOCUMENT_TEXT_DETECTION',model:'builtin/latest'}]);assert.equal(payload.requests[0].image.content,image);
 }
});
test('an unknown or malformed language never reaches Google',async()=>{
 for(const language of ['fr','zh','ja,en','["ja"]','JA','toString','__proto__','',undefined,'kor'])for(const request of [jsonRequest,binaryRequest]){
  const {status,sent}=await hintsFor(request(language));
  assert.equal(status,400,String(language));assert.equal(sent,null);
 }
 for(const language of [null,7,['ja'],{code:'ja'}]){
  const {status,sent}=await hintsFor(jsonRequest(language));
  assert.equal(status,400);assert.equal(sent,null);
 }
});
test('a new hint does not loosen the other request checks',async()=>{
 const worker=(await mod).createWorker(async()=>{throw Error('unexpected upload');});
 const post=body=>worker.fetch(new Request('https://pdf.test/api/ocr/vision',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),env);
 assert.equal((await post({consent:false,language:'ja',mimeType:'image/jpeg',image})).status,400);
 assert.equal((await post({consent:true,language:'ja',mimeType:'image/png',image})).status,400);
 assert.equal((await post({consent:true,language:'zh-Hant',mimeType:'image/jpeg',image:'not-a-jpeg'})).status,400);
 assert.equal((await worker.fetch(new Request('https://pdf.test/api/ocr/vision',{method:'POST',headers:{'Content-Type':'image/jpeg','X-OCR-Language':'ja'},body:Buffer.from(image,'base64')}),env)).status,400);
 assert.equal((await worker.fetch(jsonRequest('ja'),{OCR_RATE_LIMIT:env.OCR_RATE_LIMIT})).status,503);
 // The Gemini route shares the validator and still accepts the domestic languages only.
 const gemini=await worker.fetch(new Request('https://pdf.test/api/ocr/gemini',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consent:true,language:'ja',mimeType:'image/jpeg',image})}),{GEMINI_API_KEY:'k',OCR_RATE_LIMIT:env.OCR_RATE_LIMIT});
 assert.equal(gemini.status,400);
});
