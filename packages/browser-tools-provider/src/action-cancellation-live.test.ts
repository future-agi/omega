import type { ToolExecutionContext } from "@omega/core";
import type { Locator, Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("a3-agent-chat-integration-01: Stop before a delayed submission", () => {
  it("interrupts a real Playwright actionability wait without closing other tabs", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
    let restoreClick: (() => void) | undefined;
    let enable: ReturnType<typeof setTimeout> | undefined;
    try {
      await provider.open({ url: "data:text/html," + encodeURIComponent(
        '<title>Stop submission</title><button disabled onclick="window.recordSubmission()">Submit</button>',
      ) });
      const page = (provider as unknown as { page: Page }).page;
      let submissions = 0;
      await page.exposeFunction("recordSubmission", () => { submissions += 1; });
      const otherTab = await page.context().newPage();
      await otherTab.setContent("<title>Other work</title><input value='keep me'>");
      // Keep the original task page active; the other tab represents unrelated unsaved work.
      const originalTab = (await provider.listTabs()).find((tab) => tab.title === "Stop submission")!;
      await provider.activateTab(originalTab.id);

      let entered!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const prototype = Object.getPrototypeOf(page.locator("button")) as Locator;
      const click = prototype.click;
      const spy = vi.spyOn(prototype, "click").mockImplementation(function (this: Locator, options) {
        const pending = click.call(this, options); // Real action, not a simulated click.
        entered();
        return pending;
      });
      restoreClick = () => spy.mockRestore();
      const controller = new AbortController();
      const stopped = new Error("Stop requested before Submit enabled");
      const tool = createBrowserToolsForProvider(provider).find((entry) => entry.name === "browser_click")!;
      const outcome = tool.execute({ selector: "button", timeoutMs: 2_000 }, {
        signal: controller.signal,
      } as ToolExecutionContext).then(() => undefined, (error: unknown) => error);
      await started;
      expect(await page.locator("button").isDisabled()).toBe(true);
      controller.abort(stopped);
      // On RED the pending action remains live and submits once this button becomes enabled.
      enable = setTimeout(() => {
        if (!page.isClosed()) void page.locator("button").evaluate((button) => button.removeAttribute("disabled")).catch(() => undefined);
      }, 250);
      expect(await outcome).toBe(stopped);
      expect(submissions).toBe(0);
      expect(page.isClosed()).toBe(true);
      expect(otherTab.isClosed()).toBe(false);
      expect(await otherTab.locator("input").inputValue()).toBe("keep me");
    } finally {
      if (enable !== undefined) clearTimeout(enable);
      restoreClick?.();
      await provider.close();
    }
  });
});
