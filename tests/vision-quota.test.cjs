const test=require('node:test'),assert=require('node:assert/strict');
const mod=import('../server/worker.mjs');

const jpeg=Buffer.from('/9j/AAAAAAAAAAAA','base64');
const fixture=()=>({responses:[{fullTextAnnotation:{text:'hello\n',pages:[{width:100,height:200,blocks:[{paragraphs:[{words:[{symbols:[{text:'h'},{text:'i',property:{detectedBreak:{type:'EOL_SURE_SPACE'}}}],boundingBox:{vertices:[{x:0,y:0},{x:50,y:0},{x:50,y:10},{x:0,y:10}]},confidence:.95}]}]}]}]}}]});

function createFakeD1({fail=false}={}){
  const rows=new Map();
  const pruned=[];
  return {
    rows,
    pruned,
    prepare(sql){
      return {
        bind(...args){
          return {
            async all(){
              if(fail)throw new Error('D1 unavailable');
              if(sql.includes('INSERT INTO ocr_daily_usage')){
                const [bucket,limit]=args;
                const current=rows.get(bucket)||0;
                if(current>=limit)return {results:[]};
                const next=current+1;
                rows.set(bucket,next);
                return {results:[{count:next}]};
              }
              throw new Error('Unexpected SQL: '+sql);
            },
            async run(){
              if(fail)throw new Error('D1 unavailable');
              if(sql.includes('DELETE FROM ocr_daily_usage')){
                const [cutoff]=args;
                pruned.push(cutoff);
                for(const key of [...rows.keys()])if(key<cutoff)rows.delete(key);
                return {success:true};
              }
              throw new Error('Unexpected SQL: '+sql);
            }
          };
        }
      };
    }
  };
}

const makeRequest=(headers={},body=jpeg)=>new Request('https://pdf.kokzipper.net/api/ocr/vision',{
  method:'POST',
  headers:{
    'Content-Type':'image/jpeg',
    'X-OCR-Consent':'true',
    'X-OCR-Language':'en',
    ...headers
  },
  body
});

test('REQUIRE_SAME_ORIGIN blocks missing origin and cross-site POST while allowing browser same-origin POST and GET',async()=>{
  let upstream=0;
  const db=createFakeD1();
  const worker=(await mod).createWorker(async()=>{upstream++;return Response.json(fixture());});
  const env={
    EDITION:'global',
    REQUIRE_SAME_ORIGIN:'true',
    GOOGLE_VISION_API_KEY:'k',
    OCR_RATE_LIMIT:{limit:async()=>({success:true})},
    OCR_QUOTA_DB:db,
    VISION_DAILY_LIMIT:'500'
  };
  // GET without Origin still works
  const getRes=await worker.fetch(new Request('https://pdf.kokzipper.net/api/ocr/vision'),env);
  assert.equal(getRes.status,200);
  // POST without Origin is blocked
  const noOrigin=await worker.fetch(makeRequest(),env);
  assert.equal(noOrigin.status,403);
  assert.equal((await noOrigin.json()).code,'VISION_FORBIDDEN_ORIGIN');
  // POST with cross-site Sec-Fetch-Site is blocked
  const crossSite=await worker.fetch(makeRequest({Origin:'https://pdf.kokzipper.net','Sec-Fetch-Site':'cross-site'}),env);
  assert.equal(crossSite.status,403);
  assert.equal(upstream,0);
  assert.equal(db.rows.size,0);
  // POST with matching Origin and same-origin succeeds
  const ok=await worker.fetch(makeRequest({Origin:'https://pdf.kokzipper.net','Sec-Fetch-Site':'same-origin','CF-Connecting-IP':'203.0.113.10'}),env);
  assert.equal(ok.status,200);
  assert.equal(upstream,1);
});

test('per-IP rate limit blocks bursts before global rate limit, D1, or Google Vision, and hashes the IP',async()=>{
  let upstream=0,globalRateCalls=0;
  const seenKeys=[];
  const db=createFakeD1();
  const worker=(await mod).createWorker(async()=>{upstream++;return Response.json(fixture());});
  const env={
    EDITION:'global',
    GOOGLE_VISION_API_KEY:'k',
    OCR_IP_RATE_LIMIT:{limit:async({key})=>{seenKeys.push(key);return {success:false};}},
    OCR_RATE_LIMIT:{limit:async()=>{globalRateCalls++;return {success:true};}},
    OCR_QUOTA_DB:db,
    VISION_DAILY_LIMIT:'500'
  };
  const r=await worker.fetch(makeRequest({'CF-Connecting-IP':'198.51.100.77'}),env);
  assert.equal(r.status,429);
  const body=await r.json();
  assert.equal(body.code,'VISION_RATE_LIMIT');
  assert.equal(globalRateCalls,0);
  assert.equal(upstream,0);
  assert.equal(db.rows.size,0);
  assert.equal(seenKeys.length,1);
  assert.ok(seenKeys[0].startsWith('pdf-vision-ip:'));
  assert.ok(!seenKeys[0].includes('198.51.100.77'),'raw IP must never be used as a key');
});

test('daily per-IP cap and global cap stop requests atomically without leaking raw IP or draining global quota',async()=>{
  let upstream=0;
  let clock=Date.parse('2026-12-14T23:50:00Z');
  const db=createFakeD1();
  db.rows.set('2026-12-01:global',99);
  const worker=(await mod).createWorker(async()=>{upstream++;return Response.json(fixture());},undefined,()=>clock);
  const env={
    EDITION:'global',
    GOOGLE_VISION_API_KEY:'k',
    OCR_RATE_LIMIT:{limit:async()=>({success:true})},
    OCR_QUOTA_DB:db,
    VISION_DAILY_LIMIT:'3',
    VISION_IP_DAILY_LIMIT:'2'
  };

  // Invalid request does not consume quota
  const bad=await worker.fetch(makeRequest({'X-OCR-Consent':'false','CF-Connecting-IP':'198.51.100.1'}),env);
  assert.equal(bad.status,400);
  assert.equal(db.rows.get('2026-12-14:global'),undefined);

  // IP A uses 2 pages (hits its per-IP cap of 2)
  for(let i=0;i<2;i++){
    const r=await worker.fetch(makeRequest({'CF-Connecting-IP':'198.51.100.1'}),env);
    assert.equal(r.status,200);
  }
  // Old bucket was pruned on first request of the day
  assert.equal(db.rows.has('2026-12-01:global'),false);

  // IP A's 3rd request is blocked by per-IP daily limit and does NOT increment global count (still 2/3)
  const ipBlocked=await worker.fetch(makeRequest({'CF-Connecting-IP':'198.51.100.1'}),env);
  assert.equal(ipBlocked.status,429);
  const ipBody=await ipBlocked.json();
  assert.equal(ipBody.code,'VISION_DAILY_LIMIT');
  assert.match(ipBody.error,/2 pages\/day/);
  assert.equal(Number(ipBlocked.headers.get('retry-after')),600);
  assert.equal(db.rows.get('2026-12-14:global'),2);

  // IP B can still use the 3rd global slot
  const ipBOk=await worker.fetch(makeRequest({'CF-Connecting-IP':'198.51.100.2'}),env);
  assert.equal(ipBOk.status,200);
  assert.equal(db.rows.get('2026-12-14:global'),3);

  // IP B's 2nd request hits the global daily cap (3/3)
  const globalBlocked=await worker.fetch(makeRequest({'CF-Connecting-IP':'198.51.100.2'}),env);
  assert.equal(globalBlocked.status,429);
  const globalBody=await globalBlocked.json();
  assert.equal(globalBody.code,'VISION_DAILY_LIMIT');
  assert.match(globalBody.error,/3 pages\/day/);
  assert.equal(upstream,3);

  // No raw IP appears in any stored bucket key
  for(const key of db.rows.keys()){
    assert.ok(!key.includes('198.51.100.'),'raw IP stored in D1 key: '+key);
  }

  // Next UTC day resets quota automatically
  clock=Date.parse('2026-12-15T00:00:05Z');
  const nextDay=await worker.fetch(makeRequest({'CF-Connecting-IP':'198.51.100.1'}),env);
  assert.equal(nextDay.status,200);
  assert.equal(db.rows.get('2026-12-15:global'),1);
  assert.equal(upstream,4);
});

test('daily quota fails closed when D1 is missing or throws',async()=>{
  let upstream=0;
  const worker=(await mod).createWorker(async()=>{upstream++;return Response.json(fixture());});
  const baseEnv={EDITION:'global',GOOGLE_VISION_API_KEY:'k',OCR_RATE_LIMIT:{limit:async()=>({success:true})},VISION_DAILY_LIMIT:'500'};

  const missingDb=await worker.fetch(makeRequest(),baseEnv);
  assert.equal(missingDb.status,503);
  assert.equal((await missingDb.json()).code,'VISION_QUOTA_UNAVAILABLE');

  const failingDb=await worker.fetch(makeRequest(),{...baseEnv,OCR_QUOTA_DB:createFakeD1({fail:true})});
  assert.equal(failingDb.status,503);
  assert.equal((await failingDb.json()).code,'VISION_QUOTA_UNAVAILABLE');
  assert.equal(upstream,0);
});
