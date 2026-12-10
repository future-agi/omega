// Several questions waiting in one conversation (Chromium, the BUILT `omega dev`, the Studio fixture's `approval-pair`:
// a Refund and a Discount approval wait at once; scripted, no model, not a live-provider run). At 390 the page does not
// scroll sideways and every answer control is at least 44 px tall; a line beside the send action says how many wait and
// which are answered but not sent; and a reason typed for one question is still there after looking at the other.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("several questions waiting in one conversation", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace("decisions-several");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const openPair = async (width: number, height: number, order: string): Promise<{ page: Page; close: () => Promise<void> }> => {
    const run = await dev.api<{ id: string }>("/studio/v1/runs", { entry: "approval-pair", input: { order } });
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    await page.evaluate((id) => { window.location.hash = `#/e/approval-pair?run=${encodeURIComponent(id)}`; }, run.id);
    await page.waitForSelector('[data-testid="decision"]');
    await page.waitForSelector('[data-testid="decision-choice"]');
    await page.waitForTimeout(2000);
    return { page, close: () => watched.context.close() };
  };
  const reason = (page: Page) => page.locator('[data-testid="decision"] [data-testid="decision-reason"]');

  it("at 390 the page fits and every answer control is at least 44 px tall", async () => {
    const { page, close } = await openPair(390, 844, "S-1");
    await reason(page).fill("https://shop.example.test/orders/A-12345/refund-requests/approval-with-a-long-unbroken-reference-0123456789");
    const fit = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
    const small = await page.evaluate(() => {
      const out: string[] = [];
      const roots = document.querySelectorAll<HTMLElement>('[data-testid="decision"], .decision-also, [data-testid="decisions-waiting"]');
      for (const root of roots) {
        for (const el of root.querySelectorAll<HTMLElement>('button, textarea, select, input:not([type="checkbox"]):not([type="radio"])')) {
          const box = el.getBoundingClientRect();
          if (box.width === 0 || box.height === 0) continue;
          if (box.height < 44) out.push(`${el.dataset.testid ?? el.textContent?.trim()} ${Math.round(box.width)}x${Math.round(box.height)}`);
        }
      }
      return out;
    });
    console.log(`390 several: scrollWidth ${fit.scroll} of ${fit.inner}; small ${JSON.stringify(small)}`);
    expect(fit.scroll).toBeLessThanOrEqual(fit.inner);
    expect(small).toEqual([]);
    await close();
  }, 120_000);

  it("a line beside the send action says how many wait and which are answered but not sent", async () => {
    const { page, close } = await openPair(1440, 900, "S-2");
    const line = page.locator('[data-testid="decisions-waiting"]');
    await line.waitFor();
    expect(await line.innerText()).toContain("2 waiting");
    expect(await line.innerText()).not.toContain("not sent");
    await reason(page).fill("Refund half, the item arrived late");
    await page.waitForFunction(() => document.querySelector('[data-testid="decisions-waiting"]')?.textContent?.includes("not sent") === true);
    const text = await line.innerText();
    expect(text).toContain("2 waiting");
    expect(text).toMatch(/not sent: (Refund|Discount)/);
    expect(await line.locator("[data-testid=\"decisions-clear-drafts\"]").count()).toBe(1);
    await close();
  }, 90_000);

  it("a reason typed for one question is still there after choosing the other and coming back", async () => {
    const { page, close } = await openPair(1440, 900, "S-3");
    const first = await page.locator('[data-testid="decision"]').getAttribute("data-interrupt-id");
    await reason(page).fill("Refund half, the item arrived late");
    await page.locator('[data-testid="decision-choice"]').first().click();
    await page.waitForFunction((id) => document.querySelector('[data-testid="decision"]')?.getAttribute("data-interrupt-id") !== id, first);
    expect(await reason(page).inputValue()).toBe("");
    await reason(page).fill("Discount is fine for a repeat customer");
    await page.locator('[data-testid="decision-choice"]').first().click();
    await page.waitForFunction((id) => document.querySelector('[data-testid="decision"]')?.getAttribute("data-interrupt-id") === id, first);
    expect(await reason(page).inputValue()).toBe("Refund half, the item arrived late");
    await close();
  }, 90_000);

  it("a draft is kept when the person leaves the conversation and comes back, and Clear drafts forgets it", async () => {
    const { page, close } = await openPair(1440, 900, "S-4");
    const link = page.url();
    const shown = () => page.locator('[data-testid="decision"]').getAttribute("data-interrupt-id");
    const typedFor = await shown();
    await reason(page).fill("Keep this for later");
    await page.evaluate(() => { window.location.hash = "#/"; });
    await page.waitForSelector('[data-testid="entries-home"]');
    await page.evaluate((url) => { window.location.hash = new URL(url).hash; }, link);
    await page.waitForSelector('[data-testid="decision"]');
    await page.waitForSelector('[data-testid="decision-choice"]');
    await page.waitForTimeout(2000);
    // The other question may be the one shown first; the draft waits with the question it was typed for.
    if (await shown() !== typedFor) await page.locator(`[data-testid="decision-choice"][data-interrupt-id="${typedFor}"]`).click();
    expect(await shown()).toBe(typedFor);
    expect(await reason(page).inputValue()).toBe("Keep this for later");
    expect(await page.locator('[data-testid="decisions-waiting"]').innerText()).toContain("not sent");
    await page.locator('[data-testid="decisions-clear-drafts"]').click();
    expect(await reason(page).inputValue()).toBe("");
    expect(await page.locator('[data-testid="decisions-waiting"]').innerText()).not.toContain("not sent");
    await close();
  }, 90_000);
});
