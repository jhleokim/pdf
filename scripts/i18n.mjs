// Build-time screen-text catalog. Korean stays the source language inside the
// code, so the domestic build is byte-for-byte unchanged. This module finds
// every screen message in built HTML/JS and swaps it for another language.
//
// A message is one of:
//   - an HTML text node or attribute value,
//   - a JS string literal ('…' or "…"),
//   - a JS template literal, with each ${…} written as {0}, {1}, … in the key,
//   - a CSS string.
// A JS string that holds markup is read as HTML, so its tags stay out of the
// catalog. Comments, regular expressions and license texts are not messages.
//
// Two things a word-for-word catalog cannot express are handled here as well:
//   - Sense. The same source text can mean different things ('3페이지' is page 3 in
//     one place and 3 pages in another). A comment /*i18n:name*/ right before a JS
//     literal names the sense used there, and the catalog answers it with "@name".
//   - Joins. Korean glues a counter or a particle to the value before it
//     (total+'페이지 반영'); other languages need a space there. translate() reports
//     every translation that would touch its neighbour without one: see "Glued text".
import {readFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export const HANGUL=/[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/;
const HANGUL_ALL=new RegExp(HANGUL.source,'g');
export const countHangul=text=>(text.match(HANGUL_ALL)||[]).length;
export const localeFile=locale=>resolve(root,'src/locales',locale+'.json');
export function loadCatalog(locale){return JSON.parse(readFileSync(localeFile(locale),'utf8'));}

const regexKeywords=new Set(['return','typeof','instanceof','in','of','new','delete','void','throw','case','do','else','yield','await']);
const identifierStart=/[A-Za-z_$]/,identifierPart=/[\w$]/;
const markup=/<\/?[A-Za-z][^<>]*>/;
const contextMark=/^\/\*\s*i18n:\s*([A-Za-z0-9][A-Za-z0-9 _-]*?)\s*\*\/$/;

// ── Glued text ──────────────────────────────────────────────────────────────
// A translated message is "glued" when it meets the text next to it without a
// separator: 'Google Vision'+'Reading…', total+'Applying pages', label+'(no text)'.
// A value whose text is not known while building (a variable, a call) is taken to
// be a word or a number. A unit may follow a number directly: 300dpi, 12s.
const edgeText=text=>text.replace(/\\[nrt]/g,' ').replace(/\\(.)/g,'$1');
const wordChar=/[\p{L}\p{N}]/u;
const unit=/^(?:dpi|px|pt|mm|cm|ms|[KMG]i?B|[smhx])(?![\p{L}\p{N}])/u;
/** True when `text` needs a separator before it. */
export const startsGlued=text=>{const t=edgeText(text);return t!==''&&(wordChar.test(t[0])||'([{'.includes(t[0]))&&!unit.test(t);};
/** True when `text` needs a separator after it. */
export const endsGlued=text=>{const t=edgeText(text);return t!==''&&(wordChar.test(t.at(-1))||')]},;:!?'.includes(t.at(-1)));};
const near=(s,from,to)=>s.slice(Math.max(0,from-40),Math.min(s.length,to+30)).replace(/\s+/g,' ').trim();
// A part is {text,key}: the text a literal ends up with, and its catalog key when
// it is a translated message. `left` stands right before `right`. Each side is a
// list of parts (any of them may be the neighbour), null for a value known only at
// run time, or undefined when nothing is joined there.
function checkJoin(left,right,io,where){
  if(!io.glued||left===undefined||right===undefined)return;
  const report=(part,side)=>io.glued({key:part.key,text:part.whole??part.text,side,near:where});
  if(left===null&&right===null)return;
  if(left===null){for(const part of right)if(part.key!==undefined&&startsGlued(part.text))report(part,'before');return;}
  if(right===null){for(const part of left)if(part.key!==undefined&&endsGlued(part.text))report(part,'after');return;}
  for(const a of left)for(const b of right){
    if(a.key===undefined&&b.key===undefined)continue;
    if(endsGlued(a.text)&&startsGlued(b.text)){if(b.key!==undefined)report(b,'before');else report(a,'after');}
  }
}

// A walk calls `message({kind,key})` for each screen message; a returned string
// replaces it. `skipped(text)` receives text that is deliberately not a message.
// Hangul that reaches neither callback sits where code is expected: see audit().

// A template message numbers its placeholders by first appearance, so text that is
// only part of a larger template does not change when other expressions move.
function localMessage(raw,kind,io,context){
  const order=[];
  const key=raw.replace(/\{(\d+)\}/g,(_,n)=>{if(!order.includes(n))order.push(n);return '{'+order.indexOf(n)+'}';});
  const next=io.message(context===undefined?{kind,key}:{kind,key,context});
  return next===undefined?undefined:next.replace(/\{(\d+)\}/g,(_,n)=>'{'+order[Number(n)]+'}');
}
// Text taken from a JS literal: markup is walked as HTML, anything else is one message.
function literal(raw,kind,io,context){
  if(markup.test(raw))return walkHTML(raw,{message:part=>localMessage(part.key,part.kind,io,context),skipped:io.skipped,glued:io.glued});
  return localMessage(raw,kind,io,context);
}

// Scans JavaScript from `i`. With `stopAtBrace`, stops at the "}" that closes a
// template expression. Returns [rewritten text, index where scanning stopped, edges];
// `edges` lists the literals a template expression can start and end with.
function scanJS(s,i,stopAtBrace,io){
  let out='',copied=i,depth=0;
  // The last significant token decides whether "/" divides or opens a regex.
  let previous='';
  // For "Glued text": `last` is the last token, `operand` what the operand just read
  // can end with (a list of parts, null when only known at run time, undefined when
  // not followed up), and `plusLeft` the operand before the last "+".
  let last='',operand,plusLeft,mark=null;
  const groups=[],edges={left:[],right:[]};
  const startsValue=()=>last==='('||last==='?'||last===':'||last==='||'||last==='??'||last==='&&';
  const skipSpace=k=>{while(k<s.length&&(s[k]===' '||s[k]==='\n'||s[k]==='\r'||s[k]==='\t'))k++;return k;};
  // When "+" follows at k: {deferred} tells whether the next operand checks the join itself.
  const plusAfter=k=>{
    k=skipSpace(k);if(s[k]!=='+'||s[k+1]==='+'||s[k+1]==='=')return null;
    const c=s[skipSpace(k+1)];return {deferred:c==='\''||c==='"'||c==='`'||c==='('};
  };
  const takeContext=at=>{const name=mark&&skipSpace(mark.end)===at?mark.name:undefined;mark=null;return name;};
  while(i<s.length){
    const c=s[i],d=s[i+1];
    if(c==='/'&&(d==='/'||d==='*')){
      let end=d==='/'?s.indexOf('\n',i):s.indexOf('*/',i+2);
      end=end<0?s.length:d==='/'?end:end+2;
      const named=d==='*'&&contextMark.exec(s.slice(i,end));
      // A sense mark is an instruction to this tool, so it does not stay in the output.
      if(named){mark={name:named[1],end};out+=s.slice(copied,i);copied=end;}
      else io.skipped?.(s.slice(i,end));
      i=end;continue;
    }
    if(c==='\''||c==='"'){
      let j=i+1;while(j<s.length&&s[j]!==c&&s[j]!=='\n'){if(s[j]==='\\')j++;j++;}
      const raw=s.slice(i+1,j),context=takeContext(i);
      let text=raw,key;
      if(HANGUL.test(raw)){
        const next=literal(raw,'string',io,context);
        if(next!==undefined){if(next!==raw){out+=s.slice(copied,i+1)+next;copied=j;}text=next;key=raw;}
      }
      // Markup is not prose: its tags decide what touches what.
      const parts=markup.test(raw)?undefined:[{text,key}];
      if(parts&&io.glued){
        const group=groups.at(-1);
        if(last==='+')checkJoin(plusLeft,parts,io,near(s,i,j));
        else if(last==='+=')checkJoin(null,parts,io,near(s,i,j));
        else if(group){if(group.joined&&startsValue())checkJoin(group.left,parts,io,near(s,i,j));}
        else if(stopAtBrace&&(last===''||startsValue()))edges.left.push(parts[0]);
        const plus=plusAfter(j+1),after=s[skipSpace(j+1)];
        if(plus){if(!plus.deferred)checkJoin(parts,null,io,near(s,i,j));}
        else if(group){if(group.type==='('&&!group.call&&(after===':'||after===')'))group.pending.push(parts[0]);}
        else if(stopAtBrace&&(after===':'||after==='}'))edges.right.push(parts[0]);
      }
      i=j+1;previous='value';last='str';operand=parts;continue;
    }
    if(c==='`'){
      const [text,end]=scanTemplate(s,i,io,takeContext(i));
      out+=s.slice(copied,i)+text;copied=i=end;previous='value';last='tpl';operand=undefined;continue;
    }
    if(c==='/'){
      if(previous!=='value'){
        let j=i+1,inClass=false,closed=false;
        for(;j<s.length&&s[j]!=='\n';j++){
          if(s[j]==='\\'){j++;continue;}
          if(s[j]==='[')inClass=true;else if(s[j]===']')inClass=false;
          else if(s[j]==='/'&&!inClass){closed=true;break;}
        }
        if(closed){j++;while(j<s.length&&/[a-z]/i.test(s[j]))j++;io.skipped?.(s.slice(i,j));i=j;previous='value';last='regex';operand=null;continue;}
      }
      i++;previous='operator';last='/';operand=undefined;continue;
    }
    if(identifierStart.test(c)){
      let j=i+1;while(j<s.length&&identifierPart.test(s[j]))j++;
      previous=regexKeywords.has(s.slice(i,j))?'keyword':'value';i=j;last='id';operand=null;continue;
    }
    if(c>='0'&&c<='9'){let j=i+1;while(j<s.length&&/[\w.]/.test(s[j]))j++;i=j;previous='value';last='num';operand=null;continue;}
    if(c===' '||c==='\n'||c==='\r'||c==='\t'){i++;continue;}
    if(c==='{'){depth++;groups.push({type:'{'});i++;previous='operator';last='{';operand=undefined;continue;}
    if(c==='}'){
      if(stopAtBrace&&depth===0)break;
      depth--;if(groups.at(-1)?.type==='{')groups.pop();
      i++;previous='operator';last='}';operand=undefined;continue;
    }
    if(c==='('||c==='['){
      // "(" after a value calls it; any other "(" groups an expression, whose ends
      // can meet what stands outside the brackets.
      const group={type:c,call:previous==='value',pending:[],start:i},outer=groups.at(-1);
      if(c==='('&&!group.call){
        if(last==='+'){group.joined=true;group.left=plusLeft;}
        else if(last==='+='){group.joined=true;group.left=null;}
        else if(outer?.joined&&startsValue()){group.joined=true;group.left=outer.left;}
      }
      groups.push(group);i++;previous='operator';last=c;operand=undefined;continue;
    }
    if(c===')'||c===']'){
      const group=groups.at(-1);operand=null;
      if(group?.type===(c===')'?'(':'[')){
        groups.pop();
        if(c===')'&&!group.call&&group.pending.length){
          const plus=plusAfter(i+1);
          if(plus&&!plus.deferred)checkJoin(group.pending,null,io,near(s,group.start,i));
          operand=group.pending;
        }
      }
      i++;previous='value';last=c;continue;
    }
    const two=c+(d||'');
    const token=two==='+='||two==='++'||two==='--'||two==='||'||two==='??'||two==='&&'||two==='=>'||two==='?.'&&!/\d/.test(s[i+2]||'')?two:c;
    if(token==='+')plusLeft=operand;
    i+=token.length;previous='operator';last=token;operand=undefined;
  }
  return [out+s.slice(copied,i),i,edges];
}
// Checks the text of a template against the values it holds. `pieces` is static text
// and expression numbers by turns; `message` is the template itself when translated.
function checkTemplate(pieces,edgesOf,message,io,where){
  if(!io.glued)return;
  const own=text=>[message?{text,key:message.key,whole:message.text}:{text}];
  const some=list=>{const filled=(list||[]).filter(part=>part.text!=='');return filled.length?filled:null;};
  for(let p=1;p<pieces.length;p+=2){
    const edges=edgesOf[Number(pieces[p])];if(!edges)continue;
    const before=pieces[p-1],after=pieces[p+1];
    if(before!=='')checkJoin(own(before),some(edges.left),io,where);
    else if(p>1)checkJoin(some(edgesOf[Number(pieces[p-2])]?.right),some(edges.left),io,where);
    if(after!=='')checkJoin(some(edges.right),own(after),io,where);
  }
}
// `start` is the opening backtick. Returns [literal text, index after the closing backtick].
function scanTemplate(s,start,io,context){
  const quasis=[],expressions=[],edgesOf=[];let i=start+1,quasi=i;
  while(i<s.length&&s[i]!=='`'){
    if(s[i]==='\\'){i+=2;continue;}
    if(s[i]==='$'&&s[i+1]==='{'){
      quasis.push(s.slice(quasi,i));
      const [text,end,edges]=scanJS(s,i+2,true,io);
      expressions.push(text);edgesOf.push(edges);i=end+1;quasi=i;continue;
    }
    i++;
  }
  quasis.push(s.slice(quasi,i));
  let body;
  if(quasis.some(text=>HANGUL.test(text))){
    if(quasis.some(text=>/\{\d+\}/.test(text)))throw Error('Template text looks like a placeholder: '+quasis.join('${}'));
    const key=quasis.map((text,n)=>n?'{'+(n-1)+'}'+text:text).join('');
    const next=literal(key,'template',io,context);
    if(next!==undefined){
      if(next!==key)body=next.replace(/\{(\d+)\}/g,(_,n)=>'${'+expressions[Number(n)]+'}');
      if(!markup.test(key))checkTemplate(next.split(/\{(\d+)\}/),edgesOf,{text:next,key},io,near(s,start,i));
    }
  }else if(io.glued&&!markup.test(quasis.join('{}')))checkTemplate(quasis.flatMap((text,n)=>n?[String(n-1),text]:[text]),edgesOf,null,io,near(s,start,i));
  body??=quasis.map((text,n)=>n?'${'+expressions[n-1]+'}'+text:text).join('');
  return ['`'+body+'`',i+1];
}
export function walkJS(source,io){return scanJS(source,0,false,io)[0];}

export function walkCSS(source,io){
  return source.replace(/\/\*[\s\S]*?\*\/|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g,(match,double,single)=>{
    const raw=double??single;
    if(raw===undefined){io.skipped?.(match);return match;}
    if(!HANGUL.test(raw))return match;
    const next=io.message({kind:'css',key:raw});
    return next===undefined?match:match[0]+next+match[0];
  });
}

const scriptLanguages=new Set(['','module','text/javascript','application/javascript','text/plain']);
export function walkHTML(html,io){
  // Text glued to the end of an element, as in <b>3</b>페이지, is a 'suffix': other
  // languages often word a unit after a number differently from a heading. `afterValue`
  // tells that the element holds a number or a placeholder, which the suffix then follows.
  let out='',i=0,afterClose=false,afterValue=false;
  const lower=html.toLowerCase();
  function tagEnd(from){
    let quote='';
    for(let j=from;j<html.length;j++){
      const c=html[j];
      if(quote){if(c===quote)quote='';}
      else if(c==='"'||c==='\'')quote=c;
      else if(c==='>')return j;
    }
    return html.length-1;
  }
  function rewriteTag(tag){
    if(!HANGUL.test(tag))return tag;
    return tag.replace(/([^\s"'<>\/=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)')/g,(match,name,equals,double,single)=>{
      const raw=double??single,quote=double===undefined?'\'':'"';
      if(!HANGUL.test(raw))return match;
      const next=/^on/i.test(name)?walkJS(raw,io):io.message({kind:'attribute',key:raw});
      return next===undefined?match:name+equals+quote+next+quote;
    });
  }
  while(i<html.length){
    if(html[i]==='<'){
      if(html.startsWith('<!--',i)){
        const end=html.indexOf('-->',i+4),stop=end<0?html.length:end+3;
        io.skipped?.(html.slice(i,stop));out+=html.slice(i,stop);i=stop;continue;
      }
      // License texts in <pre> are legal wording, never screen messages.
      const raw=/^<(script|style|pre)[\s>]/i.exec(html.slice(i,i+8));
      if(raw){
        const name=raw[1].toLowerCase(),open=tagEnd(i),tag=html.slice(i,open+1);
        let close=lower.indexOf('</'+name,open+1);if(close<0)close=html.length;
        let content=html.slice(open+1,close);
        if(HANGUL.test(content)){
          const type=(/\stype\s*=\s*["']?([^"'\s>]*)/i.exec(tag)?.[1]||'').toLowerCase();
          if(name==='style')content=walkCSS(content,io);
          else if(name==='script'&&scriptLanguages.has(type))content=walkJS(content,io);
          else io.skipped?.(content);
        }
        out+=rewriteTag(tag)+content;i=close;continue;
      }
      if(/[A-Za-z\/!]/.test(html[i+1]||'')){const end=tagEnd(i);out+=rewriteTag(html.slice(i,end+1));afterValue=/>\s*(?:[\d.,]+|\{\d+\})\s*$/.test(html.slice(Math.max(0,i-24),i));afterClose=/^<\/(?:b|strong|span|em|output)>$/i.test(html.slice(i,end+1));i=end+1;continue;}
    }
    let end=html.indexOf('<',i+1);if(end<0)end=html.length;
    const text=html.slice(i,end);
    if(HANGUL.test(text)){
      const key=text.trim(),at=text.indexOf(key),kind=afterClose&&at===0?'suffix':'text',next=io.message({kind,key});
      if(next!==undefined&&kind==='suffix'&&afterValue)checkJoin(null,[{text:next,key}],io,near(html,i,end));
      out+=next===undefined?text:text.slice(0,at)+next+text.slice(at+key.length);
    }else out+=text;
    afterClose=false;i=end;
  }
  return out;
}

const walkers={html:walkHTML,js:walkJS,css:walkCSS};
// Keys must not depend on the checkout's line endings.
const normalize=source=>source.replace(/\r\n/g,'\n');

/** Screen messages in first-appearance order. */
export function extractMessages(source,type='html'){
  const keys=new Set();
  walkers[type](normalize(source),{message({key}){keys.add(key);}});
  return [...keys];
}
/** Every distinct use of a message: {key, kind} and, where the code names a sense, {context}. */
export function extractUses(source,type='html'){
  const uses=new Map();
  walkers[type](normalize(source),{message(use){uses.set(JSON.stringify([use.key,use.kind,use.context]),use);}});
  return [...uses.values()];
}
// A catalog entry is the translation, or an object of variants when the same source
// text needs different wording by where it is used:
//   {"": default, string: …, template: …, text: …, suffix: …, attribute: …, css: …}
//       by kind, for example a column heading versus a suffix glued to a number in code;
//   {"@name": …}
//       by sense, for a literal the code marks with /*i18n:name*/. A marked literal
//       takes only its own "@name" variant, so a sense is never guessed.
export const KINDS=['text','suffix','attribute','string','template','css'];
/** Returns the name of the variant of `entry` that a use takes, or undefined when it has none. */
export function variantFor(entry,{kind,context}){
  if(context!==undefined)return entry&&typeof entry==='object'&&Object.hasOwn(entry,'@'+context)?'@'+context:undefined;
  if(typeof entry==='string')return '';
  if(!entry||typeof entry!=='object')return undefined;
  return Object.hasOwn(entry,kind)?kind:Object.hasOwn(entry,'')?'':undefined;
}
const pick=(entry,use)=>{const variant=variantFor(entry,use);return variant===undefined?undefined:typeof entry==='string'?entry:entry[variant];};
/** Replaces every message found in `catalog`. Unknown messages stay as they are
 * and are reported in `missing`; translations that would touch their neighbour
 * without a separator are reported in `glued`. Line endings become LF. */
export function translate(source,catalog,type='html'){
  const missing=new Set(),glued=new Set();
  const text=walkers[type](normalize(source),{
    message(use){
      const found=Object.hasOwn(catalog,use.key)?pick(catalog[use.key],use):undefined;
      if(found===undefined)missing.add(use.key);
      return found;
    },
    glued({key,text,side,near}){glued.add(JSON.stringify(text)+' (for '+JSON.stringify(key)+') needs a space or punctuation at its '+(side==='before'?'start':'end')+', near: '+near);}
  });
  return {text,missing:[...missing],glued:[...glued]};
}
/** Counts Hangul characters by where the walk found them. `stray` is Hangul that
 * is neither a message nor a comment, regular expression or license text; it
 * means the scanner misread the source and a message could go untranslated. */
export function audit(source,type='html'){
  let messages=0,skipped=0;const keys=new Set();
  const text=normalize(source);
  walkers[type](text,{message({key}){messages+=countHangul(key);keys.add(key);},skipped(part){skipped+=countHangul(part);}});
  return {messages,skipped,stray:countHangul(text)-messages-skipped,keys:[...keys]};
}

// A translation is pasted into the same quoting context as its source text, so
// it may only use a delimiter the source text already uses there.
const delimiters=['\'','"','`','<','>','&','\\','\n','${'];
export function translationProblem(key,value){
  if(value&&typeof value==='object'){
    const variants=Object.keys(value);
    if(!variants.length)return 'empty translation';
    // Variants by kind need a default; an entry of senses only answers marked literals.
    if(variants.some(name=>!name.startsWith('@'))&&typeof value['']!=='string')return 'needs a default "" entry';
    for(const [name,text] of Object.entries(value)){
      if(name&&!name.startsWith('@')&&!KINDS.includes(name))return 'unknown kind '+JSON.stringify(name);
      if(typeof text!=='string')return 'empty translation';
      const problem=translationProblem(key,text);if(problem)return problem;
    }
    return null;
  }
  if(typeof value!=='string'||!value.trim())return 'empty translation';
  for(const mark of delimiters)if(value.includes(mark)&&!key.includes(mark))return 'uses '+JSON.stringify(mark)+' that the source text does not contain';
  const placeholders=text=>(text.match(/\{\d+\}/g)||[]).sort().join();
  if(placeholders(key)!==placeholders(value))return 'placeholders differ from the source text';
  return null;
}
