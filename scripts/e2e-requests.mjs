// Browser walk-through of "send for signature" against a local ICP network,
// with screenshots for docs/. Three browsers: the owner, a signer on a phone,
// and a second signer on a desktop. Sign-in uses the dev-only test identity.
//   icp network start -d && icp deploy signatures && npm run build:space
//   npm run dev &   then   node scripts/e2e-requests.mjs [http://localhost:5173/]
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const URL0 = process.argv[2] || 'http://localhost:5173/';
const shots = new URL('../docs/', import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), 'e2e-'));

// A two-page lease to sign.
const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
for (let p = 1; p <= 2; p++) {
  const page = pdf.addPage([612, 792]);
  page.drawText(p === 1 ? 'Residential Lease Agreement' : 'Signatures', { x: 72, y: 700, size: 22, font: bold });
  const lines = p === 1
    ? ['This lease is made between the Landlord and the Tenant for the apartment at', '12 Harbour Street, Unit 4. The term is twelve months starting on 1 January.', 'Rent is due on the first day of each month. The deposit equals one month of rent.']
    : ['Landlord signature:', '', '', '', 'Tenant signature:'];
  lines.forEach((t, i) => page.drawText(t, { x: 72, y: 650 - i * 24, size: 12, font }));
  if (p === 2) [560, 464].forEach((y) => page.drawLine({ start: { x: 72, y }, end: { x: 320, y }, thickness: 0.8 }));
}
const pdfPath = join(tmp, 'lease.pdf');
writeFileSync(pdfPath, await pdf.save());

const browser = await chromium.launch();
const ready = (page) => page.waitForFunction(() => window.__esign?.icpReady).then(() => page.evaluate(() => window.__esign.icpReady.then((x) => !!x)));
const testId = (page) => page.evaluate(async () => (await window.__esign.icpReady).useTestIdentity());
const shot = (page, name) => page.screenshot({ path: `${shots}${name}.png` });

// ------------------------------------------------------------------ owner
const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, permissions: ['clipboard-read', 'clipboard-write'] });
const owner = await ownerCtx.newPage();
owner.on('dialog', (d) => d.accept());
await owner.goto(URL0);
assert.ok(await ready(owner), 'ICP features are on');
const ownerId = await testId(owner);
execFileSync('icp', ['cycles', 'transfer', '3t', ownerId]);
const space = await owner.evaluate(async () => {
  const icp = await window.__esign.icpReady;
  const id = await icp.createSpace(2n * 10n ** 12n);
  await window.__esign.account().reloadSpace();
  return id;
});
console.log('owner space', space);

// Email invites: the owner points their space at an email service (a stand-in on this machine).
const mails = [];
const mailServer = createServer((rq, rs) => {
  let body = '';
  rq.on('data', (c) => (body += c));
  rq.on('end', () => {
    mails.push(JSON.parse(body));
    rs.writeHead(200).end('{}');
  });
});
await new Promise((ok) => mailServer.listen(0, '127.0.0.1', ok));
await owner.evaluate(() => window.__esign.account().openAccount());
await owner.click('#spaceMail');
await owner.waitForSelector('#mailDialog[open]');
await owner.selectOption('#mailKind', 'webhook');
await owner.fill('#mailUrl', `http://127.0.0.1:${mailServer.address().port}/send`);
await owner.fill('#mailKey', 'send-only-key');
await owner.fill('#mailFrom', 'Signing <sign@example.com>');
await shot(owner, 'screenshot-request-mail-settings');
await owner.click('#mailSave');
await owner.waitForSelector('#mailDialog', { state: 'hidden' });

await owner.setInputFiles('#fileInput', pdfPath);
await owner.waitForSelector('.page canvas.render');
await owner.click('#sendBtn');
await owner.waitForSelector('#signersBar:not([hidden])');
await owner.click('#addSigner');

const place = async (signer, tool, pageNum, fx, fy) => {
  await owner.locator('#signerChips .chip').nth(signer).click();
  await owner.click(`.tool[data-tool="${tool}"]`);
  const layer = owner.locator(`.page[data-page="${pageNum}"] .layer`);
  await layer.scrollIntoViewIfNeeded();
  const box = await layer.boundingBox();
  await layer.click({ position: { x: box.width * fx, y: box.height * fy } });
};
await place(0, 'signature', 2, 0.3, 0.255);
await place(0, 'date', 2, 0.68, 0.27);
await place(1, 'signature', 2, 0.3, 0.375);
await place(1, 'name', 2, 0.68, 0.39);
await owner.mouse.click(5, 300);
await shot(owner, 'screenshot-request-prepare');

await owner.click('#prepSend');
const names = owner.locator('#sendSigners .send-signer');
await names.nth(0).locator('input').nth(0).fill('Anna Lee');
await names.nth(0).locator('input').nth(1).fill('anna@example.com');
await names.nth(1).locator('input').nth(0).fill('Ben Ortiz');
// Anna keeps the default access code; Ben gets a plain link.
const annaCode = await names.nth(0).locator('.code-input').inputValue();
assert.match(annaCode, /^\d{6}$/, 'a 6-digit code is suggested');
await names.nth(1).locator('.code-field input[type=checkbox]').uncheck();
await shot(owner, 'screenshot-request-send');
await owner.click('#sendGo');
await owner.waitForSelector('#sendLinks:not([hidden])', { timeout: 60_000 });
await shot(owner, 'screenshot-request-links');
const linkFor = async (i) => {
  await owner.locator('#sendLinks .link-row').nth(i).getByText('Copy link').click();
  return owner.evaluate(() => navigator.clipboard.readText());
};
await owner.locator('#sendLinks .link-row').nth(0).getByText('Email invite').click();
await owner.waitForFunction(() => /Emailed to/.test(document.body.textContent), null, { timeout: 30_000 }).catch(async (e) => { console.log('toast:', await owner.textContent('#toast'), mails); throw e; });
const annaLink = await linkFor(0);
const benLink = await linkFor(1);
assert.ok(annaLink.includes('#sign/') && !new URL(annaLink).search, 'secret parts only after #');
assert.ok(annaLink.endsWith('/~') || annaLink.split('/').pop() === '~', `coded link carries no key: ${annaLink}`);
assert.ok(!benLink.endsWith('~'), 'plain link carries the key');
assert.match(await owner.locator('#sendLinks .link-row').nth(0).textContent(), new RegExp(`Code ${annaCode}`));
assert.equal(mails.length, 1, 'one invite emailed');
assert.equal(mails[0].to, 'anna@example.com');
assert.ok(mails[0].text.includes(annaLink) && annaLink.endsWith('/~') && !mails[0].text.includes(annaCode), 'the email has the keyless link and no code');
mailServer.close();
await owner.click('#sendClose');

// ------------------------------------------------- Ben opens early: not his turn
const benCtx = await browser.newContext({ viewport: { width: 1180, height: 860 }, deviceScaleFactor: 2 });
const ben = await benCtx.newPage();
await ben.goto(benLink);
await ben.waitForSelector('#signBanner:not([hidden])');
await ben.waitForFunction(() => /Waiting for Anna/.test(document.querySelector('#signBannerText').textContent), null, { timeout: 30_000 });
assert.equal(new URL(ben.url()).hash, '', 'the key is removed from the address bar');

// ------------------------------------------------------ Anna signs on a phone
const annaCtx = await browser.newContext({ ...devices['iPhone 13'] });
const anna = await annaCtx.newPage();
await anna.goto(annaLink);
await anna.waitForSelector('#signBannerText .code-input', { timeout: 30_000 });
await anna.fill('#signBannerText .code-input', annaCode === '000000' ? '111111' : '000000');
await anna.click('#signBannerText button');
await anna.waitForFunction(() => /4 tries left|tries left/.test(document.querySelector('#signBannerText').textContent), null, { timeout: 30_000 });
await shot(anna, 'screenshot-request-code-phone');
await anna.fill('#signBannerText .code-input', annaCode);
await anna.click('#signBannerText button');
await anna.waitForSelector('.field-mine', { timeout: 30_000 });
await anna.locator('.field-mine').first().scrollIntoViewIfNeeded();
await shot(anna, 'screenshot-request-signer-phone');
await testId(anna);
await anna.locator('.field-mine.field-signature').click();
await anna.click('#sigDialog .tab[data-tab="type"]');
await anna.fill('#typeName', 'Anna Lee');
await anna.locator('#fontList .font-opt').first().click();
await anna.click('#sigSave');
await anna.click('#signGo');
await anna.waitForFunction(() => /Signed\./.test(document.querySelector('#signBannerText').textContent), null, { timeout: 60_000 });
await anna.locator('.page[data-page="2"]').scrollIntoViewIfNeeded();
await shot(anna, 'screenshot-request-signed-phone');

// ------------------------------------------------- Ben signs last, on desktop
await ben.reload();
await ben.goto(benLink);
await ben.waitForSelector('.field-mine', { timeout: 30_000 });
await testId(ben);
await ben.locator('.field-mine.field-signature').click();
await ben.click('#sigDialog .tab[data-tab="type"]');
await ben.fill('#typeName', 'Ben Ortiz');
await ben.locator('#fontList .font-opt').nth(1).click();
await ben.click('#sigSave');
await ben.locator('.field-mine.field-name input').fill('Ben Ortiz');
await ben.locator('.page[data-page="2"]').scrollIntoViewIfNeeded();
await shot(ben, 'screenshot-request-signer-desktop');
await ben.click('#signGo');
await ben.waitForFunction(() => /Signed\./.test(document.querySelector('#signBannerText').textContent), null, { timeout: 60_000 });
assert.match(await ben.textContent('#signBannerText'), /2 of 2 have signed/);
await ben.waitForFunction(() => window.__esign.state.pages.length === 3, null, { timeout: 30_000 }).catch(async (e) => { console.log(await ben.evaluate(() => [window.__esign.state.pages.length, window.__esign.state.mode, document.querySelector('#signBannerText').textContent])); throw e; });
await ben.locator('.page[data-page="3"]').scrollIntoViewIfNeeded();
await ben.waitForTimeout(800);
await shot(ben, 'screenshot-request-certificate');

// -------------------------------------------- owner: status, audit, download
await owner.click('#accountBtn');
await owner.click('#spaceRequests');
await owner.locator('.req-row').first().click();
await owner.waitForSelector('#reqDetail .req-signer');
await shot(owner, 'screenshot-request-status');
const [download] = await Promise.all([owner.waitForEvent('download'), owner.locator('#reqDetail button', { hasText: 'Download signed PDF' }).click()]);
const signedPath = join(tmp, 'signed.pdf');
await download.saveAs(signedPath);
await owner.locator('#reqDetail button', { hasText: 'Audit trail' }).click();
await owner.waitForSelector('#auditList li time');
await shot(owner, 'screenshot-request-audit');
const trail = await owner.locator('#auditList li').allTextContents();
assert.ok(trail.some((t) => /Completed/.test(t)), trail.join('\n'));
await owner.click('#auditClose');
await owner.click('#reqClose');

// Verify finds the last signer's record in the owner's space.
await owner.click('#verifyBtn');
await owner.setInputFiles('#verifyInput', signedPath);
await owner.waitForSelector('.verify-record', { timeout: 30_000 });
await shot(owner, 'screenshot-request-verify');
const signed = await PDFDocument.load(readFileSync(signedPath));
assert.equal(signed.getPageCount(), 3, 'two pages plus the certificate');

// The finished file carries a certificate seal that PDF readers check (pyHanko stands in for Reader).
const seal = execFileSync('python3', ['-c', `
import sys, logging
logging.disable(logging.CRITICAL)
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import validate_pdf_signature
r = PdfFileReader(open(sys.argv[1], 'rb'))
st = validate_pdf_signature(r.embedded_signatures[0])
print(st.intact, st.valid, st.coverage.name)
`, signedPath]).toString().trim();
assert.equal(seal, 'True True ENTIRE_FILE', 'sealed, unchanged since sealing');

await browser.close();
console.log('e2e ok: prepared, sent, access code, email invite, signed in order on two devices, certificate, seal, audit trail and Verify.');
