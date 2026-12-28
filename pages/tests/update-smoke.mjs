import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

// A returning browser keeps the site in its offline cache. Two things must hold after a
// deployment, and neither shows in a fresh browser profile:
//   1. a pairing opened from the desktop app works at once, even when the cached copy of the
//      site is older than pairing itself;
//   2. an open page moves to the new version by itself instead of waiting for every tab to close.
// `site` is the test server's switch: {root: folder served, worker: text served as sw.js or null}.
export async function updateSmoke(browser, home, site) {
  const code='1,123-desk,test-only-secret,test-only-refresh,private';
  const built=site.root;

  // The site as it was before pairing existed: a page that ignores pairing codes, kept by the
  // offline worker of that time (today's worker without the immediate takeover).
  const current=await readFile('offline.js','utf8');
  const former=current.replace('.then(() => self.skipWaiting())','');
  assert.notEqual(former,current);
  const old=await mkdtemp(join(tmpdir(),'reviewhunter-old-site-'));
  await writeFile(join(old,'index.html'),
    '<!doctype html><title>Old site</title><script>navigator.serviceWorker.register("./sw.js")</script>');
  await writeFile(join(old,'sw.js'),'const version = "old";\nconst files = ["index.html"];\n'+former);

  const context=await browser.newContext();
  // Google answers "access granted; the paired folder exists but holds no library yet": the
  // browser stays paired and waits for the desktop app.
  const cors={'Access-Control-Allow-Origin':'*'};
  await context.route('https://oauth2.googleapis.com/token',route=>route.fulfill({headers:cors,
    json:{access_token:'test-only-token',expires_in:3600}}));
  await context.route('https://www.googleapis.com/**',route=>{
    const folders=new URL(route.request().url()).searchParams.get('q')?.includes('google-apps.folder');
    return route.fulfill({headers:cors,json:{files:folders ?
      [{id:'private',name:'ReviewHunter Web 0123456789ab',ownedByMe:true,shared:false}] : []}});
  });
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  const state=()=>page.evaluate(async()=>{
    const data=Alpine.$data(document.documentElement);
    return {paired:data.paired,hash:location.hash,path:location.pathname,
      stored:localStorage.getItem('reviewhunter-pairing'),handoff:sessionStorage.getItem('reviewhunter-pair-new'),
      caches:(await caches.keys()).map(name=>name.split(':').pop())};
  });

  // 1. The old site is installed, then the new one is deployed. A plain visit still shows the
  //    old copy (that is the trap), but the pairing page comes from the network and repairs it.
  site.root=old;
  await page.goto(home);
  await page.waitForFunction(()=>navigator.serviceWorker.controller!==null);
  site.root=built;
  await page.goto(home);
  assert.equal(await page.title(),'Old site');
  await page.goto(home+'pair.html#pair='+code);
  await page.locator('.rh-trend').waitFor();
  let now=await state();
  assert.deepEqual([now.paired,now.hash,now.path,now.stored,now.handoff],[true,'','/ReviewHunter/',code,null]);
  // The current worker installs in the background (it downloads the whole site), then takes
  // charge of the page and is the only version left.
  await page.waitForFunction(()=>navigator.serviceWorker.controller!==null);
  await page.waitForFunction(async()=>(await caches.keys()).length===1);
  now=await state();
  assert.ok(now.caches[0]!=='old' && /^[0-9a-f]{20}$/.test(now.caches[0]),now.caches.join());

  // 2. The next deployment: the open page reloads once on the new version and stays paired.
  //    The Drive panel is open here (no library published yet): the reload waits for it to close.
  await page.locator('dialog[open]').waitFor();
  await page.evaluate(()=>{ window.beforeUpdate=true; });
  site.worker=(await readFile(built+'/sw.js','utf8')).replace(/const version = "[0-9a-f]+"/,'const version = "next"');
  assert.ok(site.worker.includes('"next"'));
  await page.evaluate(async()=>{ await (await navigator.serviceWorker.getRegistration()).update(); });
  await page.waitForFunction(async()=>(await caches.keys()).some(name=>name.endsWith(':next')));
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(()=>window.beforeUpdate),true);    // Not behind an open dialog.
  await page.getByRole('button',{name:'Close',exact:true}).click();
  await page.waitForFunction(()=>!window.beforeUpdate && !!window.Alpine);
  await page.locator('.rh-trend').waitFor();
  await page.waitForFunction(async()=>(await caches.keys()).length===1);
  now=await state();
  assert.deepEqual([now.caches,now.paired,now.stored],[['next'],true,code]);
  // One reload, not a loop: the page now stays as it is.
  await page.evaluate(()=>{ window.afterUpdate=true; });
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(()=>window.afterUpdate),true);
  assert.deepEqual(errors,[]);
  site.worker=null;
  await context.close();

  // 3. Same as 1 for someone who visited minutes before the deployment: the browser's ordinary
  //    cache still holds the old page as fresh. Nothing is intercepted in this context, because
  //    interception switches that cache off. A system proxy can ignore Chromium's host
  //    resolver rules, so also keep the synthetic pairing away from Google at the Fetch API.
  const plain=await browser.newContext();
  await plain.addInitScript(()=>{
    const request=window.fetch.bind(window);
    window.fetch=(url,options)=>new URL(url.url||url,location.href).origin===location.origin
      ? request(url,options) : Promise.reject(new TypeError('Offline'));
  });
  const visitor=await plain.newPage();
  site.root=old;
  await visitor.goto(home);
  await visitor.waitForFunction(()=>navigator.serviceWorker.controller!==null);
  site.root=built;
  await visitor.goto(home+'pair.html#pair='+code);
  await visitor.locator('.rh-trend').waitFor();
  assert.deepEqual(await visitor.evaluate(()=>[Alpine.$data(document.documentElement).paired,
    location.pathname+location.hash,localStorage.getItem('reviewhunter-pairing')]),[true,'/ReviewHunter/',code]);
  await plain.close();
  console.log('Passed pairing over an older cached site and automatic update after a deployment');
}
