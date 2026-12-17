import {gzipSync} from 'node:zlib';
import {createHmac} from 'node:crypto';
import assert from 'node:assert/strict';

// Intercept the Google boundary only. Alpine, the worker, signing, preview and
// refresh run as built. No client, account or service is required by CI.
export async function driveSmoke(page, button) {
  const sync={mode:'api',key:'ef'.repeat(32),pdfs:true,text:true,inbox:'ReviewHunter Inbox 123456789012',receipts:{}};
  const paper={id:4,revision:'b'.repeat(64),title:'Private sleep paper',journal:'Test',year:2026,authors:['A Smith'],
    keywords:['sleep'],collections:['Home'],note:'',doi:'',abstract:'We tested whether sleep improves memory.',
    fulltext:'',pdfs:['b'.repeat(64)+'.pdf'],terms:['topic']};
  let version=1, downloads=0, reads=0, latest, expired=false, published=false;
  await page.context().setOffline(false);
  await page.setViewportSize({width:1250,height:840});
  await page.evaluate(()=>{
    const interval=window.setInterval;
    window.signIns=0;
    window.setInterval=(cb,ms)=>ms===60000 ? (window.syncTick=cb,0) :
      ms===15000 ? (window.discoveryTick=cb,0) : interval(cb,ms);
  });
  await page.route('https://accounts.google.com/gsi/client',route=>route.fulfill({
    contentType:'text/javascript',body:`window.google={accounts:{oauth2:{initTokenClient:({callback,scope})=>({
      requestAccessToken:()=>{ window.signIns++; callback({scope,access_token:'test-only-token',expires_in:3600}) }})}}}`,
  }));
  await page.route('https://www.googleapis.com/**',async route=>{
    const req=route.request(), url=new URL(req.url());
    if (req.method()==='OPTIONS') return route.fulfill({status:204});
    assert.equal(req.headers().authorization,'Bearer test-only-token');
    assert.ok(!url.href.includes('test-only-token'));
    const res={headers:{'Access-Control-Allow-Origin':'*'}};
    if (expired) return route.fulfill({...res,status:401});
    if (url.pathname.endsWith('/about')) return route.fulfill({...res,json:{user:{emailAddress:'reader@example.com'}}});
    if (req.method()==='POST') {
      assert.equal(url.pathname,'/upload/drive/v3/files');
      const [_,head,body]=req.postData().split('--'+req.headers()['content-type'].split('boundary=')[1]);
      const metadata=JSON.parse(head.split('\r\n\r\n')[1]);
      const envelope=JSON.parse(body.split('\r\n\r\n')[1]);
      assert.equal(envelope.mac,createHmac('sha256',Buffer.from(sync.key,'hex')).update(envelope.payload).digest('hex'));
      latest=JSON.parse(envelope.payload);
      assert.equal(metadata.name,'rh-edit-'+latest.id+'.json');
      assert.deepEqual(metadata.parents,['private']);
      return route.fulfill({...res,json:{id:'saved'}});
    }
    if (url.pathname.endsWith('/private')) return route.fulfill({...res,json:{ownedByMe:true,shared:false,trashed:false}});
    if (url.searchParams.get('alt')==='media') {
      downloads++;
      return route.fulfill({...res,contentType:'application/gzip',body:gzipSync(JSON.stringify({format:1,sync,papers:[paper]}))});
    }
    const q=url.searchParams.get('q');
    if (q?.includes('name contains')) return route.fulfill({...res,json:{files:reads===1?[]:[
      {id:'private',name:'ReviewHunter Web abcdef123456',ownedByMe:true,shared:false}]}});
    if (q?.includes("mimeType = 'application/pdf'")) return route.fulfill({...res,json:{files:[{createdTime:'2026-03-01T10:00:00Z'}]}});
    reads++;
    if (!published) return route.fulfill({...res,json:{files:[]}});
    return route.fulfill({...res,json:{files:[{id:'manifest',ownedByMe:true,shared:false,parents:['private'],version:String(version),
      modifiedTime:'2026-03-01T10:01:00Z'}]}});
  });
  await button('Connect Drive').click();
  await page.locator('#web-client').fill('123-web.apps.googleusercontent.com');
  await button('Connect with Google').click();
  await page.getByText('reader@example.com').waitFor();
  await page.getByText('Waiting for desktop',{exact:true}).waitFor();
  const status=page.locator('.sync-status');
  assert.match(await status.innerText(),/Connected/);
  await button('Check now').click();
  await page.waitForFunction(()=>!Alpine.$data(document.documentElement).syncing);
  await page.getByText('Folder found',{exact:true}).waitFor();
  await page.getByText(/Latest PDF in Drive/).waitFor();
  await button('Close').click();
  await page.evaluate(()=>window.discoveryTick());
  assert.equal(reads,2);
  await button('Manage Drive sync').click();
  await page.getByText('Folder found',{exact:true}).waitFor();
  published=true;
  await page.evaluate(()=>window.discoveryTick());
  await page.waitForFunction(()=>window.syncTick);
  assert.equal(await page.evaluate(()=>window.signIns),1);
  await button('Manage Drive sync').click();
  await status.getByText('1 paper',{exact:true}).waitFor();
  assert.ok(!(await page.locator('.sync-panel').innerText()).includes('is not defined'));
  assert.ok(await page.locator('.sync-panel dd').last().innerText());
  await button('Close').click();
  await page.evaluate(()=>window.syncTick());
  await page.waitForFunction(()=>!Alpine.$data(document.documentElement).syncing);
  assert.ok(reads>=2);
  assert.equal(downloads,1);
  await page.locator('nav button').first().click();
  await page.locator('article .row').first().click();
  await button('Edit & take notes').click();
  await page.getByLabel('Title',{exact:true}).fill('Changed in browser');
  await button('Send to desktop').click();
  await page.locator('.queue-notice').waitFor();
  assert.deepEqual(latest.changes,[{action:'edit',id:4,base:paper.revision,values:{title:'Changed in browser'}}]);
  assert.match(await page.locator('article .row').innerText(),/Changed in browser/);
  version++;
  sync.receipts[latest.id]='ok';
  paper.title='Updated by desktop';
  await page.evaluate(()=>window.syncTick());
  await page.getByText('Updated by desktop',{exact:true}).waitFor();
  assert.equal(await page.locator('.queue-notice').isVisible(),false);
  assert.ok(!(await page.evaluate(()=>JSON.stringify(localStorage))).match(/test-only-token|reader@example.com|Changed in browser|Updated by desktop/));
  expired=true;
  await page.evaluate(()=>window.syncTick());
  await page.getByText(/Drive access expired/).waitFor();
  await button('Close').click();
  await page.locator('nav button').first().click();
  assert.match(await page.locator('article .row').innerText(),/Sleep and memory/);
  console.log('Passed sign-in, Drive reads, signed web edits, automatic refresh, expiry and library isolation');
}
