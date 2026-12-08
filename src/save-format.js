/* Save formats. "normal" is the edited PDF as is. "flatten" bakes comments and
   form fields left by other programs into the page. "image" turns each page
   into one image and lays the page's text back as invisible, searchable text. */
(function(root){
  'use strict';
  const formats={
    normal:{label:'일반 PDF',status:'PDF 준비 중…'},
    flatten:{label:'주석·양식 합친 PDF',status:'주석과 입력 양식을 페이지에 합치는 중…'},
    image:{label:'이미지 PDF',status:'페이지를 이미지로 바꾸는 중…'}
  };
  const STORAGE_KEY='pdf-studio-save-format';
  const valid=format=>Object.hasOwn(formats,format);
  function remembered(){try{const value=root.localStorage?.getItem(STORAGE_KEY);return valid(value)?value:'normal';}catch{return 'normal';}}
  function remember(format){if(!valid(format))return;try{root.localStorage?.setItem(STORAGE_KEY,format);}catch{}}
  async function flatten(bytes,{signal,onProgress}={}){
    const result=await PDFPrivacyNative.flatten(bytes,{signal,onProgress});signal?.throwIfAborted();
    return {bytes:result.bytes,detail:result.annotations+result.fields?'주석 '+result.annotations+'개 · 입력 칸 '+result.fields+'개를 페이지에 합쳤습니다':'합칠 주석·입력 칸이 없어 일반 저장과 내용이 같습니다'};
  }
  async function image(bytes,{signal,onProgress,dpi=200,quality=82}={}){
    const result=await PDFPrivacyNative.rasterize(bytes,{signal,onProgress,options:{dpi,quality}});signal?.throwIfAborted();
    const P=PDFLib,doc=await P.PDFDocument.create(),pageIds=[],records=[];
    for(let i=0;i<result.pages.length;i++){
      signal?.throwIfAborted();
      const page=result.pages[i],out=doc.addPage([page.width,page.height]),uid='image-page-'+i;
      out.drawImage(await doc.embedJpg(page.jpeg),{x:0,y:0,width:page.width,height:page.height});
      pageIds.push(uid);if(page.words.length)records.push({uid,words:page.words});
    }
    const text=records.length?await PDFOCR.apply(doc,records,{pageIds,signal}):{pages:0,words:0};signal?.throwIfAborted();
    return {bytes:await doc.save({useObjectStreams:true}),detail:text.words?dpi+'dpi 이미지 · 글자 검색 유지':dpi+'dpi 이미지 · 검색할 글자 없음'};
  }
  async function apply(bytes,format,options){
    if(format==='flatten')return flatten(bytes,options);
    if(format==='image')return image(bytes,options);
    return {bytes,detail:''};
  }
  root.PDFSaveFormat={formats,valid,remembered,remember,apply};
})(globalThis);
