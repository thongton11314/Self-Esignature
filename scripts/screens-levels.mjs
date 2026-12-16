// Screenshots of the account levels, the community support dialog and the
// start screen, on desktop and phone (local ICP network + `npm run dev`).
//   node scripts/screens-levels.mjs [http://localhost:5173/]
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const URL0 = process.argv[2] || 'http://localhost:5173/';
const out = new URL('../docs/', import.meta.url).pathname;
const browser = await chromium.launch();

for (const [tag, opts] of [['desktop', { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 }], ['phone', devices['iPhone 13']]]) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  await page.goto(URL0);
  await page.waitForFunction(() => window.__esign?.icpReady);
  assert.ok(await page.evaluate(() => window.__esign.icpReady.then((x) => !!x)));
  await page.screenshot({ path: `${out}screenshot-start-${tag}.png` });
  await page.evaluate(async () => (await window.__esign.icpReady).useTestIdentity());
  await page.evaluate(() => window.__esign.account().reloadSpace());
  await page.click('#accountBtn');
  await page.waitForSelector('section[data-acct="nospace"]:not([hidden])');
  await page.screenshot({ path: `${out}screenshot-levels-${tag}.png` });
  await page.click('#acctSupport');
  await page.waitForFunction(() => /free signatures/.test(document.querySelector('#supCovers').textContent));
  await page.screenshot({ path: `${out}screenshot-support-${tag}.png` });
  await ctx.close();
}
await browser.close();
console.log('screens ok');
