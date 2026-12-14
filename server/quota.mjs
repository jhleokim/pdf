// Privacy-preserving abuse protection for cloud OCR endpoints.
// Never stores raw client IP addresses: IP buckets use a daily-salted SHA-256 prefix.
const UPSERT_SQL=
  'INSERT INTO ocr_daily_usage (bucket, count) VALUES (?1, 1) '+
  'ON CONFLICT(bucket) DO UPDATE SET count = count + 1 WHERE count < ?2 RETURNING count';
const PRUNE_SQL='DELETE FROM ocr_daily_usage WHERE bucket < ?1';

function parsePositiveInt(value){
  if(value===undefined||value===null||value==='')return 0;
  const n=Number(value);
  return Number.isSafeInteger(n)&&n>0?n:NaN;
}

function utcDay(ms){
  return new Date(ms).toISOString().slice(0,10);
}

function secondsUntilNextUtcDay(ms){
  const nextDay=Date.UTC(
    new Date(ms).getUTCFullYear(),
    new Date(ms).getUTCMonth(),
    new Date(ms).getUTCDate()+1
  );
  return Math.max(60,Math.ceil((nextDay-ms)/1000));
}

export async function clientIpHash(request,day){
  const raw=(request.headers.get('cf-connecting-ip')||'unknown').trim();
  const data=new TextEncoder().encode(day+':'+raw);
  const digest=await crypto.subtle.digest('SHA-256',data);
  let hex='';
  const bytes=new Uint8Array(digest);
  for(let i=0;i<12;i++)hex+=bytes[i].toString(16).padStart(2,'0');
  return hex;
}

export function checkOrigin(request,url,env,RequestError){
  const isGlobal=env?.EDITION==='global';
  const origin=request.headers.get('origin');
  if(origin&&origin!==url.origin){
    throw new RequestError(403,isGlobal?'Origin is not allowed.':'허용되지 않은 요청 출처입니다.','VISION_FORBIDDEN_ORIGIN');
  }
  if(env?.REQUIRE_SAME_ORIGIN==='true'&&request.method==='POST'){
    if(origin!==url.origin){
      throw new RequestError(403,isGlobal?'Same-origin browser request is required.':'허용되지 않은 요청 출처입니다.','VISION_FORBIDDEN_ORIGIN');
    }
    const fetchSite=request.headers.get('sec-fetch-site');
    if(fetchSite&&fetchSite!=='same-origin'){
      throw new RequestError(403,isGlobal?'Cross-site requests are not allowed.':'허용되지 않은 요청 출처입니다.','VISION_FORBIDDEN_ORIGIN');
    }
  }
}

export async function enforceIpRateLimit(request,env,now,RequestError){
  if(!env?.OCR_IP_RATE_LIMIT)return null;
  const isGlobal=env?.EDITION==='global';
  const day=utcDay(now());
  const ipHash=await clientIpHash(request,day);
  const {success}=await env.OCR_IP_RATE_LIMIT.limit({key:'pdf-vision-ip:'+ipHash});
  if(!success){
    throw new RequestError(429,isGlobal?'Too many OCR requests from your connection. Please wait a minute and try again.':'요청이 너무 많습니다. 1분 뒤 다시 시도하세요.','VISION_RATE_LIMIT',60);
  }
  return {day,ipHash};
}

export async function enforceDailyQuota(request,env,now,RequestError,ipContext=null){
  const isGlobal=env?.EDITION==='global';
  const globalLimit=parsePositiveInt(env?.VISION_DAILY_LIMIT);
  const ipLimit=parsePositiveInt(env?.VISION_IP_DAILY_LIMIT);
  if(Number.isNaN(globalLimit)||Number.isNaN(ipLimit)){
    throw new RequestError(503,isGlobal?'Cloud OCR quota configuration is invalid.':'클라우드 OCR 한도 설정을 확인해 주세요.','VISION_QUOTA_UNAVAILABLE');
  }
  if(!globalLimit&&!ipLimit)return;
  if(!env?.OCR_QUOTA_DB){
    throw new RequestError(503,isGlobal?'Cloud OCR quota storage is not configured.':'클라우드 OCR 한도 저장소가 설정되지 않았습니다.','VISION_QUOTA_UNAVAILABLE');
  }

  const ms=now();
  const day=ipContext?.day||utcDay(ms);
  const retryAfter=secondsUntilNextUtcDay(ms);
  const consume=async(bucket,limit)=>{
    let result;
    try{
      result=await env.OCR_QUOTA_DB.prepare(UPSERT_SQL).bind(bucket,limit).all();
    }catch(_){
      throw new RequestError(503,isGlobal?'Cloud OCR quota service is temporarily unavailable. Please use Local OCR or try again shortly.':'클라우드 OCR 사용량 확인에 실패했습니다. 잠시 후 다시 시도하거나 로컬 OCR을 이용해 주세요.','VISION_QUOTA_UNAVAILABLE');
    }
    const count=result?.results?.[0]?.count;
    return Number.isSafeInteger(count)?count:null;
  };

  // Check per-IP daily cap before global daily cap so a saturated IP cannot drain the shared daily pool.
  if(ipLimit>0){
    const ipHash=ipContext?.ipHash||await clientIpHash(request,day);
    const ipCount=await consume(day+':ip:'+ipHash,ipLimit);
    if(ipCount===null){
      throw new RequestError(429,isGlobal?`Daily per-user cloud OCR limit reached (${ipLimit} pages/day). Try again after UTC midnight or use Local OCR.`:`오늘의 사용자별 클라우드 OCR 한도(${ipLimit}페이지)에 도달했습니다. 내일(UTC 기준) 다시 시도하거나 로컬 OCR을 이용해 주세요.`,'VISION_DAILY_LIMIT',retryAfter);
    }
  }

  if(globalLimit>0){
    const globalCount=await consume(day+':global',globalLimit);
    if(globalCount===null){
      throw new RequestError(429,isGlobal?`Daily cloud OCR limit reached (${globalLimit} pages/day). Try again after UTC midnight or use Local OCR.`:`오늘의 전체 클라우드 OCR 한도(${globalLimit}페이지)에 도달했습니다. 내일(UTC 기준) 다시 시도하거나 로컬 OCR을 이용해 주세요.`,'VISION_DAILY_LIMIT',retryAfter);
    }
    if(globalCount===1){
      const cutoff=utcDay(ms-7*86400000)+':';
      void env.OCR_QUOTA_DB.prepare(PRUNE_SQL).bind(cutoff).run().catch(()=>{});
    }
  }
}
