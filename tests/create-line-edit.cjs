// Builds browser fixtures for the line-edit check (issue #68).
// node tests/create-line-edit.cjs [--standalone]  → tests/fixtures/line-edit[-standalone].html
// Serve the repository with tests/serve-local.py (or tests/line-edit-capture.cjs) and open the fixture.
const fs=require('node:fs'),path=require('node:path'),root=path.resolve(__dirname,'..');
const offline=process.argv.includes('--standalone'),name=offline?'line-edit-standalone':'line-edit';
const input=offline?'dist/PDF-Studio-Standalone-v'+fs.readFileSync(path.join(root,'VERSION'),'utf8').trim()+'.html':'index.html';
// Same-origin only on the web build; the standalone build may not connect anywhere.
const html=fs.readFileSync(path.join(root,input),'utf8').replace('<head>',`<head><meta http-equiv="Content-Security-Policy" content="connect-src ${offline?'':"'self' "}blob: data:">`);
const sample=fs.readFileSync(path.join(__dirname,'samples','sample-receipt.pdf')).toString('base64');
const code=fs.readFileSync(path.join(__dirname,'line-edit-browser.js'),'utf8');
fs.mkdirSync(path.join(__dirname,'fixtures'),{recursive:true});
fs.writeFileSync(path.join(__dirname,'fixtures',name+'.html'),html.replace('</body>',()=>`<script>window.LINE_EDIT_SAMPLE=${JSON.stringify(sample)};window.lineEditPauses=/[?&]pause/.test(location.search);</script><script>${code}</script></body>`));
console.log('Wrote tests/fixtures/'+name+'.html');
