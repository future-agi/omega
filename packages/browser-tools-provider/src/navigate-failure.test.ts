import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserToolResult,
} from "./index.js";

const retainedPage: OmegaBrowserToolResult = {
  protocol: "omega-browser-tool-result/v0",
  providerId: "navigation-fixture",
  action: "navigate",
  url: "https://fixture.test/report",
  title: "Retained report",
  textPreview: "Report from the previous load",
  evidence: { provider: "navigation-fixture" },
};

function navigationFixture() {
  const page = {
    goBack: vi.fn().mockResolvedValue(null),
    goForward: vi.fn().mockResolvedValue(null),
    reload: vi.fn().mockResolvedValue(null),
  };
  const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  (provider as unknown as { page: Page }).page = page as unknown as Page;
  const snapshot = vi.spyOn(provider, "snapshot").mockResolvedValue(retainedPage);
  return { page, provider, snapshot };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("browser_navigate failure propagation", () => {
  it.each([
    ["reload", "reload"],
    ["back", "goBack"],
    ["forward", "goForward"],
  ] as const)("rejects failed %s instead of returning retained content", async (direction, method) => {
    const { page, provider, snapshot } = navigationFixture();
    const failure = new Error(`page.${method}: navigation failed before commit`);
    page[method].mockRejectedValue(failure);

    await expect(provider.navigate({ direction })).rejects.toBe(failure);
    expect(page[method]).toHaveBeenCalledOnce();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it.each([
    ["back", "goBack"],
    ["forward", "goForward"],
  ] as const)("preserves null/no-history %s as a successful no-op", async (direction, method) => {
    const { page, provider, snapshot } = navigationFixture();

    await expect(provider.navigate({ direction, includeScreenshot: false })).resolves.toEqual(retainedPage);
    expect(page[method]).toHaveBeenCalledOnce();
    expect(snapshot).toHaveBeenCalledWith({ action: "navigate", includeScreenshot: false });
  });
});

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("browser_navigate with real Chromium", () => {
  it("reports a pre-commit reload timeout instead of the retained report", async () => {
    let stall = false;
    let documentRequests = 0;
    const server = createServer((request, response) => {
      if (request.url === "/report") {
        documentRequests += 1;
        // Deliberately send no headers: the replacement document cannot commit.
        if (stall) return;
      }
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      response.end("<!doctype html><title>Retained report</title><link rel='icon' href='data:,'><p>Report from the previous load</p>");
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
    try {
      const opened = await provider.open({ url: `${origin}/report` });
      expect(opened.textPreview).toContain("Report from the previous load");
      const page = (provider as unknown as { page: Page }).page;
      page.setDefaultNavigationTimeout(500);
      const snapshot = vi.spyOn(provider, "snapshot");
      stall = true;

      await expect(provider.navigate({ direction: "reload" })).rejects.toThrow(/Timeout/i);
      expect(documentRequests).toBe(2);
      expect(snapshot).not.toHaveBeenCalled();
      // The stalled replacement stays pending in Chromium, so page reads (locator or evaluate) block until it settles;
      // the pre-fix defect was returning a snapshot of the retained report, which `snapshot` not being called rules out.
    } finally {
      try { await provider.close(); }
      finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => { if (error) reject(error); else resolve(); });
        });
      }
    }
  });

  it("keeps no-history back and forward usable on a fresh page", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
    try {
      await provider.snapshot();
      for (const direction of ["back", "forward"] as const) {
        await expect(provider.navigate({ direction }))
          .resolves.toMatchObject({ action: "navigate", url: "about:blank" });
      }
    } finally {
      await provider.close();
    }
  });
});
