// F10 end to end: createHarnessOs({ agentBrowser }) over a REAL Chromium and a REAL local HTTP server.
// navigate returns the real page title, the screenshot artifact decodes as a real PNG, a denied navigation
// never moves the live page, and the driver passes the shared browser-session conformance suite.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { createHarnessOs, createInMemoryBrowserArtifactSink, runBrowserSessionConformance } from "@omega/core";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { createPlaywrightBrowserSessionProvider } from "./session-provider.js";
import { createDrivingBrowserSessionProvider } from "./driving-session-provider.js";

const AVAILABLE = ((): boolean => {
  try {
    const exe = chromium.executablePath();
    return typeof exe === "string" && exe.length > 0 && existsSync(exe);
  } catch {
    return false;
  }
})();

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Harness Home 7421</title><h1>Welcome</h1><input id="q" /><button id="go">Go</button><a id="next" href="/second">Next</a><p>Body text alpha.</p>`,
  "/second": `<!doctype html><title>Second Page 9903</title><h1>Second</h1><input id="q" /><a id="go" href="/">Back</a><p>Body text beta.</p>`
};
let server: Server;
let origin = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const body = PAGES[req.url ?? "/"];
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "text/html" });
    res.end(body ?? "<title>nope</title>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

function build(root: string) {
  const tools = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: true, screenshotFullPage: false });
  const os = createHarnessOs({ rootDir: root });
  // The artifact plane is the OS's own content-addressed store; the driver writes screenshots into it.
  const recorder = createPlaywrightBrowserSessionProvider({ page: tools, artifactSink: os.artifacts! });
  const driver = createDrivingBrowserSessionProvider({ tools, recorder });
  return { tools, os, driver };
}

describe.skipIf(!AVAILABLE)("Harness OS agentBrowser over real Chromium", () => {
  it("navigate returns the real title, act drives the page, the screenshot decodes as PNG, and a denied navigation does not move the page", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-el-l06-"));
    const { tools, os, driver } = build(root);
    // Re-create the OS with the driver so the harness itself owns it (durable recording wrapper).
    os.close();
    const harness = createHarnessOs({ rootDir: root, agentBrowser: driver });
    try {
      const proc = harness.processes.spawn({ identity: { role: "web-agent" } });
      const browser = harness.agentBrowser!;
      const session = await browser.openSession({ agentRef: proc.ref, task: "read the home page" });

      const nav = await browser.navigate(session.id, { url: `${origin}/` });
      expect(nav.outcome).toBe("ok");
      expect(nav.event.data).toMatchObject({ title: "Harness Home 7421" });
      expect(await tools.pageTitle()).toBe("Harness Home 7421");

      const read = await browser.act(session.id, { action: "read" });
      expect(read.readText).toContain("Body text alpha.");

      await browser.act(session.id, { action: "click", selector: "#next" });
      expect(await tools.pageTitle()).toBe("Second Page 9903");
      expect((await browser.getSession(session.id)).currentUrl).toBe(`${origin}/second`);

      const shot = await browser.screenshot(session.id, { label: "second" });
      const bytes = await harness.artifacts!.get(shot.artifactRef);
      expect(Buffer.from(bytes.subarray(0, 8)).toString("hex")).toBe("89504e470d0a1a0a");

      // Fail-closed: no approver, so an ftp:// navigation is blocked and the live page does not move.
      const blocked = await browser.navigate(session.id, { url: "ftp://blocked.example/x" });
      expect(blocked.outcome).toBe("blocked");
      expect(blocked.approval).toMatchObject({ required: true, granted: false });
      expect(await tools.pageTitle()).toBe("Second Page 9903");

      const receipt = await browser.closeSession(session.id, { reason: "done" });
      expect(receipt).toBeDefined();
    } finally {
      await tools.close();
      harness.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("passes the shared browser-session conformance suite on a default-governance driver", async () => {
    const tools = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: true, screenshotFullPage: false });
    const recorder = createPlaywrightBrowserSessionProvider({ page: tools, artifactSink: createInMemoryBrowserArtifactSink() });
    const driver = createDrivingBrowserSessionProvider({ tools, recorder });
    try {
      const report = await runBrowserSessionConformance(driver, { safeUrl: `${origin}/` });
      expect(report.failedStep, JSON.stringify(report.steps.filter((s) => !s.ok))).toBeUndefined();
      expect(report.ok).toBe(true);
    } finally {
      await tools.close();
    }
  }, 60_000);
});
