// Renders docs/architecture.html to docs/architecture.png.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
await page.goto(new URL('../docs/architecture.html', import.meta.url).href);
await page.locator('.wrap').screenshot({ path: new URL('../docs/architecture.png', import.meta.url).pathname });
await browser.close();
