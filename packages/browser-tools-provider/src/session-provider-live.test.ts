// BROWSER-TAKEOVER — the Playwright session provider against a REAL Chromium (gated like the other live
// browser tests: skipped when the browser binary isn't installed). Proves the fusion with real pixels:
//   - a real navigation records a session event + stores a REAL PNG screenshot as an ArtifactRef (the panel feed);
//   - a login-wall page is DETECTED (URL pattern ∪ credential-prompt content) and opens the take-over window;
//   - during the window every capture is REFUSED and NO screenshot is taken (credential safety, code-enforced);
//   - Resume ends the window (mints the receipt with the refused-observation count) + snapshots storage state.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { createInMemoryBrowserArtifactSink, detectLoginWall } from "@omega/core";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { createPlaywrightBrowserSessionProvider } from "./session-provider.js";

const BROWSER_AVAILABLE = ((): boolean => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();
if (!BROWSER_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn("[browser-tools-provider] SKIPPING session-provider live test: Playwright chromium not installed.");
}

const HOME_HTML = `<!doctype html><html><head><title>News</title></head><body><h1>Top stories</h1><p>Real page content.</p><button id="next" onclick="location.href='/after-click'">Next</button></body></html>`;
const AFTER_CLICK_HTML = `<!doctype html><html><head><title>After click</title></head><body><h1>Redirect complete</h1></body></html>`;
const LOGIN_HTML = `<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in</h1><form><label>Please enter your password to continue</label><input type="password" id="password" /></form></body></html>`;

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url?.startsWith("/login") ? LOGIN_HTML : req.url?.startsWith("/after-click") ? AFTER_CLICK_HTML : HOME_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]); // \x89PNG

describe("PlaywrightBrowserSessionProvider — LIVE real Chromium", () => {
  it.skipIf(!BROWSER_AVAILABLE)(
    "records real navigations with real PNG screenshots, then a login wall pauses with NO capture, and Resume mints a receipt + storage state",
    async () => {
      const pw = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, headless: true, screenshot: true, screenshotFullPage: false });
      const sink = createInMemoryBrowserArtifactSink();
      const provider = createPlaywrightBrowserSessionProvider({ page: pw, artifactSink: sink });
      const taskId = "live-task-1";
      try {
        await provider.ensureOpen(taskId, { protocol: "omega-agent-process-ref/v0", id: "proc-live" } as never);

        // 1) A REAL navigation → a real screenshot ArtifactRef with real PNG bytes (the panel feed is real).
        await pw.open({ url: `${origin}/` });
        await provider.recordNavigate(taskId, `${origin}/`, { title: await pw.pageTitle() });
        const afterHome = await provider.getSession(taskId);
        expect(afterHome.currentUrl).toBe(`${origin}/`);
        expect(afterHome.summary.screenshots).toBe(1);
        const shotEvent = afterHome.events.find((e) => e.kind === "screenshot");
        const shotBytes = sink.getBytes(shotEvent!.artifactRef!);
        expect(shotBytes).toBeDefined();
        expect(Buffer.from(shotBytes!.subarray(0, 4)).equals(PNG_MAGIC)).toBe(true); // real PNG pixels

        // A real click navigates. The session recorder must refresh from the LIVE page after the action,
        // return that post-action capture, and never preserve the stale pre-click URL.
        await pw.click({ selector: "#next" });
        const action = await provider.recordAction(taskId, { action: "click", selector: "#next" });
        expect(action.url).toBe(`${origin}/after-click`);
        expect((await provider.getSession(taskId)).currentUrl).toBe(`${origin}/after-click`);
        const actionBytes = sink.getBytes(action.capture!);
        expect(actionBytes).toBeDefined();
        expect(Buffer.from(actionBytes!.subarray(0, 4)).equals(PNG_MAGIC)).toBe(true);

        // 2) A login wall (real page) is DETECTED and opens the take-over window (nothing is typed).
        await pw.open({ url: `${origin}/login` });
        await provider.recordNavigate(taskId, `${origin}/login`);
        const detection = detectLoginWall({ url: pw.currentUrl(), textPreview: await pw.pageText() });
        expect(detection.detected).toBe(true);
        const shotsBefore = (await provider.getSession(taskId)).summary.screenshots;
        await provider.startTakeover(taskId, { actor: "user", reason: "login" });
        expect(provider.isObservationSuspended(taskId)).toBe(true);

        // 3) During the window every capture is REFUSED — the pump is halted, NO PNG is taken.
        await expect(provider.screenshot(taskId)).rejects.toThrow(/observation is suspended/i);
        await expect(provider.recordNavigate(taskId, `${origin}/`)).rejects.toThrow(/observation is suspended/i);
        expect((await provider.getSession(taskId)).summary.screenshots).toBe(shotsBefore); // unchanged: nothing captured

        // 4) Resume: end the window (receipt counts the refused observations) + snapshot the storage state.
        const receipt = await provider.endTakeover(taskId, { reason: "user resumed" });
        expect(receipt.actor).toBe("user");
        expect(receipt.suspendedObservations).toBeGreaterThanOrEqual(2);
        expect(provider.isObservationSuspended(taskId)).toBe(false);
        const storage = (await provider.snapshotStorageState()) as { cookies: unknown[]; origins: unknown[] };
        expect(Array.isArray(storage.cookies)).toBe(true);

        // 5) After hand-back the pump resumes: a fresh navigation captures again.
        await pw.open({ url: `${origin}/` });
        await provider.recordNavigate(taskId, `${origin}/`);
        expect((await provider.getSession(taskId)).summary.screenshots).toBe(shotsBefore + 1);
      } finally {
        await pw.close();
      }
    },
    30_000
  );
});
