// Everything the global edition changes in the shared sources, in one place.
// The domestic sources stay exactly as they are (existing tests require several of
// them to be embedded verbatim), so the global build rewrites the text it reads.
//
// Each edit is [find, replacement] and must match exactly once. When a source line
// changes, the global build fails here instead of quietly shipping the old part.

// The Hana 2.0 typeface is licensed for the domestic edition only.
const hanaFamilies=",'hana-regular':{name:'하나2.0 Regular',family:'PDFStudioHanaRegular',asset:'markup-font-hana-regular'},'hana-bold':{name:'하나2.0 Bold',family:'PDFStudioHanaBold',asset:'markup-font-hana-bold'}";
export const globalEdits={
  'src/markup-text.js':[[hanaFamilies,'']],
  'src/markup-toolbar.html':[['<option value="hana-regular">하나2.0 Regular</option><option value="hana-bold">하나2.0 Bold</option>','']],
  // A PDF set in Hana falls back to the ordinary serif/sans match below this line.
  'src/line-edit.js':[["if(/hana/.test(name))return {font:bold?'hana-bold':'hana-regular',bold:false,italic,name:raw};",'']],
  // This check reads our own error text, which is English in the global edition.
  'src/editor.js':[["/디코딩/.test(m)?","/decoding/i.test(m)?"]]
};
// Extra runtime files of the global edition, loaded after the listed shared file.
export const globalRuntime={'pro-vision-ui.js':['global-ocr-languages.js']};
export const domesticOnlyFonts=new Set(['markup-font-hana-regular','markup-font-hana-bold']);
export const domesticOnlyLicenses=new Set(['Hana2-LICENSE.txt']);

/** Returns `text` of source `file` as the global edition reads it. */
export function globalSource(file,text,edits=globalEdits){
  for(const [find,replacement] of edits[file]||[]){
    const count=text.split(find).length-1;
    if(count!==1)throw new Error('Global edition edit for '+file+' matched '+count+' times instead of once: '+find.slice(0,70));
    text=text.replace(find,()=>replacement);
  }
  return text;
}
