'use strict';
// Global edition only (see scripts/global-edition.mjs). Adds the Google Vision
// language hints for Japanese and Chinese. The local engines cannot read these
// languages, so the choices are offered only while Google Vision is the model.
(()=>{
  const select=$('ocrLanguage');
  for(const [value,label] of [['ja','일본어'],['zh-Hant','중국어 번체'],['zh-Hans','중국어 간체']]){
    const option=new Option(label,value);option.dataset.provider='vision';select.append(option);
  }
  function syncLanguages(){
    for(const option of select.options)if(option.dataset.provider){
      const usable=option.dataset.provider===ocrDefaultProvider();
      option.hidden=option.disabled=!usable;
      if(!usable&&option.selected)select.value='kor+eng';
    }
  }
  // Every model change goes through configureLocalOCR, including settings reset.
  const configure=configureLocalOCR;
  globalThis.configureLocalOCR=function(){configure.apply(this,arguments);syncLanguages();};
  syncLanguages();
})();
