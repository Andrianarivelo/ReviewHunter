// Exercise the actual APK assets at the packaged origin, substituting only Android and Google.
import {chromium} from '../../pages/node_modules/playwright-core/index.mjs';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import {createHmac} from 'node:crypto';
import assert from 'node:assert/strict';

const origin='https://appassets.androidplatform.net';
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN ||
  ['/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync)});
const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
const errors=[];
const fixture={mode:'api',key:'ab'.repeat(32),pdfs:true,text:true,inbox:'ReviewHunter Inbox abcdef123456',receipts:{}};
const paper={id:17,title:'Desktop paper',authors:['Smith'],year:2025,keywords:['sleep'],collections:['Rest'],
  abstract:'Private abstract',journal:'Test',doi:'',fulltext:'',revision:'f'.repeat(64),note:'',pdfs:['b'.repeat(64)+'.pdf']};
const code='1,123-desk,test-only-secret,test-only-refresh,private';
const link='https://andrianarivelo.com/ReviewHunter/pair.html#pair='+code;
let version=1, saved, grants=0, pdf;
page.on('pageerror',err=>errors.push(err.message));
page.setDefaultTimeout(12000);
const click=name=>page.getByRole('button',{name,exact:true}).click();
const close=()=>click('Close');
const state=()=>page.evaluate(()=>{
  const app=Alpine.$data(document.documentElement);
  return [app.libraryName,app.pendingEdits,app.paired];
});
try {
  const producer=await browser.newPage();
  await producer.setContent('<title>Reference PDF</title><p>First page of a study</p><p style="page-break-before:always">Second page</p>');
  pdf=await producer.pdf();
  await producer.close();
  await page.addInitScript(()=>{
    // This stub mimics a persistent device key store, completely separate from localStorage.
    window.ReviewDevice={
      takeDOI:()=>{const id=window.shared;window.shared='';return id;},
      loadPairing:()=>window.name, savePairing:code=>{window.name=code;return true;}, forgetPairing:()=>{window.name='';},
      begin:name=>{window.file={name,bytes:''};return true;},
      append:chunk=>{window.file.bytes+=atob(chunk);return true;},finish:()=>{window.file.done=true;return true;},
      chooseFolder:()=>window.folderPicked(true), closeFolder:()=>{},
      manifestVersion:()=>'123456789:101',openFile:()=>true,closeFile:()=>{},
      readChunk:()=>{const data=window.folderBytes;window.folderBytes='';return data;},
    };
  });
  await page.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url());
    if (url.origin===origin && /^\/(python\/)?[a-zA-Z0-9._-]+$/.test(url.pathname)) {
      const ext=url.pathname.split('.').pop();
      const types={mjs:'text/javascript',js:'text/javascript',wasm:'application/wasm',svg:'image/svg+xml'};
      return route.fulfill({path:'build/assets'+url.pathname,contentType:types[ext]});
    }
    const headers={'Access-Control-Allow-Origin':'*'};
    if (req.method()==='OPTIONS') return route.fulfill({status:204,headers});
    if (url.href==='https://oauth2.googleapis.com/token') {
      const body=new URLSearchParams(req.postData());
      assert.equal(body.get('refresh_token'),'test-only-refresh');
      grants++;
      return route.fulfill({headers,json:{access_token:'test-access',expires_in:3600}});
    }
    if (url.hostname!=='www.googleapis.com') {
      errors.push('Unexpected request: '+url.origin); return route.abort();
    }
    assert.equal(req.headers().authorization,'Bearer test-access');
    if (req.method()==='POST') {
      const boundary=req.headers()['content-type'].split('boundary=')[1];
      const envelope=JSON.parse(req.postData().split('--'+boundary)[2].split('\r\n\r\n')[1]);
      assert.equal(envelope.mac,createHmac('sha256',Buffer.from(fixture.key,'hex')).update(envelope.payload).digest('hex'));
      saved=JSON.parse(envelope.payload);
      return route.fulfill({headers,json:{id:'saved'}});
    }
    if (url.pathname.endsWith('/about')) return route.fulfill({headers,json:{user:{emailAddress:'test@example.com'}}});
    if (url.pathname.endsWith('/private')) return route.fulfill({headers,json:{ownedByMe:true,shared:false,trashed:false}});
    if (url.pathname.endsWith('/pdf')) return route.fulfill({headers,contentType:'application/pdf',body:pdf});
    if (url.pathname.endsWith('/manifest')) return route.fulfill({headers,contentType:'application/gzip',
      body:gzipSync(JSON.stringify({format:1,sync:fixture,papers:[paper]}))});
    const q=url.searchParams.get('q');
    assert.match(q,/'private' in parents/);
    const id=q.includes('.pdf')?'pdf':'manifest';
    return route.fulfill({headers,json:{files:[{id,ownedByMe:true,shared:false,parents:['private'],
      version:String(version),modifiedTime:'2026-03-01T10:01:00Z'}]}});
  });
  await page.goto(origin+'/index.html');
  await page.locator('article').first().waitFor();
  for (const width of [320,390,800]) {
    await page.setViewportSize({width,height:844});
    assert.ok(await page.locator(".library-list").evaluate(el=>el.clientWidth===el.scrollWidth),String(width));
    // The artwork deliberately bleeds beyond the hero. All controls must fit.
    assert.ok(await page.locator('.shelf').evaluate(el=>{
      const shelf=el.getBoundingClientRect();
      return [...el.querySelectorAll('button')].every(button=>{
        const rect=button.getBoundingClientRect();
        return rect.top>=shelf.top && rect.bottom<=shelf.bottom && rect.right<=shelf.right;
      });
    }),'Library header clipped at '+width);
  }
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
  await page.waitForFunction(()=>document.documentElement.classList.contains('dark'));
  assert.equal(await page.locator('.twinkle').first().evaluate(el=>getComputedStyle(el).animationName),'none');
  await click('Switch to light mode');
  await page.reload();
  await page.locator('article').first().waitFor();
  assert.equal(await page.locator('html').evaluate(el=>el.classList.contains('dark')),false);
  await click('Library settings'); await click('System');
  await page.waitForFunction(()=>document.documentElement.classList.contains('dark'));
  await page.emulateMedia({colorScheme:'light',reducedMotion:'no-preference'});
  await page.waitForFunction(()=>!document.documentElement.classList.contains('dark'));
  await close();
  console.log('Passed automatic and manual themes, restart and reduced motion');
  await page.evaluate(()=>{window.shared='10.1000/test';window.reviewShare();});
  assert.equal(await page.locator('input[placeholder^="10."]').inputValue(),'10.1000/test');
  await close();
  await click('Collections');
  await page.locator('.choices button').nth(1).click();
  await page.locator('.collection-title').waitFor();
  await click('Library');
  const kinds=await page.evaluate(()=>Alpine.$data(document.documentElement).insightKinds);
  assert.equal(kinds.length,15);
  for (const {id,label} of kinds) {
    await click('Insights');
    await page.locator('.views').getByRole('button',{name:label,exact:true}).click();
    await page.locator('[data-view="'+id+'"]').waitFor();
    await page.waitForFunction(()=>!Alpine.$data(document.documentElement).insight.loading);
    assert.equal(await page.locator('.insight-notice').isVisible(),false,label);
    assert.ok(await page.locator('.insight-view').evaluate(el=>el.scrollWidth<=el.clientWidth+1),label);
    if (id==='trends') {
      await click('Export');
      await page.locator('.insight-export-menu button',{hasText:'PNG'}).click();
      await page.waitForFunction(()=>window.file?.bytes.slice(1,4)==='PNG');
    }
  }
  console.log('Passed all 15 Insights views, narrow layout, collections and PNG export');
  await click('Library');
  await click('Add papers');
  await page.locator('input[type=file]').setInputFiles({name:'study.pdf',mimeType:'application/pdf',buffer:pdf});
  await page.locator('.library-title h1',{hasText:'My library'}).waitFor();
  await page.reload();
  await page.locator('article .row').click();
  await click('Open PDF');
  await page.getByText('1 / 2',{exact:true}).waitFor();
  await click('Next page');
  await click('Zoom in');
  await page.waitForFunction(()=>document.querySelector('#reader canvas').width>390);
  await click('Save PDF');
  await page.waitForFunction(()=>window.file?.bytes.startsWith('%PDF'));
  await click('Close PDF');
  await click('Edit & take notes');
  await page.getByLabel('Notes',{exact:true}).fill('A private note');
  await click('Save changes');
  await click('Star paper');
  await click('Starred');
  await page.getByLabel('Search papers').fill('private note');
  assert.equal(await page.locator('article .row').count(),1);
  await click('Library settings');
  await page.getByText('Dark mode').click();
  assert.equal(await page.locator('html').evaluate(el=>el.classList.contains('dark')),true);
  await page.getByRole('button',{name:/Export JSON/}).click();
  await page.waitForFunction(()=>window.file?.done && window.file.name.endsWith('.json'));
  assert.equal(await page.evaluate(()=>JSON.parse(window.file.bytes)[0].note),'A private note');
  await close();
  console.log('Passed persistent local PDF, reader, notes, stars, search and JSON export');

  await click('Drive');
  await page.getByText('Paste a pairing link').click();
  await page.getByLabel('Desktop pairing link').fill('https://example.org/#pair='+code);
  await click('Pair phone');
  assert.equal(grants,0);
  assert.equal((await state())[2],false);
  // Feed the real desktop encoder's output through the camera scanner.
  await page.evaluate(await readFile('../doi_hunter_web/static/vendor/qrcode.js','utf8'));
  await page.evaluate(async link=>{
    const qr=window.qrcode(0,'L');qr.addData(link);qr.make();
    const image=new Image();
    image.src=qr.createDataURL(8);
    await image.decode();
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=image.width;
    navigator.mediaDevices.getUserMedia=async()=>{
      const stream=canvas.captureStream(10);
      setTimeout(()=>canvas.getContext('2d').drawImage(image,0,0),100);
      return stream;
    };
  },link);
  await click('Scan QR code');
  await page.getByText('Desktop paper',{exact:true}).waitFor();
  await page.reload();
  await page.getByText('Desktop paper',{exact:true}).click();
  assert.equal(await page.locator('html').evaluate(el=>el.classList.contains('dark')),true);
  assert.equal(grants,2);
  assert.equal(await page.evaluate(()=>location.hash),'');
  assert.deepEqual(await page.evaluate(()=>({...localStorage})),{[fixture.inbox]:'[]','reviewhunter-appearance':'dark'});
  await page.locator('button:visible',{hasText:'Open PDF'}).click();
  await page.getByText('1 / 2',{exact:true}).waitFor();
  await click('Close PDF');
  await click('Edit & take notes');
  await page.getByLabel('Notes',{exact:true}).fill('From phone');
  await click('Send to desktop');
  await page.locator('.queue-notice').waitFor();
  assert.deepEqual(saved.changes,[{action:'edit',id:17,base:paper.revision,values:{note:'From phone'}}]);
  version++;fixture.receipts[saved.id]='ok';paper.note='From phone';paper.title='Confirmed paper';
  await click('Drive');await click('Check now');
  await page.waitForFunction(()=>!Alpine.$data(document.documentElement).syncing);
  assert.deepEqual(await state(),['Desktop library',0,true]);
  await click('Unpair this phone');
  await page.reload();
  await page.locator('article .row').waitFor();
  assert.deepEqual(await state(),['My library',0,false]);
  assert.equal(grants,2);
  console.log('Passed QR pairing, automatic Drive reconnect, PDF, signed edit, receipt and unpair');
  await click('Drive');
  await page.getByText('Other connection options').click();
  await page.evaluate(bytes=>window.folderBytes=bytes,gzipSync(JSON.stringify({format:1,sync:{...fixture,mode:'folder'},papers:[paper]})).toString('base64'));
  await click('Open synced folder');
  await page.getByText('Confirmed paper',{exact:true}).waitFor();
  await click('Star paper');
  await page.waitForFunction(()=>window.file?.done && window.file.name.startsWith('rh-edit-'));
  assert.equal(await page.evaluate(()=>JSON.parse(JSON.parse(window.file.bytes).payload).changes[0].values.starred),true);
  assert.deepEqual(errors,[]);
  console.log('Passed folder sync, library isolation and error checks');
} catch (error) {
  console.error(errors,await page.locator('body').innerText().then(s=>s.slice(-700)));
  throw error;
} finally { await browser.close(); }
