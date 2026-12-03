/* Digital PDF line editing (stage 1): find lines, fit edits, erase originals. */
(function(root){
  'use strict';
  // Erase band below the cap height and above the baseline: it intersects every
  // glyph of the line but not glyphs of adjacent lines (MuPDF removes touched glyphs).
  const BAND_TOP=.55,BAND_BOTTOM=.15,COVER_TOP=.9,COVER_BOTTOM=.22,MIN_SIZE=4,CONDENSE=.85;
  const reasons={
    scan:'이 페이지에는 고칠 수 있는 디지털 글자가 없습니다. 스캔한 이미지 글자는 아직 고칠 수 없습니다.',
    invisible:'스캔 이미지 위에 숨어 있는 인식(OCR) 글자는 아직 고칠 수 없습니다.',
    rotated:'기울어지거나 세로로 쓴 글자는 고칠 수 없습니다.',
    type3:'Type3 등 특수 글꼴로 그린 글자는 고칠 수 없습니다.',
    unmapped:'글자 정보를 읽을 수 없는 글꼴이라 고칠 수 없습니다.',
    layers:'레이어(숨김 내용)가 있는 문서는 글자를 고칠 수 없습니다.',
    rotatedPage:'회전한 페이지는 원래 방향으로 돌린 뒤 글자를 고칠 수 있습니다.',
    overlap:'이 줄은 다른 글자(워터마크·가까운 줄 등)와 겹쳐 있어, 고치면 그 글자까지 지워지므로 고칠 수 없습니다.',
    actualtext:'대체 텍스트(ActualText)가 붙은 글자라 고쳐도 옛 문구가 검색에 남으므로 고칠 수 없습니다.',
    redact:'이 페이지에는 아직 적용하지 않은 가리기(Redact) 주석이 있어 글자를 고칠 수 없습니다. 원본 프로그램에서 주석을 적용하거나 지운 뒤 사용해 주세요.',
    none:'고칠 줄을 누르세요. 회색 점선 줄은 고칠 수 없습니다.'
  };
  const styleKeys=['font','fontSize','color','bold','boldRanges','italic','strike'];
  function rotateRect(rect,rotation){
    const [x,y,w,h]=rect;
    switch((((rotation||0)%360)+360)%360){
      case 90:return [1-y-h,x,h,w];
      case 180:return [1-x-w,1-y-h,w,h];
      case 270:return [y,1-x-w,h,w];
      default:return [x,y,w,h];
    }
  }
  // Maps base-space pixels (unrotated width W, height H) into the rotated display.
  function displayMatrix(rotation,W,H){
    switch((((rotation||0)%360)+360)%360){
      case 90:return [0,1,-1,0,H,0];
      case 180:return [-1,0,0,-1,W,H];
      case 270:return [0,-1,1,0,0,W];
      default:return [1,0,0,1,0,0];
    }
  }
  // Fonts whose glyphs are only ever drawn invisibly (Tr 3/7): OCR layers over scans.
  function invisibleFonts(ops,OPS){
    const visible=new Set(),hidden=new Set(),stack=[];let font=null,mode=0;
    const shows=new Set([OPS.showText,OPS.showSpacedText,OPS.nextLineShowText,OPS.nextLineSetSpacingShowText]);
    const fn=ops?.fnArray||[],args=ops?.argsArray||[];
    for(let i=0;i<fn.length;i++){
      const op=fn[i];
      if(op===OPS.save)stack.push([font,mode]);
      else if(op===OPS.restore){const s=stack.pop();if(s)[font,mode]=s;}
      else if(op===OPS.setFont)font=args[i]?.[0]??null;
      else if(op===OPS.setTextRenderingMode)mode=Number(args[i]?.[0])||0;
      else if(shows.has(op)&&font)((mode&3)===3?hidden:visible).add(font);
    }
    for(const f of visible)hidden.delete(f);
    return hidden;
  }
  // Per text item: drawn invisibly, or inside an ActualText span? Aligns the glyphs
  // of each show operator (in drawing order; `marked[k]` flags the k-th show) with
  // the text content items. `raw` is the same page's getTextContent() with
  // {disableNormalization:true}: its strings keep ligatures such as U+FB01 as one
  // character, like the operator list glyphs, so counts agree. Returns null when
  // they still disagree, so callers fall back to invisibleFonts() / a page-wide
  // ActualText rule. Indices refer to `content.items` (same order as `raw`).
  function itemFlags(content,ops,OPS,marked=[],raw=null){
    const flags=[],stack=[];let mode=0,show=0;
    const shows=new Set([OPS.showText,OPS.showSpacedText,OPS.nextLineShowText,OPS.nextLineSetSpacingShowText]);
    const fn=ops?.fnArray||[],args=ops?.argsArray||[];
    for(let i=0;i<fn.length;i++){
      const op=fn[i];
      if(op===OPS.save)stack.push(mode);
      else if(op===OPS.restore){if(stack.length)mode=stack.pop();}
      else if(op===OPS.setTextRenderingMode)mode=Number(args[i]?.[0])||0;
      else if(shows.has(op)){const actual=!!marked[show++];for(const glyph of args[i]?.[0]||[])if(glyph&&typeof glyph==='object')for(const ch of String(glyph.unicode||'').replace(/\s/g,''))flags.push([(mode&3)===3,actual]);}
    }
    const normal=content?.items||[],items=raw?.items?.length===normal.length?raw.items:normal;
    const counts=items.map(item=>[...String(item.str||'').replace(/\s/g,'')].length);
    if(counts.reduce((a,b)=>a+b,0)!==flags.length)return null;
    const hidden=new Set(),actual=new Set();let k=0;
    items.forEach((item,i)=>{let n=0,m=0;for(let j=0;j<counts[i];j++){const [h,a]=flags[k++];if(h)n++;if(a)m++;}if(counts[i]&&n*2>counts[i])hidden.add(i);if(m)actual.add(i);});
    return {hidden,actual};
  }
  const hiddenItems=(content,ops,OPS)=>itemFlags(content,ops,OPS)?.hidden??null;
  // Content stream scan (pdf-lib objects): for every text show operator in drawing
  // order, whether it sits inside a marked-content span carrying /ActualText. Form
  // XObjects are followed like pdf.js does, so the order matches its operator list.
  function actualTextShows(P,doc,node){
    const flags=[],seen=new Set();let any=false;
    const lookup=v=>v instanceof P.PDFRef?doc.context.lookup(v):v;
    const dictHas=(d,key)=>{d=lookup(d);return d instanceof P.PDFDict&&d.has(P.PDFName.of(key));};
    const bytesOf=s=>{s=lookup(s);if(s instanceof P.PDFRawStream)return P.decodePDFRawStream(s).decode();if(s?.getContents)return s.getContents();return new Uint8Array(0);};
    const sub=(res,kind,name)=>{const d=lookup(lookup(res)?.get?.(P.PDFName.of(kind)));return d instanceof P.PDFDict?lookup(d.get(P.PDFName.of(name))):null;};
    const WS=new Set([0,9,10,12,13,32]),DELIM=new Set([40,41,60,62,91,93,123,125,47,37]);
    function run(bytes,res,marks,depth){
      if(depth>12)return;let i=0;const stack=[];
      const regular=()=>{const s=i;while(i<bytes.length&&!WS.has(bytes[i])&&!DELIM.has(bytes[i]))i++;return String.fromCharCode(...bytes.subarray(s,i));};
      function value(){
        while(i<bytes.length){
          const c=bytes[i];
          if(WS.has(c)){i++;continue;}
          if(c===37){while(i<bytes.length&&bytes[i]!==10&&bytes[i]!==13)i++;continue;}
          if(c===40){let d=0;for(;i<bytes.length;i++){if(bytes[i]===92){i++;continue;}if(bytes[i]===40)d++;else if(bytes[i]===41&&!--d){i++;break;}}return {t:'str'};}
          if(c===60&&bytes[i+1]===60){i+=2;const keys=new Set();for(;;){const k=value();if(!k||k.t==='>>')break;if(k.t==='name'){keys.add(k.v);const v=value();if(!v||v.t==='>>')break;}}return {t:'dict',keys};}
          if(c===62&&bytes[i+1]===62){i+=2;return {t:'>>'};}
          if(c===60){while(i<bytes.length&&bytes[i]!==62)i++;i++;return {t:'str'};}
          if(c===91){i++;for(;;){const v=value();if(!v||v.t===']')break;}return {t:'array'};}
          if(c===93){i++;return {t:']'};}
          if(c===47){i++;return {t:'name',v:regular()};}
          if(DELIM.has(c)){i++;continue;}
          const word=regular();return /^[+\-.\d]/.test(word)?{t:'num'}:{t:'op',v:word};
        }
        return null;
      }
      for(;;){
        const v=value();if(!v)break;
        if(v.t!=='op'){stack.push(v);continue;}
        const op=v.v,last=stack[stack.length-1];
        if(op==='ID'){// inline image data: skip raw bytes up to the closing "EI"
          let e=i+1;while((e=bytes.indexOf(69,e))>=0){if(bytes[e+1]===73&&WS.has(bytes[e-1])&&(e+2>=bytes.length||WS.has(bytes[e+2])||DELIM.has(bytes[e+2])))break;e++;}
          if(e<0)break;i=e+2;}
        else if(op==='BDC'){const props=last?.t==='name'?sub(res,'Properties',last.v):null,actual=last?.t==='dict'?last.keys.has('ActualText'):dictHas(props,'ActualText');marks.push(actual);if(actual)any=true;}
        else if(op==='BMC')marks.push(false);
        else if(op==='EMC')marks.pop();
        else if(op==='Tj'||op==='TJ'||op==="'"||op==='"')flags.push(marks.some(Boolean));
        else if(op==='Do'&&last?.t==='name'){
          const x=sub(res,'XObject',last.v);
          if(x instanceof P.PDFRawStream&&String(x.dict.get(P.PDFName.of('Subtype')))==='/Form'&&!seen.has(x)){seen.add(x);try{run(bytesOf(x),x.dict.get(P.PDFName.of('Resources'))||res,marks,depth+1);}finally{seen.delete(x);}}
        }
        stack.length=0;
      }
    }
    const contents=lookup(node.get(P.PDFName.of('Contents'))),parts=contents instanceof P.PDFArray?contents.asArray():contents?[contents]:[];
    const chunks=parts.map(bytesOf),joined=new Uint8Array(chunks.reduce((n,c)=>n+c.length+1,0));let at=0;
    for(const c of chunks){joined.set(c,at);at+=c.length;joined[at++]=10;}
    run(joined,node.Resources?.()||node.get(P.PDFName.of('Resources')),[],0);
    return {flags,any};
  }
  // Separating-axis test between an axis-aligned rect [x0,y0,x1,y1] and a convex quad.
  function rectHitsQuad(r,q){
    const axes=[[1,0],[0,1]];for(let i=0;i<4;i++){const [ax,ay]=q[i],[bx,by]=q[(i+1)%4];axes.push([ay-by,bx-ax]);}
    const corners=[[r[0],r[1]],[r[2],r[1]],[r[2],r[3]],[r[0],r[3]]];
    for(const [nx,ny] of axes){
      const p=pts=>{let lo=Infinity,hi=-Infinity;for(const [x,y] of pts){const d=x*nx+y*ny;lo=Math.min(lo,d);hi=Math.max(hi,d);}return [lo,hi];};
      const [a0,a1]=p(corners),[b0,b1]=p(q);if(a1<b0||b1<a0)return false;
    }
    return true;
  }
  function matchFont(info){
    const raw=String(info?.name||'').replace(/^[A-Z]{6}\+/,''),name=raw.toLowerCase();
    const bold=!!(info?.bold||info?.black)||/bold|black|heavy|extrabold|semibold|demi|[-_](?:eb|b)$/.test(name);
    const italic=!!info?.italic||/italic|oblique/.test(name);
    if(/hana/.test(name))return {font:bold?'hana-bold':'hana-regular',bold:false,italic,name:raw};
    const serif=/myeong|myung|batang|serif|times|mincho|song|garamond|georgia|minion|명조|바탕/.test(name)&&!/sans/.test(name)||info?.fallbackName==='serif'&&!/gothic|dotum|gulim|sans|arial|helvetica|malgun|돋움|굴림|고딕/.test(name);
    return {font:serif?'myeongjo':'gothic',bold,italic,name:raw};
  }
  const badText=/[\uFFFD\u0000-\u0008\u000B-\u001F\uE000-\uF8FF]/;
  // content: pdf.js getTextContent(); viewport: scale 1 with the source rotation.
  // hidden/actual: item index sets from itemFlags(); actualAny: the page has an
  // ActualText span that could not be aligned (then every line is refused);
  // annotations: pdf.js getAnnotations() of the page.
  function analyze(content,viewport,{fonts=new Map(),invisible=new Set(),hidden=null,actual=null,actualAny=false,annotations=[],group}={}){
    const v=viewport.transform,W=viewport.width,H=viewport.height,words=[],items=[],blocked=[],glyphs=[];
    for(const [index,item] of (content?.items||[]).entries()){
      const m=item.transform;
      if(!item.str?.trim()||!Array.isArray(m)||m.length!==6||!m.every(Number.isFinite)||!(item.width>0))continue;
      const length=Math.hypot(m[0],m[1]);if(!length)continue;
      const x=v[0]*m[4]+v[2]*m[5]+v[4],y=v[1]*m[4]+v[3]*m[5]+v[5];
      const dx=(v[0]*m[0]+v[2]*m[1])*item.width/length,dy=(v[1]*m[0]+v[3]*m[1])*item.width/length;
      const ux=v[0]*m[2]+v[2]*m[3],uy=v[1]*m[2]+v[3]*m[3],size=Math.hypot(ux,uy);
      if(!(size>0))continue;
      const font=fonts.get(item.fontName)||null,style=content.styles?.[item.fontName]||{};
      // Approximate glyph boxes (ascent..descent along the up vector) of every
      // character, used to find other glyphs the erase band would touch.
      const chars=[...item.str],asc=Math.max(Number(style.ascent)||0,.8),desc=Math.min(Number(style.descent)||0,-.22);
      chars.forEach((ch,k)=>{
        if(!ch.trim())return;
        const a0=k/chars.length,a1=(k+1)/chars.length;
        const at=(t,u)=>[x+dx*t+ux*u,y+dy*t+uy*u];
        glyphs.push({index,quad:[at(a0,desc),at(a1,desc),at(a1,asc),at(a0,asc)]});
      });
      const horizontal=dx>0&&Math.abs(dy)<=dx*.02&&uy<0&&Math.abs(ux)<=-uy*.35;
      let reason=null;
      if(!horizontal||style.vertical||font?.vertical)reason='rotated';
      else if(hidden?hidden.has(index):invisible.has(item.fontName))reason='invisible';
      else if(font?.isType3Font)reason='type3';
      else if(badText.test(item.str))reason='unmapped';
      else if(actualAny||actual?.has(index))reason='actualtext';
      const entry={index,str:item.str,x0:x,x1:x+dx,y,size,font,fontName:item.fontName,reason};
      if(!horizontal){
        const xs=[x,x+dx,x+ux,x+dx+ux],ys=[y,y+dy,y+uy,y+dy+uy];
        blocked.push({text:item.str.trim(),editable:false,reason,box:[Math.min(...xs)/W,Math.min(...ys)/H,Math.max(...xs)/W,Math.max(...ys)/H]});
        continue;
      }
      items.push(entry);
      words.push({text:item.str,separator:'',box:[Math.max(0,x/W),Math.max(0,(y-size*.85)/H),Math.min(1,(x+dx)/W),Math.min(1,(y+size*.15)/H)]});
    }
    const groups=(group||root.PDFOCRLines?.group)?.({words})||words.map((_,i)=>({indices:[i]}));
    const lines=[];
    for(const g of groups){
      const parts=g.indices.map(i=>items[i]).filter(Boolean);if(!parts.length)continue;
      let text='';
      parts.forEach((p,i)=>{
        if(i){const prev=parts[i-1],gap=p.x0-prev.x1;if(gap>Math.max(prev.size,p.size)*.2&&!/\s$/.test(text)&&!/^\s/.test(p.str))text+=' ';}
        text+=p.str;
      });
      text=text.replace(/\s+/g,' ').trim();if(!text)continue;
      const size=Math.max(...parts.map(p=>p.size)),main=parts.reduce((a,b)=>b.str.length>a.str.length?b:a);
      const x0=Math.min(...parts.map(p=>p.x0)),x1=Math.max(...parts.map(p=>p.x1));
      const baseline=parts.reduce((n,p)=>n+p.y*p.str.length,0)/parts.reduce((n,p)=>n+p.str.length,0);
      const top=Math.min(...parts.map(p=>p.y-p.size*COVER_TOP)),bottom=Math.max(...parts.map(p=>p.y+p.size*COVER_BOTTOM));
      const bandTop=Math.min(...parts.map(p=>p.y-p.size*BAND_TOP)),bandBottom=Math.max(...parts.map(p=>p.y-p.size*BAND_BOTTOM));
      const inset=Math.min(size*.05,(x1-x0)*.1),own=new Set(parts.map(p=>p.index));
      // MuPDF removes every glyph the erase band touches. Refuse lines whose band
      // would also touch a glyph of another line (watermark, tight line spacing).
      const band=[x0+inset,bandTop,x1-inset,bandBottom];
      const reason=parts.find(p=>p.reason)?.reason||(glyphs.some(g=>!own.has(g.index)&&rectHitsQuad(band,g.quad))?'overlap':null);
      lines.push({text,size,x0,x1,baseline,top,bottom,editable:!reason,reason,font:{...matchFont(main.font),sourceName:main.font?.name||main.fontName||''},
        box:[x0/W,top/H,x1/W,bottom/H],
        erase:[(x0+inset)/W,bandTop/H,(x1-x0-inset*2)/W,(bandBottom-bandTop)/H],
        cover:[(x0-size*.06)/W,top/H,(x1-x0+size*.12)/W,(bottom-top)/H]});
    }
    // Pending Redact annotations would be applied together with ours (MuPDF applies
    // every Redact annotation on the page), deleting content the user never chose.
    const redact=(annotations||[]).some(a=>a?.subtype==='Redact');
    return {width:W,height:H,lines:[...lines,...blocked],reason:redact?'redact':lines.length||blocked.length?null:'scan'};
  }
  function find(analysis,point){
    const hits=(analysis?.lines||[]).filter(l=>{const [x0,y0,x1,y1]=l.box,px=(y1-y0)*.25;return point.x>=x0-px&&point.x<=x1+px&&point.y>=y0&&point.y<=y1;});
    return hits.sort((a,b)=>Math.abs((a.box[1]+a.box[3])/2-point.y)-Math.abs((b.box[1]+b.box[3])/2-point.y))[0]||null;
  }
  function styleSignature(a){return JSON.stringify(styleKeys.map(k=>k==='color'?String(a[k]).toLowerCase():a[k]??false));}
  // line: analyze() result; page: {width,height} of the base viewport; unit: PDF UserUnit.
  function draft(line,{id,width,height,unit=1,color='#222222',background='#ffffff'}){
    const fontSize=Math.round(line.size*unit*10)/10,a={id,shape:'text',font:line.font.font,fontSize,lineGap:1.3,color,bold:line.font.bold,italic:line.font.italic,strike:false,
      text:line.text,boldRanges:[],nx:line.x0/width,ny:line.top/height,nw:0,nh:0,pageWidth:width*unit,pageHeight:height*unit,maxWidth:(line.x1-line.x0)*unit,
      lineEdit:{v:1,left:line.x0/width,baseline:line.baseline/height,width:(line.x1-line.x0)/width,erase:line.erase,cover:line.cover,background,original:line.text,sourceFont:line.font.sourceName,sourceSize:fontSize}};
    a.lineEdit.initial=styleSignature(a);return a;
  }
  function unchanged(a){return !!a?.lineEdit&&String(a.text).trim()===String(a.lineEdit.original).trim()&&styleSignature(a)===a.lineEdit.initial;}
  // Fit rule: keep the original left edge and baseline. Condense up to 85%, then
  // reduce the drawn size so the new text never exceeds the original line width.
  function fit(a,layout){
    const e=a.lineEdit,box=e.width*a.pageWidth,natural=layout.width;let scaleX=1,scale=1;
    if(natural>box*1.02){if(natural*CONDENSE<=box)scaleX=box/natural;else{scaleX=CONDENSE;scale=box/(natural*CONDENSE);}}
    if(a.fontSize*scale<MIN_SIZE)throw Error('원래 줄 폭에 맞추려면 글자가 너무 작아집니다. 내용을 줄이거나 글자 크기를 낮춰 주세요.');
    a.nw=natural*scaleX*scale/a.pageWidth;a.nh=layout.height*scale/a.pageHeight;
    a.nx=e.left;a.ny=e.baseline-layout.ascent*scale/a.pageHeight;
    e.fit={scaleX:Math.round(scaleX*1000)/1000,scale:Math.round(scale*1000)/1000};
    return e.fit;
  }
  const edits=p=>(p.annots||[]).filter(a=>a.shape==='text'&&a.lineEdit);
  const hasEdits=list=>list.some(p=>edits(p).length);
  // Per page: the erase band in the current display orientation, the original
  // text (the worker checks it is no longer extractable) and whether the band
  // runs vertically after a 90°/270° page rotation.
  function erasures(list){return list.map(p=>edits(p).map(a=>({rect:rotateRect(a.lineEdit.erase,p.rotation||0),text:a.lineEdit.original,turn:(((p.rotation||0)%180)+180)%180!==0})));}
  async function erase(doc,list,{signal,onProgress}={}){
    const rects=erasures(list);if(!rects.some(r=>r.length))return doc;
    signal?.throwIfAborted();
    const bytes=await doc.save({useObjectStreams:true,updateFieldAppearances:false});signal?.throwIfAborted();
    const result=await root.PDFPrivacyNative.eraseText(bytes,rects,{signal,onProgress});signal?.throwIfAborted();
    return root.PDFLib.PDFDocument.load(result.bytes);
  }
  function svg(a,w,h,rotation=0){
    const NS='http://www.w3.org/2000/svg',turned=(((rotation||0)%360)+360)%180!==0,W=turned?h:w,H=turned?w:h;
    const g=document.createElementNS(NS,'g');g.setAttribute('class','line-edit');g.dataset.uid=a.id;
    const [cx,cy,cw,ch]=a.lineEdit.cover,cover=document.createElementNS(NS,'rect');
    for(const [k,v] of Object.entries({x:cx*W,y:cy*H,width:cw*W,height:ch*H,fill:a.lineEdit.background||'#ffffff'}))cover.setAttribute(k,v);
    cover.setAttribute('class','line-edit-cover');g.appendChild(cover);
    g.appendChild(PDFMarkupText.svg(a,W,H));
    if(rotation){g.setAttribute('transform','matrix('+displayMatrix(rotation,W,H).join(' ')+')');g.style.pointerEvents='none';}
    return g;
  }
  const api={reasons,rotateRect,displayMatrix,invisibleFonts,hiddenItems,itemFlags,actualTextShows,rectHitsQuad,matchFont,analyze,find,draft,unchanged,fit,hasEdits,erasures,erase,svg,BAND_TOP,BAND_BOTTOM};
  root.PDFLineEdit=api;
  if(typeof module!=='undefined')module.exports=api;
})(globalThis);
