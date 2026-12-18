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
  await page.context().route('https://www.googleapis.com/**',async route=>{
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
  // The default panel only points at the desktop app. The form is the manual fallback.
  await page.getByText('Open my library online').waitFor();
  await page.getByText('Connect by hand instead').click();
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
  await pairSmoke(page, button, state=>{ expired=state; });
}

// The desktop app hands over a pairing link. The site must follow it with no client ID,
// no Google sign-in window and no click, and keep following after a reload.
async function pairSmoke(page, button, expire) {
  // What the desktop app appends to the site address: format, client, secret, refresh token, folder.
  const code='1,123-desk,test-only-secret,test-only-refresh,private';
  const app=()=>page.evaluate(()=>{
    const data=Alpine.$data(document.documentElement);
    return {library:data.libraryName,papers:data.items.length,session:data.driveSession,paired:data.paired,
      hash:location.hash,dialog:!!document.querySelector('dialog[open]'),gsi:!!window.google?.accounts,
      stored:JSON.stringify(localStorage)};
  });
  let grants=0, revoked=false;
  await page.context().route('https://oauth2.googleapis.com/token',route=>{
    const form=new URLSearchParams(route.request().postData());
    assert.equal(form.get('grant_type'),'refresh_token');
    assert.equal(form.get('refresh_token'),'test-only-refresh');
    assert.equal(form.get('client_secret'),'test-only-secret');
    const headers={'Access-Control-Allow-Origin':'*'};
    if (revoked) return route.fulfill({headers,status:400,json:{error:'invalid_grant'}});
    grants++;
    return route.fulfill({headers,json:{access_token:'test-only-token',expires_in:3600}});
  });
  expire(false);
  const home=page.url().split('#')[0];

  // 1. The link of the QR code: the pairing page takes the code, then the library is there.
  await page.goto('about:blank');
  await page.goto(home+'pair.html#pair='+code);
  await page.locator('.rh-trend').waitFor();
  let now=await app();
  assert.deepEqual([now.library,now.papers,now.session,now.paired,now.hash,now.dialog,now.gsi],
    ['Desktop library',1,'paired',true,'',false,false]);
  assert.equal(grants,1);
  // The pairing code is the only stored credential. Access tokens and papers stay in memory.
  assert.ok(now.stored.includes(code) && !now.stored.match(/test-only-token|Updated by desktop|reader@example.com/));

  // 2. A later visit: nothing to click, no Google sign-in script.
  await page.reload();
  await page.locator('.rh-trend').waitFor();
  now=await app();
  assert.deepEqual([now.library,now.papers,now.session,now.dialog,now.gsi],['Desktop library',1,'paired',false,false]);
  assert.equal(grants,2);
  await page.locator('nav button').first().click();
  assert.match(await page.locator('article .row').innerText(),/Updated by desktop/);

  // 3. Drive refuses the access token once: the session renews it and carries on.
  expire(true);
  const renewed=page.waitForRequest('https://oauth2.googleapis.com/token');
  await button('Manage Drive sync').click();
  await button('Check now').click();
  await renewed;
  await page.getByText(/Drive access expired/).waitFor();
  assert.equal(grants,3);
  assert.ok((await app()).stored.includes(code));     // A refusal by Drive does not erase the pairing.
  expire(false);
  await button('Open my desktop library').click();
  await page.getByText('Desktop connected · 1 paper').waitFor();

  // Leaving through the library menu lasts for this page: returning to the tab does not undo it.
  await page.locator('.mode-trigger').click();
  await button('Browser library').click();
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(400);
  now=await app();
  assert.ok(now.library!=='Desktop library' && now.paired && now.stored.includes(code));
  assert.equal(grants,4);
  await button('Connect Drive').click();
  await button('Open my desktop library').click();
  await page.getByText('Desktop connected · 1 paper').waitFor();

  // 4. Unpairing is the user's decision and erases the stored code.
  await button('Manage Drive sync').click();
  await page.getByText('Paired with your desktop app').waitFor();
  await button('Unpair this browser').click();
  now=await app();
  assert.ok(!now.stored.includes(code) && !now.paired && now.library!=='Desktop library');
  await page.reload();
  await page.locator('.rh-trend').waitFor();
  assert.notEqual((await app()).library,'Desktop library');

  // The desktop app's own way ("Open my library online"): it opens the pairing page and sends
  // the code as a message. No address ever contains the code.
  const [tab]=await Promise.all([page.context().waitForEvent('page'),page.evaluate(()=>{
    window.pairTab=window.open('pair.html','_blank');
    window.pairTab.opener=null;
  })]);
  const addresses=[];
  tab.on('framenavigated',frame=>addresses.push(frame.url()));
  await tab.waitForLoadState();
  // A message from any other website is ignored: the page keeps waiting.
  await tab.evaluate(code=>dispatchEvent(new MessageEvent('message',
    {origin:'https://example.com',data:{reviewhunter:'pair',code}})),code);
  await tab.waitForTimeout(300);
  assert.ok(tab.url().endsWith('pair.html'));
  // The desktop app repeats its message until the page answers.
  assert.equal(await page.evaluate(code=>new Promise(resolve=>{
    const tab=window.pairTab;
    const repeat=setInterval(()=>tab.postMessage({reviewhunter:'pair',code},location.origin),100);
    addEventListener('message',event=>{
      if (event.source!==tab || event.data?.reviewhunter!=='paired') return;
      clearInterval(repeat);
      resolve(true);
    });
  }),code),true);
  await tab.getByText('Desktop connected · 1 paper').waitFor();
  now=await tab.evaluate(()=>{
    const data=Alpine.$data(document.documentElement);
    return {library:data.libraryName,paired:data.paired,path:location.pathname+location.hash,
      handoff:sessionStorage.getItem('reviewhunter-pair-new'),stored:localStorage.getItem('reviewhunter-pairing')};
  });
  assert.deepEqual(now,{library:'Desktop library',paired:true,path:'/ReviewHunter/',handoff:null,stored:code});
  assert.ok(addresses.length && addresses.every(address=>!address.includes('pair=')));
  await tab.close();

  // 5. A link pasted into the open tab works too, and leaves the address bar at once.
  await page.goto(home+'#pair='+code);
  await page.getByText('Desktop connected · 1 paper').waitFor();
  now=await app();
  assert.deepEqual([now.library,now.hash,now.paired],['Desktop library','',true]);

  // 6. The desktop disconnected Google: the pairing is erased and the panel says what to do.
  revoked=true;
  await page.reload();
  await page.locator('.rh-trend').waitFor();
  now=await app();
  assert.ok(!now.stored.includes(code) && !now.paired && now.library!=='Desktop library');
  await button('Connect Drive').click();
  await page.getByText(/no longer paired/).waitFor();
  await button('Close').click();
  // A damaged link is refused without touching Google.
  await page.goto('about:blank');
  await page.goto(home+'#pair='+code.slice(0,30));
  await page.getByText(/pairing link is incomplete/).waitFor();
  assert.equal((await app()).hash,'');
  console.log('Passed pairing link, handover by message, silent reconnection, token renewal, unpairing and revoked access');
}
