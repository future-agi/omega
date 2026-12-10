import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";

import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

/**
 * Round 14 in real Chromium: the console text in the native evidence diagnostics goes through the same redactor as the console tools, so a value the
 * redactor cuts is not in the evidence. Every value here is made up.
 */
const BROWSER_AVAILABLE = (() => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();

let server: Server;
let origin = "";
beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Diagnostics</title><main>diagnostics</main><script>
      console.log('loaded client.key: made-up-diag-dotted');
      console.log('session store sid=made-up-diag-sid');
      console.log('opts key=9f86d081884c7d659a2feaa0c55ad015');
      console.log('plain line stays');
    </script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.skipIf(!BROWSER_AVAILABLE || process.env["OMEGA_BROWSER_TOOLS_REAL"] !== "1")("native evidence diagnostics use the console redactor (real Chromium)", () => {
  it("holds none of the values the console redactor cuts, and keeps a plain line", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshotFullPage: false, resolveInjectedStorageState: () => undefined });
    try {
      provider.bindSession("session-a");
      await provider.open({ url: `${origin}/page`, includeScreenshot: false });
      await provider.waitFor({ ms: 300, includeScreenshot: false });
      const evidence = await provider.captureNativeEvidence({ maxScreenshotBytes: 1_000_000, maxAccessibilitySnapshotBytes: 2_000 });
      const texts = evidence.console.records.map((record) => record.text);
      process.stdout.write(`diagnostics console texts: ${JSON.stringify(texts)}\n`);
      const joined = texts.join("\n");
      expect(joined).not.toContain("made-up-diag-dotted");
      expect(joined).not.toContain("made-up-diag-sid");
      expect(joined).not.toContain("9f86d081884c7d659a2feaa0c55ad015");
      expect(joined).toContain("plain line stays");
    } finally {
      await provider.close();
    }
  }, 60_000);
});
