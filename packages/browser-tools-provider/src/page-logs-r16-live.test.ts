import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REGRESSION_CHROMIUM } from "../test/browser-regression-live-fixture.js";
import { createOmegaPlaywrightBrowserToolsProvider, type OmegaBrowserToolsProviderOptions, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

/**
 * Round 16 in real Chromium: the native evidence listeners keep the take-over fence of the console tools. What the page logs while a person holds control, and
 * in the fence after it, is not recorded; a value-less credential name in it still withholds the first record kept after it. Every value is made up.
 */
const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

let server: Server;
let origin = "";
beforeAll(async () => {
  if (!live) return;
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Evidence</title><main>evidence</main>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (!live) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const pageOf = (provider: OmegaPlaywrightBrowserToolsProvider): Promise<Page> => (provider as unknown as { getPage(): Promise<Page> }).getPage();

function makeProvider(): OmegaPlaywrightBrowserToolsProvider {
  return createOmegaPlaywrightBrowserToolsProvider({
    headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
  } as OmegaBrowserToolsProviderOptions);
}

async function evidenceTexts(provider: OmegaPlaywrightBrowserToolsProvider): Promise<string[]> {
  const evidence = await provider.captureNativeEvidence({ maxScreenshotBytes: 1_000_000, maxAccessibilitySnapshotBytes: 2_000 });
  return evidence.console.records.map((record) => record.text);
}

maybe("round 16: native evidence take-over fence (real Chromium)", () => {
  it("records nothing while a person holds control, and withholds the first record kept after a `password:` logged then", async () => {
    const provider = makeProvider();
    try {
      provider.bindSession("session-a");
      await provider.open({ url: `${origin}/page`, includeScreenshot: false });
      const page = await pageOf(provider);
      await page.evaluate(() => console.log("before-qz9"));
      await provider.waitFor({ ms: 200, includeScreenshot: false });
      provider.lockAgentInput();
      await page.evaluate(() => { console.log("during-qz9"); console.log("password:"); });
      // `waitFor` is an agent drive method and refuses while a person holds control.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const loggedPassword = performance.now();
      provider.unlockAgentInput();
      await page.evaluate("0");
      const gap = performance.now() - loggedPassword;
      await page.evaluate(() => console.log("QZ9value"));
      // The window is measured from the `password:` record; the take-over above waited 200 ms after it was logged.
      expect(gap, `the gap from password: to QZ9value is ${gap} ms`).toBeLessThan(1000);
      await provider.waitFor({ ms: 1200, includeScreenshot: false });
      await page.evaluate(() => console.log("after-qz9"));
      await provider.waitFor({ ms: 300, includeScreenshot: false });
      const texts = await evidenceTexts(provider);
      process.stdout.write(`evidence texts (take-over): ${JSON.stringify(texts)}\n`);
      const joined = texts.join("\n");
      expect(joined).toContain("before-qz9");
      expect(joined).toContain("after-qz9");
      expect(joined).not.toContain("during-qz9");
      expect(joined).not.toContain("password:");
      expect(joined).not.toContain("QZ9value");
      expect(texts).toContain("[REDACTED]");
    } finally { await provider.close(); }
  }, 60_000);

  it("a short take-over: the first record after the fence is withheld, and an ordinary record before it is kept", async () => {
    const provider = makeProvider();
    try {
      provider.bindSession("session-a");
      await provider.open({ url: `${origin}/page`, includeScreenshot: false });
      const page = await pageOf(provider);
      provider.lockAgentInput();
      await page.evaluate(() => console.log("password:"));
      provider.unlockAgentInput();
      await page.evaluate("0");
      await page.evaluate(() => console.log("QZ9value"));
      await provider.waitFor({ ms: 1300, includeScreenshot: false });
      await page.evaluate(() => console.log("plain-qz9"));
      await provider.waitFor({ ms: 300, includeScreenshot: false });
      const texts = await evidenceTexts(provider);
      process.stdout.write(`evidence texts (short take-over): ${JSON.stringify(texts)}\n`);
      expect(texts.join("\n")).not.toContain("QZ9value");
      expect(texts.join("\n")).not.toContain("password:");
      expect(texts.join("\n")).toContain("plain-qz9");
    } finally { await provider.close(); }
  }, 60_000);
});
