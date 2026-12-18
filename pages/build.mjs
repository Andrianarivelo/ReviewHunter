// Publish only runtime assets. Keep databases, downloads, logs and fixtures out of Pages.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import {validClient} from './drive.js';
import { build } from 'esbuild';

const app = '../doi_hunter_web/', ui = app + 'static/', packages = 'node_modules/';
const read = file => readFileSync(file, 'utf8');
const copy = (source, name = source) => copyFileSync(source, 'dist/' + name);
const write = (file, data) => writeFileSync('dist/' + file, data);
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/python', { recursive: true });
for (const name of ['pyodide.js', 'pyodide.asm.js', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'])
  copy(packages + 'pyodide/' + name, 'python/' + name);
const modules = { 'engine.py': read('engine.py') };
for (const name of ['__init__', 'insight', 'concept_analysis', 'goal_extraction', 'method_details',
                    'method_taxonomy', 'result_extraction', 'word_concepts'])
  modules['doi_hunter_web/' + name + '.py'] = read(app + name + '.py');
write('analysis.json', JSON.stringify(modules));
for (const font of ['dm-sans', 'source-serif-4']) {
  const source = packages + '@fontsource-variable/' + font;
  copy(source + '/files/' + font + '-latin-wght-normal.woff2', font + '.woff2');
  copy(source + '/LICENSE', font + '-LICENSE.txt');
}
copy(packages + 'pdfjs-dist/build/pdf.min.mjs', 'pdf.mjs');
copy(packages + 'pdfjs-dist/build/pdf.worker.min.mjs', 'pdf.worker.mjs');
for (const asset of ['worker.js', 'pages.css', 'sample.json', 'logo.svg']) copy(asset);
for (const asset of ['insights.css', 'workspace.css', 'vendor/alpine.min.js', 'js/goal_views.js',
                     'js/analysis_views.js', 'js/profile.js', 'js/research.js', 'js/neural.js', 'js/neural_views.js',
                     'js/insights.js'])
  copy(ui + asset, asset.split('/').pop());
const desktop = read(ui + 'index.html');
function extract(start, end) {
  const a = desktop.indexOf(start), b = desktop.indexOf(end, a);
  if (a < 0 || b <= a) throw new Error('Shared template missing ' + start);
  return desktop.slice(a, b);
}
const shell = read('index.html').replace('<!-- workspace -->', () => extract('<!-- Insights workspace -->', '<!-- ---------- Duplicates'))
  .replace('<!-- evidence -->', () => extract('<!-- Insight evidence rail -->', '<template x-if="!note.open && !('));
write('index.html', shell.replaceAll(/<icon name="([a-z0-9-]+)"><\/icon>/g, (_, name) =>
  read(packages + 'lucide-static/icons/' + name + '.svg').replace('<svg', '<svg aria-hidden="true"')));
copy('../LICENSE.txt', 'LICENSE.txt');
let licenses = '';
for (const name of Object.keys(JSON.parse(read('package-lock.json')).packages)) {
  for (const file of ['LICENSE','LICENSE.txt','LICENSE.md']) {
    if (!name || !existsSync(name + '/' + file)) continue;
    licenses += name + '\n' + read(name + '/' + file) + '\n\n';
    break;
  }
}
write('licenses.txt', licenses + 'Pyodide (MPL-2.0) https://github.com/pyodide/pyodide/tree/0.29.3\n');
const client = (process.env.REVIEWHUNTER_GOOGLE_CLIENT_ID || '').trim();
if (client && !validClient(client)) throw new Error('Expected a public Google Web client ID.');
await build({define:{GOOGLE_WEB_CLIENT:JSON.stringify(client)},entryPoints:['app.js'], bundle:true, outfile:'dist/app.js', platform:'browser', minify:true, external:['./pdf.mjs']});

// Cache one coherent version for offline use. The worker changes with any asset.
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
const files = readdirSync('dist', { recursive:true, withFileTypes:true })
  .filter(e=>e.isFile()).map(e=>e.parentPath.replaceAll('\\','/').replace(/^dist\/?/,'') + '/' + e.name)
  .map(name=>name.replace(/^\//,'')).sort();
const hash = createHash('sha256').update(read('offline.js'));
for (const name of files) hash.update(name).update(readFileSync('dist/' + name));
const version = hash.digest('hex').slice(0,20);
write('sw.js', `const version = "${version}";\nconst files = ${JSON.stringify(files)};\n` + read('offline.js'));
// The pairing page is written after the list above on purpose: the offline worker must never
// keep it, so that a browser running an older copy of the site still gets it from the network.
write('pair.html', read('pair.html').replace('__VERSION__', version));
