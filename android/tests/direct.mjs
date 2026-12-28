// Exercise both shipped front ends in separate storage contexts, including
// browser-to-app handoff. No external traffic or real credentials.
import {chromium} from '../../pages/node_modules/playwright-core/index.mjs';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {gzipSync} from 'node:zlib';
import assert from 'node:assert/strict';

const browser=await chromium.launch({executablePath:process.env.CHROME_BIN ||
  ['/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync)});
const mobile='https://appassets.androidplatform.net/',site='https://andrianarivelo.com/ReviewHunter/';
const sync={mode:'api',key:'ab'.repeat(32),pdfs:true,text:true,inbox:'ReviewHunter Inbox abcdef123456',receipts:{}};
const paper={id:1,title:'Journal article',authors:['Smith'],year:2025,keywords:[],collections:['Home'],
  abstract:'Private abstract',journal:'Test',doi:'',fulltext:'',revision:'f'.repeat(64),note:'',pdfs:[]};
const snapshot=gzipSync(JSON.stringify({format:1,sync,papers:[paper]}));
const files=new Map(),errors=[];
const click=(p,name)=>p.getByRole('button',{name,exact:true}).click();
const idle=p=>p.waitForFunction(()=>{const a=Alpine.$data(document.documentElement);return a.ready && !a.syncing && !a.sending;});
const state=p=>p.evaluate(()=>{
  const a=Alpine.$data(document.documentElement);
  return [a.items[0].note,!!a.items[0].starred,a.changeCount];
});
const drive=async route=>{
  const req=route.request(), url=new URL(req.url()), headers={'Access-Control-Allow-Origin':'*'};
  const json=data=>route.fulfill({headers,json:data});
  if (req.method()==='OPTIONS') return route.fulfill({status:204,headers});
  assert.equal(req.headers().authorization,'Bearer fake-token');
  if (req.method()==='POST') {
    const [,head,data]=req.postData().split('--'+req.headers()['content-type'].split('boundary=')[1]);
    const meta=JSON.parse(head.split('\r\n\r\n')[1]);
    assert.deepEqual(meta.parents,['private']);
    const body=data.split('\r\n\r\n')[1].trim();
    assert(!body.includes('from Android'));
    const id=JSON.parse(body).id;
    files.set(id,{body,name:meta.name});
    return json({id});
  }
  if (url.pathname.endsWith('/about')) return json({user:{displayName:'Test'}});
  if (url.pathname.endsWith('/private')) return json({ownedByMe:true,shared:false,trashed:false});
  if (url.pathname.endsWith('/base')) return route.fulfill({headers,body:snapshot});
  if (url.searchParams.get('alt')==='media') return route.fulfill({headers,body:files.get(url.pathname.split('/').pop()).body});
  const metadata={ownedByMe:true,shared:false,parents:['private'],version:'1',modifiedTime:'2026-03-01T10:01:00Z'};
  if (url.searchParams.get('q').includes('rh-mobile-'))
    return json({files:[...files].map(([id,f])=>({...metadata,id,name:f.name,size:f.body.length}))});
  return json({files:[{...metadata,id:'base'}]});
};
async function setup(android) {
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  page.on('pageerror',e=>errors.push(e.message));
  if (android) await page.addInitScript(()=>{
    window.ReviewDevice={
      loadPairing:()=>'',takeDOI:()=>'',
      begin:()=>{window.output='';return true;},append:data=>{window.output+=atob(data);return true;},finish:()=>true,
    };
  });
  await page.route('**/*',async route=>{
    const url=route.request().url();
    if (url.startsWith('https://www.googleapis.com/')) return drive(route);
    if (!android && url==='https://accounts.google.com/gsi/client') return route.fulfill({
      contentType:'text/javascript',body:`window.google={accounts:{oauth2:{initTokenClient:({callback,scope})=>({
        requestAccessToken:()=>callback({scope,access_token:'fake-token',expires_in:3600})})}}}`});
    const base=android?mobile:site;
    if (!url.startsWith(base)) { errors.push('Unexpected request'); return route.abort(); }
    const asset=url.slice(base.length).split('#')[0]||'index.html';
    const types={mjs:'text/javascript',js:'text/javascript',wasm:'application/wasm',svg:'image/svg+xml'};
    return route.fulfill({path:(android?'build/assets/':'../pages/dist/')+asset,contentType:types[asset.split('.').pop()]});
  });
  return page;
}
const loadFile=async(p,android)=>{
  await p.goto('about:blank');
  await p.goto(android?mobile+'index.html':site+'#drive');
  if (android) await click(p,'Drive');
  await p.getByLabel('Private library file').setInputFiles({name:'ReviewHunter-web-v1.json.gz',mimeType:'application/gzip',buffer:snapshot});
  await p.waitForFunction(()=>Alpine.$data(document.documentElement).portable);
  await idle(p);
};
const editNote=async(p,title,button)=>{
  await p.locator('article .row').first().click();
  await click(p,'Edit & take notes');
  await p.getByLabel('Notes',{exact:true}).fill(title);
  await click(p,button);
  await p.locator('dialog[open]').waitFor({state:'hidden'});
};
try {
  const app=await setup(true),web=await setup(false);
  await app.goto(mobile+'index.html');
  await click(app,'Drive');
  await click(app,'Connect through web app');
  const opener=app.getByRole('link',{name:'Open web app'});
  await opener.waitFor();
  const code=await app.locator('.phone-code').textContent();
  await web.goto(await opener.getAttribute('href'));
  await web.locator('#web-client').fill('123-web.apps.googleusercontent.com');
  await click(web,'Connect with Google');
  await click(web,'Use Web + Android sync');
  await web.locator('#verify').fill(code);
  await click(web,'Allow temporary access');
  const back=web.getByRole('link',{name:/Return to Android/});
  await back.waitFor();
  const intent=await back.getAttribute('href');
  assert(!intent.includes('fake-token'));
  await app.evaluate(data=>window.reviewSession(data),intent.split('/').pop().split('#')[0]);
  await idle(app);
  assert.equal(await app.locator('.library-title h1').innerText(),'Drive library');
  await editNote(app,'from Android','Save to Drive');
  await click(web,'Check now'); await idle(web);
  assert.deepEqual(await state(web),['from Android',false,1]);
  await click(web,'Close');
  await web.evaluate(async()=>{const a=Alpine.$data(document.documentElement); await a.star(a.items[0]);});
  await click(app,'Drive');await click(app,'Check now');await idle(app);
  assert.deepEqual(await state(app),['from Android',true,2]);
  assert.equal(files.size,2);
  for (const p of [web,app]) assert(!/fake-token|from Android/.test(await p.evaluate(()=>JSON.stringify(localStorage))));
  console.log('Passed browser handoff and two-way Drive changes with an unchanged snapshot');
  files.clear();
  await loadFile(app,true);
  await app.locator('.wordmark').click();
  await app.locator('.library-option[aria-pressed=true]').getByText('1 paper · 1 collection').waitFor();
  await click(app,'Close');
  await click(app,'Drive');
  await app.getByText('Saved offline').last().waitFor();
  assert.deepEqual(await app.locator('.import-stats strong').allTextContents(),['1','1','0']);
  await app.getByText('No edits since import').waitFor();
  await click(app,'Close');
  await editNote(app,'file edit','Save on device');
  await click(app,'Drive');await click(app,'Export changes');
  await app.waitForFunction(()=>window.output);
  const bytes=Buffer.from(await app.evaluate(()=>window.output));
  assert(!bytes.includes('file edit'));
  await loadFile(web,false);
  await click(web,'Manage Drive sync');
  const file={name:'ReviewHunter-changes.json',mimeType:'application/json',buffer:bytes};
  await web.getByLabel('Changes file').setInputFiles(file);
  await web.getByText('Merged 1 change set.').waitFor();
  await web.getByLabel('Changes file').setInputFiles(file);
  await web.getByText('Already up to date.').waitFor();
  assert.deepEqual(await state(web),['file edit',false,1]);
  await click(web,'Close');
  await web.evaluate(async()=>{const a=Alpine.$data(document.documentElement);await a.star(a.items[0]);});
  await click(web,'Manage Drive sync');
  const download=web.waitForEvent('download');
  await click(web,'Export changes');
  const buffer=await readFile(await (await download).path());
  await app.reload(); await idle(app);
  assert.equal(await app.locator('.library-title h1').innerText(),'My library');
  assert.deepEqual(await state(app),['file edit',false,1]);
  await click(app,'Drive');
  await app.getByLabel('Changes file').setInputFiles({...file,buffer});
  await app.getByText('Merged 1 change set.').waitFor();
  assert.deepEqual(await state(app),['file edit',true,2]);
  const fresh=gzipSync(JSON.stringify({format:1,sync,papers:[paper,
    {...paper,id:2,title:'A <scp>new</scp> paper',year:2026,collections:['Other'],pdfs:['c'.repeat(64)+'.pdf']}]}));
  const refresh=async buffer=>{
    await app.getByLabel('Updated library file').setInputFiles({name:'updated.json.gz',mimeType:'application/gzip',buffer});
    await idle(app);
  };
  await refresh(gzipSync(JSON.stringify({format:1,sync:{...sync,key:'12'.repeat(32)},papers:[]})));
  await app.getByText(/belongs to another library/).waitFor();
  assert.deepEqual(await state(app),['file edit',true,2]);
  await refresh(fresh);
  assert.deepEqual(await app.locator('.import-stats strong').allTextContents(),['2','2','1']);
  await click(app,'Close');
  await app.locator('article').getByText('A new paper').waitFor();
  await click(app,'Library settings');
  await app.getByRole('button',{name:/Export JSON/}).click();
  await app.waitForFunction(()=>window.output?.startsWith('['));
  const exported=await app.evaluate(()=>JSON.parse(window.output));
  assert.equal(exported.length,2);
  assert.equal(exported[0].note,'file edit');
  assert(!JSON.stringify(exported).includes(sync.key));
  await click(app,'Close');
  await app.locator('.wordmark').click();
  await app.getByRole('button',{name:/Sample library/}).click();
  await app.locator('.wordmark').click();
  await app.getByRole('button',{name:/My library.*Offline copy/}).click();
  await idle(app);
  assert.deepEqual(await state(app),['file edit',true,2]);
  await app.reload(); await idle(app);
  assert.equal(await app.locator('article').count(),2);
  await click(app,'Drive');await app.getByText('File & storage').click();
  await click(app,'Remove offline copy');
  await app.getByText(/Offline copy removed/).waitFor();
  await app.reload();await idle(app);
  assert.equal(await app.evaluate(()=>Alpine.$data(document.documentElement).portable),false);
  await loadFile(app,true);
  assert.deepEqual(await state(app),['file edit',true,2]);
  assert.equal(files.size,0);
  assert.deepEqual(errors,[]);
  console.log('Passed private file exchange in both directions, duplicate import and reopening');
} catch(error) {
  console.error(errors);
  throw error;
} finally { await browser.close(); }
