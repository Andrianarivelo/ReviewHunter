// Take only the Pages allowlist. No desktop code, local data or service worker in the APK.
import {readFileSync, writeFileSync, rmSync, cpSync, appendFileSync} from 'node:fs';
import {build} from '../../pages/node_modules/esbuild/lib/main.js';

const read = path => readFileSync(path,'utf8');
const out = 'build/assets';
rmSync(out, {recursive:true,force:true});
cpSync('../pages/dist',out,{recursive:true,filter:file=>!/(index\.html|pair\.html|app\.js|sw\.js)$/.test(file)});
// Android 9+ can have a WebView without the newest typed-array codecs.
for (const name of ['pdf','pdf.worker']) {
  cpSync('../pages/node_modules/pdfjs-dist/legacy/build/'+name+'.min.mjs',out+'/'+name+'.mjs');
}
const site = read('../pages/dist/index.html');
let html = read('web/index.html').replace('<!-- scripts -->', () =>
  site.slice(site.indexOf('<script defer'),site.indexOf('</head>')));
for (const part of ['insights','evidence','sync','papers','appearance']) {
  const block = site.split('<!-- shared:'+part+' -->')[1]?.split('<!-- end:'+part+' -->');
  const slot = '<!-- '+part+' -->';
  if (block?.length!==2 || !html.includes(slot)) throw Error('Missing shared component: '+part);
  html = html.replace(slot,()=>block[0].replaceAll('this browser','this phone')
    .replaceAll('This browser','This phone').replace('Choose files or drop them here','Choose files')
    .replace('every paired browser','every paired device'));
}
html = html.replace('<!-- landscape -->',()=>read('web/landscape.svg'));
html = html.replaceAll(/<icon name="([a-z0-9-]+)"><\/icon>/g, (_,name)=>
  read('../pages/node_modules/lucide-static/icons/'+name+'.svg').replace('<svg','<svg aria-hidden="true"'));
writeFileSync(out+'/index.html', html);
cpSync('web/mobile.css',out+'/mobile.css');
appendFileSync(out+'/licenses.txt','\njsQR\n'+read('node_modules/jsqr/LICENSE'));
await build({entryPoints:['web/mobile.js'],bundle:true,platform:'browser',minify:true,
  define:{GOOGLE_WEB_CLIENT:'""'},outfile:out+'/app.js',external:['./pdf.mjs']});
