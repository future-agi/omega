// usage: node shot.mjs <studio-url-with-#t=key> <out.png>   Screenshots Studio's Home at 1280x800, light theme.
import { createRequire } from "node:module";
const { chromium } = createRequire("/usr/local/lib/node_modules/")("playwright");
const [url, out] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
await page.goto(url);
await page.waitForSelector('[data-testid="home-empty"]', { timeout: 30000 });
await page.screenshot({ path: out });
console.log(await page.locator('[data-testid="skipped-config"]').allInnerTexts());
await browser.close();
