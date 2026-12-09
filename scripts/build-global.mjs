// Builds the global (English) edition into dist/global from the same sources as
// the domestic edition. The domestic outputs (index.html, .deploy/) are untouched.
import {writeFileSync,mkdirSync,copyFileSync,rmSync,readdirSync} from 'node:fs';
import {resolve,dirname,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildHTML,tesseractWebAssets,markupWebAssetsFor} from './build.mjs';
import {buildPrivacyAssets} from './build-privacy.mjs';
import {buildPPOCRV5Assets} from './build-ppocr-v5.mjs';
import {deployHeaders} from './finalize-deploy.mjs';
import {audit,loadCatalog,translate} from './i18n.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export const globalOutput=resolve(root,'dist/global');
export const GLOBAL_LOCALE='en';

// Parts that belong to the domestic edition only: the Hana 2.0 company typeface
// (free for Korean commercial use, not for redistribution in other products) and
// the domestic service address.
const domesticOnlyMarks=[/Hana2/i,/하나2/,/hana-(?:regular|bold)/i,/PDFStudioHana/,/markup-font-hana/,/hanatrust/i];

/** Lists what must not ship in the global edition. `files` are output paths. */
export function domesticOnlyProblems(html,files=[]){
  const problems=[];
  for(const mark of domesticOnlyMarks){
    const found=html.match(mark);if(found)problems.push('index.html contains domestic-only '+JSON.stringify(found[0]));
    for(const file of files)if(mark.test(file))problems.push('domestic-only file '+file);
  }
  if(!/<html lang="en"/.test(html))problems.push('index.html is not marked lang="en"');
  const text=audit(html);
  if(text.keys.length)problems.push(text.keys.length+' Korean screen message(s) remain, e.g. '+JSON.stringify(text.keys[0]));
  if(text.stray)problems.push(text.stray+' Korean character(s) sit outside any message or comment');
  return problems;
}
function listFiles(directory){
  const files=[];
  (function visit(folder){
    for(const entry of readdirSync(folder,{withFileTypes:true})){
      const path=resolve(folder,entry.name);
      if(entry.isDirectory())visit(path);else files.push(relative(directory,path).split(sep).join('/'));
    }
  })(directory);
  return files.sort();
}

export async function buildGlobal({outputDirectory=globalOutput}={}){
  const catalog=loadCatalog(GLOBAL_LOCALE);
  // Worker files are separate assets, so their messages are translated before hashing.
  const translateSource=source=>{
    const result=translate(source,catalog,'js');
    if(result.missing.length)throw new Error('Missing '+GLOBAL_LOCALE+' screen text in a worker file: '+JSON.stringify(result.missing[0]));
    if(result.glued.length)throw new Error(GLOBAL_LOCALE+' screen text in a worker file would run into the text next to it: '+result.glued[0]);
    return result.text;
  };
  const message=key=>{if(!Object.hasOwn(catalog,key))throw new Error('Missing '+GLOBAL_LOCALE+' screen text: '+JSON.stringify(key));return catalog[key];};
  // Start from an empty folder so an earlier build can never leave a stale or domestic file behind.
  rmSync(outputDirectory,{recursive:true,force:true});mkdirSync(outputDirectory,{recursive:true});
  const paddleDirectory=resolve(outputDirectory,'ocr/ppocr-v5');
  await buildPPOCRV5Assets({outputDirectory:paddleDirectory,translateSource});
  const privacyAssets=await buildPrivacyAssets({outputDirectory,translateSource,message});
  const html=buildHTML({target:'global',locale:GLOBAL_LOCALE,privacyAssets,paddleDirectory});
  writeFileSync(resolve(outputDirectory,'index.html'),html,'utf8');
  for(const [folder,assets] of [['vendor/ocr',tesseractWebAssets],['vendor/markup',markupWebAssetsFor('global')]]){
    for(const asset of Object.values(assets)){
      const target=resolve(outputDirectory,asset.url.slice(1));
      mkdirSync(dirname(target),{recursive:true});copyFileSync(resolve(root,folder,asset.file),target);
    }
  }
  writeFileSync(resolve(outputDirectory,'_headers'),deployHeaders);
  const files=listFiles(outputDirectory);
  const problems=domesticOnlyProblems(html,files);
  if(problems.length)throw new Error('Global build check failed:\n  '+problems.join('\n  '));
  return {outputDirectory,html,files};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {html,files}=await buildGlobal();
  console.log('Built global edition in dist/global: index.html '+(Buffer.byteLength(html)/1048576).toFixed(2)+' MiB, '+files.length+' files, screen text "'+GLOBAL_LOCALE+'".');
}
