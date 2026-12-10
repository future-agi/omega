import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaPlaywrightBrowserToolsProvider,
} from "./index.js";

async function withPage(
  body: string,
  check: (provider: OmegaPlaywrightBrowserToolsProvider, page: Page) => Promise<void>,
): Promise<void> {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
  try {
    await provider.open({ url: `data:text/html,${encodeURIComponent(`<title>Text waits</title>${body}`)}` });
    // Fixture setup only; the assertions exercise the provider's real Playwright wait path.
    const page = (provider as unknown as { page: Page }).page;
    await check(provider, page);
  } finally {
    await provider.close();
  }
}

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("browser_wait visible text set", () => {
  it.each([false, true])("finds a visible duplicate after a hidden first match (exact=%s)", async (exact) => {
    const content = exact ? "Loading report" : "Status: Loading report now";
    await withPage(`<p hidden>${content}</p><p>${content}</p>`, async (provider) => {
      await expect(provider.waitFor({ text: "Loading report", exact, timeoutMs: 500 }))
        .resolves.toMatchObject({ action: "wait" });
    });
  });

  it.each([false, true])("does not report disappearance while a later duplicate is visible (exact=%s)", async (exact) => {
    const content = exact ? "Loading report" : "Status: Loading report now";
    await withPage(`<p hidden>${content}</p><p>${content}</p>`, async (provider) => {
      await expect(provider.waitFor({ textGone: "Loading report", exact, timeoutMs: 200 }))
        .rejects.toThrow(/Timeout/i);
    });
  });

  it("reevaluates visibility when a later duplicate appears", async () => {
    await withPage("<p hidden>Report ready</p><p id='live' hidden>Report ready</p>", async (provider, page) => {
      await page.evaluate(() => {
        setTimeout(() => { document.getElementById("live")!.removeAttribute("hidden"); }, 150);
      });
      const result = await provider.waitFor({ text: "Report ready", exact: true, timeoutMs: 2_000 });
      expect(result.action).toBe("wait");
      expect(result.textPreview).toContain("Report ready");
    });
  });

  it("waits until every visible duplicate disappears as the matching set changes", async () => {
    await withPage("<p hidden>Loading report</p><p id='first'>Loading report</p><p id='last'>Loading report</p>", async (provider, page) => {
      await page.evaluate(() => {
        setTimeout(() => { document.getElementById("first")!.remove(); }, 150);
        setTimeout(() => { document.getElementById("last")!.setAttribute("hidden", ""); }, 400);
      });
      const result = await provider.waitFor({ textGone: "Loading report", exact: true, timeoutMs: 2_000 });
      expect(result.action).toBe("wait");
      expect(await page.getByText("Loading report", { exact: true }).filter({ visible: true }).count()).toBe(0);
      expect(result.textPreview).not.toContain("Loading report");
    });
  });

  it("keeps exact matching opt-in and succeeds when no visible matches remain", async () => {
    await withPage("<p hidden>Loading report</p><p>Status: Loading report now</p>", async (provider) => {
      await expect(provider.waitFor({ text: "loading REPORT", timeoutMs: 500 }))
        .resolves.toMatchObject({ action: "wait" });
      await expect(provider.waitFor({ text: "Loading report", exact: true, timeoutMs: 200 }))
        .rejects.toThrow(/Timeout/i);
      await expect(provider.waitFor({ textGone: "Loading report", exact: true, timeoutMs: 500 }))
        .resolves.toMatchObject({ action: "wait" });
      await expect(provider.waitFor({ textGone: "Absent message", timeoutMs: 500 }))
        .resolves.toMatchObject({ action: "wait" });
    });
  });
});
