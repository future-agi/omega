import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";

import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

const BROWSER_AVAILABLE = (() => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();
if (!BROWSER_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn("[browser-tools-provider] SKIPPING native-evidence live test: Playwright chromium not installed.");
}

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url.startsWith("/api")) {
      response.writeHead(204);
      response.end();
      return;
    }
    const session = url.includes("session=b") ? "B" : "A";
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html>
      <title>Native evidence ${session}</title>
      <main><h1>Native evidence ${session}</h1><label>Account <input value="typed-secret-${session}"></label></main>
      <script>
        console.log('page-${session} token=console-token-${session} password=console-password-${session}');
        console.warn('page-${session} authorization=console-authorization-${session}');
        fetch('/api?token=network-token-${session}&visible=${session}', { method: 'POST', body: 'never-captured' });
      </script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("OmegaPlaywrightBrowserToolsProvider native evidence", () => {
  it("fails closed without a live, bound session page", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider();
    await expect(provider.captureNativeEvidence()).rejects.toThrow(/live page owned by the currently bound session/i);
  });

  it.skipIf(!BROWSER_AVAILABLE)(
    "captures real localhost console/network events, redacts diagnostics, and returns PNG plus safe accessibility bytes",
    async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        headless: true,
        screenshotFullPage: false,
        // A dynamic resolver makes the provider's page explicitly session-affine for this native evidence API.
        resolveInjectedStorageState: () => undefined,
      });
      try {
        provider.bindSession("session-a");
        const finalUrl = `${origin}/page?run=exact-run-token#exact-fragment`;
        await provider.open({ url: finalUrl, includeScreenshot: false });
        await provider.waitFor({ ms: 150, includeScreenshot: false });

        const evidence = await provider.captureNativeEvidence({
          maxScreenshotBytes: 1_000_000,
          maxAccessibilitySnapshotBytes: 2_000,
        });
        expect(evidence.finalUrl).toBe(finalUrl);
        expect(evidence.finalOrigin).toBe(origin);
        expect(evidence.screenshotBytes).toBeGreaterThan(8);
        expect(Buffer.from(evidence.screenshotPng.subarray(0, 8)).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
        expect(evidence.accessibilitySnapshotBytes).toBeGreaterThan(0);
        expect(Buffer.from(evidence.accessibilitySnapshotUtf8).toString("utf8")).toBe(evidence.accessibilitySnapshot);
        expect(evidence.accessibilitySnapshot).toContain("Native evidence A");
        expect(evidence.accessibilitySnapshot).not.toContain("typed-secret-A");

        expect(evidence.console.records.map((record) => record.text).join("\n")).toContain("token=[REDACTED]");
        expect(evidence.console.records.map((record) => record.text).join("\n")).not.toContain("console-token-A");
        expect(evidence.console.records.map((record) => record.text).join("\n")).not.toContain("console-password-A");
        const apiRecords = evidence.network.records.filter((record) => record.url === `${origin}/api`);
        expect(apiRecords.length).toBeGreaterThan(0);
        expect(JSON.stringify(apiRecords)).not.toContain("network-token-A");
        expect(JSON.stringify(apiRecords)).not.toContain("never-captured");
      } finally {
        await provider.close();
      }
    },
    30_000,
  );

  it.skipIf(!BROWSER_AVAILABLE)(
    "partitions diagnostics by bound session and accounts for caller-selected caps without truncating PNG bytes",
    async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        headless: true,
        screenshotFullPage: false,
        resolveInjectedStorageState: () => undefined,
      });
      try {
        provider.bindSession("session-a");
        await provider.open({ url: `${origin}/page?session=a`, includeScreenshot: false });
        await provider.waitFor({ ms: 100, includeScreenshot: false });
        const a = await provider.captureNativeEvidence({ maxScreenshotBytes: 1_000_000 });
        expect(JSON.stringify(a.console.records)).toContain("page-A");

        provider.bindSession("session-b");
        await provider.open({ url: `${origin}/page?session=b`, includeScreenshot: false });
        await provider.waitFor({ ms: 100, includeScreenshot: false });
        const b = await provider.captureNativeEvidence({
          maxScreenshotBytes: 1_000_000,
          maxAccessibilitySnapshotBytes: 32,
          maxConsoleRecords: 1,
          maxNetworkRecords: 1,
          maxDiagnosticChars: 200,
        });
        expect(JSON.stringify(b.console.records)).toContain("page-B");
        expect(JSON.stringify(b.console.records)).not.toContain("page-A");
        expect(b.console.truncated).toBe(true);
        expect(b.console.droppedRecords).toBeGreaterThan(0);
        expect(b.network.truncated).toBe(true);
        expect(b.network.droppedRecords).toBeGreaterThan(0);
        expect(b.accessibilitySnapshotBytes).toBeLessThanOrEqual(32);
        expect(b.accessibilitySnapshotTruncated).toBe(true);

        await expect(provider.captureNativeEvidence({ maxScreenshotBytes: 1 })).rejects.toThrow(/exceeds the 1-byte limit/i);

        provider.bindSession("session-non-http");
        await provider.open({ url: "about:blank", includeScreenshot: false });
        await expect(provider.captureNativeEvidence({ maxScreenshotBytes: 1_000_000 })).rejects.toThrow(
          /requires a final HTTP\(S\) URL and origin/i,
        );
      } finally {
        await provider.close();
      }
    },
    30_000,
  );
});
