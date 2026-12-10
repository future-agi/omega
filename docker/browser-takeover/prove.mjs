// Phase 1 proof: the AGENT half. Attach to the container's headful Chromium over CDP (exactly as the daemon
// will via connectOverCDP) and drive a navigation. Run while watching http://127.0.0.1:<novnc> — the page
// must visibly move in the noVNC desktop view, proving one browser is shared by (agent=CDP)+(human=VNC).
//
//   node prove.mjs [cdpUrl] [targetUrl]
//   node prove.mjs http://127.0.0.1:9222 https://example.com
import { chromium } from "playwright-core";

const cdpUrl = process.argv[2] ?? "http://127.0.0.1:9222";
const targetUrl = process.argv[3] ?? "https://example.com";

const browser = await chromium.connectOverCDP(cdpUrl);
const ctx = browser.contexts()[0] ?? (await browser.newContext());
const page = ctx.pages()[0] ?? (await ctx.newPage());

console.log(`[prove] connected over CDP at ${cdpUrl}`);
console.log(`[prove] navigating the SHARED headful page → ${targetUrl}`);
await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
const title = await page.title();
console.log(`[prove] page title: ${JSON.stringify(title)}`);

// Move a little so it's unmistakably live in the VNC view, then leave the page up for the screenshot.
await page.evaluate(() => window.scrollTo(0, 120));
console.log("[prove] OK — the agent drove the shared browser over CDP; watch it move in noVNC.");
await browser.close(); // detaches CDP; the container's Chromium stays up for the human/VNC view.
