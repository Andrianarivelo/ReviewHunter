import {driveSmoke} from './drive-smoke.mjs';
import {updateSmoke} from './update-smoke.mjs';
// Exercise a real project subpath with no API server and without outside services.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const types = {js:'text/javascript',mjs:'text/javascript',html:'text/html',css:'text/css',
  json:'application/json',wasm:'application/wasm',woff2:'font/woff2',svg:'image/svg+xml'};
// What the server publishes. The update test swaps the folder (an older site) and the offline
// worker (a later deployment) to play a returning visitor.
const site = {root:'dist', worker:null};
// Optional delay of every answer, in milliseconds, to play a slow host or a slow machine
// (SMOKE_DELAY_MS=150 npm run smoke). Timing mistakes in the tests show up this way.
const DELAY_MS = Number(process.env.SMOKE_DELAY_MS || 0);
const server = createServer(async (req,res)=>{
  const path = req.url.slice('/ReviewHunter/'.length) || 'index.html';
  if (!req.url.startsWith('/ReviewHunter/') || !/^[a-zA-Z0-9._/-]+$/.test(path) || path.includes('..')) {
    res.writeHead(404).end(); return;
  }
  try {
    if (DELAY_MS) await new Promise(resolve=>setTimeout(resolve,DELAY_MS));
    const bytes = path==='sw.js' && site.worker ? Buffer.from(site.worker) : await readFile(site.root+'/'+path);
    // Same freshness as the real host (GitHub Pages): browsers may reuse a file for ten minutes.
    res.writeHead(200,{'Content-Type':types[path.split('.').pop()] || 'application/octet-stream',
      'Cache-Control':'max-age=600'}).end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
try {
  const executablePath = process.env.CHROME_BIN || ['/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync);
  // Google is unreachable for anything a test does not intercept: no check can leave this machine.
  browser = await chromium.launch({executablePath,
    args:['--host-resolver-rules=MAP *.googleapis.com 127.0.0.1, MAP accounts.google.com 127.0.0.1']});
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror',err=>errors.push(err.message));
  const button = name=>page.getByRole('button',{name,exact:true});
  const home = `http://127.0.0.1:${server.address().port}/ReviewHunter/`;
  await page.goto(home);
  await page.locator('.rh-trend').waitFor();
  await page.waitForFunction(()=>navigator.serviceWorker.controller !== null);
  await page.context().setOffline(true);
  await page.reload();
  await page.locator('.rh-trend').waitFor();
  await page.locator('.rh-point').first().press('Enter');
  await page.locator('.graph-paper-link').first().waitFor();
  await button('Close evidence').click();
  // Everything in these metadata views, including image exports, must work offline.
  page.setDefaultTimeout(9000);
  const open=name=>page.getByRole('navigation').getByRole('button',{name,exact:true}).click();
  const switchTo=name=>page.locator('.rs-switch').getByRole('button',{name,exact:true}).click();
  async function checkChart(selector,format) {
    const point=page.locator('.rs-plot:visible '+selector).first();
    await page.mouse.move(2,2);
    await point.scrollIntoViewIfNeeded();
    await point.focus();
    await page.locator('.rs-tooltip').waitFor();
    await point.press('Enter');
    await page.locator('.graph-paper-link').first().waitFor();
    await button('Close evidence').click();
    await page.setViewportSize({width:390,height:844});
    const plot=page.locator('.rs-plot:visible');
    assert.equal(await plot.count(),1);
    assert.ok(await plot.evaluate(el=>el.getBoundingClientRect().right<=innerWidth));
    assert.ok(await page.locator('.insight-view').evaluate(el=>el.clientWidth===el.scrollWidth));
    await button('Export').click();
    const [download]=await Promise.all([page.waitForEvent('download'),button(format).click()]);
    const bytes=await readFile(await download.path());
    if (format.startsWith('PNG')) {
      assert.equal(bytes.toString('ascii',1,4),'PNG');
      assert.equal(bytes.readUInt32BE(16),2160);
    } else if (format.startsWith('CSV')) assert.match(bytes.toString(),/shared_papers.*lift/);
    else assert.equal(JSON.parse(bytes).table[0][3],'cosine_similarity');
    await page.setViewportSize({width:1280,height:800});
  }
  await page.goto(page.url()+'#insights/trends');
  await page.reload();
  await page.locator('.rs-band:visible').first().waitFor();
  // Neural insights, still offline: the network trains in a worker served from the offline cache,
  // then the four views draw the sample library and export their table and figure.
  const neural = {'Knowledge map':'.nn-dot','Synthesis':'.nn-card','Hidden links':'.nn-pair','Reading guide':'.nn-stop'};
  for (const [name,selector] of Object.entries(neural)) {
    await page.getByRole('navigation').getByRole('button',{name,exact:true}).click();
    await page.locator(selector).first().waitFor();
    assert.equal(await page.locator('.insight-notice').isVisible(),false);
  }
  assert.equal(await page.locator('.nn-stop').count(),await page.locator('.nn-stepper span').textContent().then(text=>parseInt(text)));
  await page.getByRole('navigation').getByRole('button',{name:'Knowledge map',exact:true}).click();
  assert.equal(await page.locator('.nn-dot').count(),173);
  assert.ok(await page.evaluate(()=>performance.getEntriesByType('resource').filter(entry=>entry.name.endsWith('/neural.js')).length)>=2,
    'the network is trained in a worker');
  await page.locator('.nn-dot').first().hover();
  assert.ok((await page.locator('.rs-tooltip').textContent()).includes('theme'));
  assert.ok(await page.locator('.nn-dot.rs-dim').count()>0);
  await page.locator('.nn-stepper button').first().click();
  assert.equal(await page.locator('.nn-tag').count(),7);
  for (const format of ['CSV','PNG']) {
    await button('Export').click();
    const [download] = await Promise.all([page.waitForEvent('download'),page.locator('.insight-export-menu button',{hasText:format}).click()]);
    const bytes = await readFile(await download.path());
    if (format==='CSV') assert.match(bytes.toString(),/paper_id.*theme_name.*nearest_paper_ids/);
    else assert.equal(bytes.subarray(1,4).toString(),'PNG');
  }
  await page.getByRole('navigation').getByRole('button',{name:'Topic trends',exact:true}).click();
  await page.locator('.rs-band:visible').first().waitFor();
  await page.evaluate(()=>history.replaceState(null,'',location.pathname));
  await switchTo('Share');
  await switchTo('Title words');
  await switchTo('Rising');
  await checkChart('.rs-mark','PNG · current view');
  await open('Research connections');
  await switchTo('Authors');
  await switchTo('Lift');
  await checkChart('.rs-flow','CSV · scoped data');
  await open('Similar papers');
  const firstTitle=await page.locator('.rs-match-body strong').first().textContent();
  await button('Use paper 1 as reference').click();
  assert.equal(await page.locator('.rs-reference').textContent(),firstTitle);
  await page.locator('.rs-picker input').fill('Giuditta');
  await page.locator('.rs-picker select').selectOption({index:1});
  await page.waitForFunction(()=>document.querySelector('.rs-reference')?.textContent.includes('sequential hypothesis'));
  await switchTo('Titles');
  await checkChart('.rs-satellite','JSON · scoped data');
  await page.locator('.rs-match-body').first().click();
  const next=await page.locator('.graph-paper-title').last().textContent();
  await page.locator('.graph-paper-link').last().click();
  await button('Find similar papers').click();
  assert.equal(await page.locator('.rs-reference').textContent(),next);
  await open('Overview');

  await button('Add papers').click();
  await page.locator('input[type=file]').setInputFiles({
    name:'papers.csv',mimeType:'text/csv',
    buffer:Buffer.from('title,year,journal,authors,keywords,abstract\nSleep and memory,2023,Test,Smith,sleep;memory,We tested whether sleep improves memory in rats.\n'),
  });
  await page.locator('article').waitFor();
  await page.reload();
  await page.locator('.rh-trend').waitFor();
  assert.equal(await page.locator('.rh-metric b').first().textContent(),'1');
  // With one paper the neural views say that the selection is too small, in a panel like any other view.
  for (const name of ['Timeline','Topic trends','Research connections','Similar papers','Journals','Authors','Concepts','Words','Goals','Methodology',
                      'Knowledge map','Synthesis','Hidden links','Reading guide']) {
    await page.getByRole('navigation').getByRole('button',{name,exact:true}).click();
    await page.locator('.insight-loading').waitFor({state:'hidden'});
    assert.equal(await page.locator('.insight-notice').isVisible(),false);
    await page.locator('.rh-panel:visible, #insight-svg [data-index]:visible').first().waitFor();
  }
  await button('Overview').click();
  await page.setViewportSize({width:390,height:844});
  await page.locator('.rh-trend').waitFor();
  assert.ok(await page.locator('.insight-view').evaluate(el=>el.clientWidth===el.scrollWidth));
  page.setDefaultTimeout(9000);
  await driveSmoke(page, button);
  assert.deepEqual(errors,[]);
  await updateSmoke(browser, home, site);
  console.log('Passed subpath, offline, storage, Insights and narrow viewport checks');
} finally {
  await browser?.close();
  server.close();
}
