import {build,transform} from 'esbuild';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {deflateSync} from 'node:zlib';
import {createHash} from 'node:crypto';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const domesticOutput=resolve(root,'.deploy');
export const privacyStartFailure='개인정보 삭제 엔진을 시작하지 못했습니다: ';
let assets;
// `outputDirectory` receives privacy/<sha>.zlib. `translateSource(text)` rewrites
// the screen messages of our own worker modules and `message(text)` those of the
// wrapper below. The defaults keep the domestic worker and its hash unchanged.
export async function buildPrivacyAssets({outputDirectory=domesticOutput,translateSource,message=text=>text}={}){
  // Module Workers cannot load blobs from a local HTML's opaque origin.
  // A side-effect entry and async wrapper retain MuPDF's async initialization
  // in a classic Worker, using only verified, transferred WASM bytes.
  const result=await build({
    stdin:{contents:"import './src/privacy-native-worker.js';",resolveDir:root},
    bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',minify:true,
    define:{process:'undefined','import.meta.url':'""'},
    plugins:[{name:'privacy-browser-only',setup(b){
      b.onResolve({filter:/^(?:module|node:fs)$/},args=>({path:args.path,namespace:'no-node'}));
      b.onLoad({filter:/.*/,namespace:'no-node'},()=>({contents:'export function createRequire(){throw Error("Node runtime unavailable");}'}));
      if(translateSource)b.onLoad({filter:/[\\/]src[\\/][^\\/]+\.m?js$/},args=>({contents:translateSource(readFileSync(args.path,'utf8')),loader:'js'}));
    }}]
  });
  const worker=await transform(`(async()=>{
    const init=await new Promise(resolve=>self.onmessage=({data})=>resolve(data));
    globalThis.$libmupdf_wasm_Module={wasmBinary:init.wasm,locateFile:()=>''};
    ${result.outputFiles[0].text}
  })().catch(error=>self.postMessage({error:'${message(privacyStartFailure)}'+(error?.message||String(error))}));`,{format:'iife',target:'es2022',minify:true});
  const built={};mkdirSync(resolve(outputDirectory,'privacy'),{recursive:true});
  for(const [name,bytes]of [['worker',Buffer.from(worker.code)],['wasm',readFileSync(resolve(root,'node_modules/mupdf/dist/mupdf-wasm.wasm'))]]){
    const packed=deflateSync(bytes,{level:9}),sha=createHash('sha256').update(packed).digest('hex'),url='/privacy/'+sha+'.zlib';
    built[name]={url,sha256:sha,bytes:packed.length,packed};writeFileSync(resolve(outputDirectory,url.slice(1)),packed);
  }
  // Only the domestic call feeds privacyHTML by default; other targets pass their own assets.
  if(outputDirectory===domesticOutput)assets=built;
  return built;
}
export function privacyHTML(standalone,from=assets){
  if(!from)throw Error('Build privacy assets before HTML');
  const manifest=Object.fromEntries(Object.entries(from).map(([k,v])=>[k,{url:v.url,sha256:v.sha256,bytes:v.bytes}]));
  return '<script>globalThis.PDFPrivacyAssets='+JSON.stringify(manifest)+'</script>\n'+(standalone?Object.entries(from).map(([k,v])=>'<script type="application/octet-stream" id="privacy-'+k+'">'+v.packed.toString('base64')+'</script>').join('\n'):'');
}
