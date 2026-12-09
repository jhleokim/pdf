// Collects every screen message of both editions and keeps src/locales in step.
//   node scripts/i18n-catalog.mjs          report what is missing or stale
//   node scripts/i18n-catalog.mjs --write  also rewrite src/locales/ko.json from the code
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildHTML,versionKey} from './build.mjs';
import {privacyStartFailure} from './build-privacy.mjs';
import {extractUses,loadCatalog,localeFile,translationProblem,variantFor} from './i18n.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
// Worker files are separate assets; their messages reach the screen as errors and progress text.
export const runtimeSources=['src/ppocr-v5/adapter.js','src/ppocr-v5/engine.js','src/ppocr-v5/worker.js','src/privacy-native-worker.js','src/privacy-content.mjs','src/compression-placement.mjs'];

/** Returns the ordered messages of the domestic edition and of the global edition
 * before translation, and `uses`: each way the global edition uses a message
 * ({key, kind, context}). Call after `npm run build` so the OCR manifest exists. */
export function collectMessages(){
  const version=readFileSync(resolve(root,'VERSION'),'utf8').trim();
  const fromHTML=html=>extractUses(html).map(use=>({...use,key:versionKey(use.key,version)}));
  const runtime=[...runtimeSources.flatMap(file=>extractUses(readFileSync(resolve(root,file),'utf8'),'js')),{key:privacyStartFailure,kind:'string'}];
  const keys=uses=>[...new Set(uses.map(use=>use.key))];
  const uses=[...fromHTML(buildHTML({target:'global',locale:'ko'})),...runtime];
  return {domestic:keys([...fromHTML(buildHTML()),...runtime]),global:keys(uses),uses};
}
/** The Korean catalog: every message of either edition, keyed by itself. */
export function koreanCatalog({domestic,global}=collectMessages()){
  return Object.fromEntries([...new Set([...domestic,...global])].map(key=>[key,key]));
}
/** Problems that would make the global build fail or ship wrong text. */
export function catalogProblems(messages=collectMessages(),ko=loadCatalog('ko'),en=loadCatalog('en')){
  const problems=[],expected=koreanCatalog(messages);
  for(const key of Object.keys(expected))if(ko[key]!==key)problems.push('ko.json lacks the current text: '+JSON.stringify(key));
  for(const key of Object.keys(ko))if(!Object.hasOwn(expected,key))problems.push('ko.json has text the code no longer shows: '+JSON.stringify(key));
  const needed=new Set(messages.global);
  for(const key of needed){
    if(!Object.hasOwn(en,key))problems.push('en.json lacks: '+JSON.stringify(key));
    else{const problem=translationProblem(key,en[key]);if(problem)problems.push('en.json '+JSON.stringify(key)+': '+problem);}
  }
  for(const key of Object.keys(en))if(!needed.has(key))problems.push('en.json has text the global edition no longer shows: '+JSON.stringify(key));
  // Every use must find its variant, and every variant must be used: a variant that
  // nothing takes is wording a translator believes is on screen but is not.
  const taken=new Set();
  for(const use of messages.uses||[]){
    if(!Object.hasOwn(en,use.key))continue;
    const variant=variantFor(en[use.key],use);
    if(variant===undefined)problems.push('en.json '+JSON.stringify(use.key)+' lacks '+(use.context===undefined?'a default "" or '+JSON.stringify(use.kind)+' entry':JSON.stringify('@'+use.context)+' for the literal marked /*i18n:'+use.context+'*/'));
    else taken.add(JSON.stringify([use.key,variant]));
  }
  if(messages.uses)for(const [key,value] of Object.entries(en)){
    if(!value||typeof value!=='object'||!needed.has(key))continue;
    for(const variant of Object.keys(value))if(!taken.has(JSON.stringify([key,variant])))problems.push('en.json '+JSON.stringify(key)+': variant '+JSON.stringify(variant)+' is used nowhere');
  }
  return problems;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const messages=collectMessages();
  if(process.argv.includes('--write')){
    writeFileSync(localeFile('ko'),JSON.stringify(koreanCatalog(messages),null,1)+'\n');
    console.log('Wrote src/locales/ko.json ('+Object.keys(koreanCatalog(messages)).length+' messages).');
  }
  let en={};try{en=loadCatalog('en');}catch(_){ /* first run */ }
  const problems=catalogProblems(messages,loadCatalog('ko'),en);
  console.log('Domestic edition '+messages.domestic.length+' messages, global edition '+messages.global.length+'.');
  if(problems.length){console.error(problems.join('\n'));console.error(problems.length+' problem(s).');process.exitCode=1;}
  else console.log('src/locales/ko.json and en.json match the code.');
}
