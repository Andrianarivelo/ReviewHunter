import {driveSmoke} from './drive-smoke.mjs';
// Exercise a real project subpath with no API server and without outside services.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const types = {js:'text/javascript',mjs:'text/javascript',html:'text/html',css:'text/css',
  json:'application/json',wasm:'application/wasm',woff2:'font/woff2',svg:'image/svg+xml'};
const server = createServer(async (req,res)=>{
  const path = req.url.slice('/ReviewHunter/'.length) || 'index.html';
  if (!req.url.startsWith('/ReviewHunter/') || !/^[a-zA-Z0-9._/-]+$/.test(path) || path.includes('..')) {
    res.writeHead(404).end(); return;
  }
  try {
    const bytes = await readFile('dist/'+path);
    res.writeHead(200,{'Content-Type':types[path.split('.').pop()] || 'application/octet-stream'}).end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
try {
  const executablePath = process.env.CHROME_BIN || ['/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync);
  browser = await chromium.launch({executablePath});
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror',err=>errors.push(err.message));
  const button = name=>page.getByRole('button',{name,exact:true});
  await page.goto(`http://127.0.0.1:${server.address().port}/ReviewHunter/`);
  await page.locator('.rh-trend').waitFor();
  await page.waitForFunction(()=>navigator.serviceWorker.controller !== null);
  await page.context().setOffline(true);
  await page.reload();
  await page.locator('.rh-trend').waitFor();
  await page.locator('.rh-point').first().press('Enter');
  await page.locator('.graph-paper-link').first().waitFor();
  await button('Close evidence').click();
  await button('Add papers').click();
  await page.locator('input[type=file]').setInputFiles({
    name:'papers.csv',mimeType:'text/csv',
    buffer:Buffer.from('title,year,journal,authors,keywords,abstract\nSleep and memory,2023,Test,Smith,sleep;memory,We tested whether sleep improves memory in rats.\n'),
  });
  await page.locator('article').waitFor();
  await page.reload();
  await page.locator('.rh-trend').waitFor();
  assert.equal(await page.locator('.rh-metric b').first().textContent(),'1');
  for (const name of ['Timeline','Journals','Authors','Concepts','Words','Goals','Methodology']) {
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
  console.log('Passed subpath, offline, storage, Insights and narrow viewport checks');
} finally {
  await browser?.close();
  server.close();
}
