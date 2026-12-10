// A search or filter that matches no conversation never leaves a blank or unexplained list: in the conversations list on
// Home, in the list beside an open conversation, in the phone's drawer, and under a filter with no search text, the list
// names what is active and offers the matching Clear actions. The "Last hour" cases run the page's reading of the time three days on, so
// every conversation is older than the filter's window while the server still counts them.
// Browser evidence against the BUILT `omega dev` and the Studio fixture project (Chromium); not a live-provider run.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("a list that matches nothing says so and offers a way out", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let globex = "";
  beforeAll(async () => {
    ws = await workspace("threads-no-match");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    const make = async (name: string) => (await dev.api("/studio/v1/threads", { entryId: "wait-answer", name })).id as string;
    globex = await make("Plan for Globex");
    await make("Plan change for Acme");
    await make("Chat about invoice B-77");
    await dev.api(`/studio/v1/threads/${globex}/runs`, { input: { ask: "Which plan?" } });
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const open = async (width: number, height: number, later: boolean, railOpen = true) => {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    // Only the page's reading of the time moves on; its timers keep running.
    if (later) {
      await page.addInitScript((shift) => {
        const Real = Date;
        class Later extends Real {
          constructor(...args: unknown[]) { super(...((args.length === 0 ? [Real.now() + shift] : args) as [number])); }
          static override now() { return Real.now() + shift; }
        }
        (window as unknown as { Date: unknown }).Date = Later;
      }, 3 * 24 * 60 * 60 * 1000);
    }
    if (railOpen) await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer only */ } });
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    return { page, close: () => watched.context.close() };
  };
  const fromHome = async (page: Page) => {
    const button = page.locator('[data-testid="home-history"]').first();
    await button.waitFor({ timeout: 30_000 });
    await button.click();
    await page.waitForSelector('[data-testid="thread-row"]');
  };
  const inConversation = async (page: Page, width: number) => {
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(globex)}`);
    if (width < 800) {
      await page.waitForSelector('[data-testid="header-conversations"]');
      await page.locator('[data-testid="header-conversations"]').click();
    }
    await page.waitForSelector('[data-testid="thread-row"]');
  };
  const pick = async (page: Page, testId: string, value: string) => {
    if (await page.locator("#thread-filters").count() === 0) await page.locator('[data-testid="thread-filter-toggle"]').first().click();
    await page.locator(`[data-testid="${testId}"]`).first().selectOption(value);
  };
  const explained = async (page: Page, words: string[], buttons: string[]) => {
    const empty = page.locator('[data-testid="rail-empty"]').first();
    await empty.waitFor({ timeout: 10_000 });
    const text = await empty.innerText();
    for (const [index, word] of words.entries()) expect(text.includes(word), `the empty list says expected phrase ${index}`).toBe(true);
    expect((await empty.getByRole("button").allInnerTexts()).join("\n") === buttons.join("\n"), "the empty list offers the expected ways out").toBe(true);
    const box = await empty.boundingBox();
    expect(box!.height).toBeGreaterThan(20);
    return empty;
  };

  it.each([[1440, 900], [390, 844]])("on Home at %i a filter with no search text names it and offers Clear filters", async (width, height) => {
    const { page, close } = await open(width, height, true, false);
    await fromHome(page);
    await pick(page, "thread-recency-filter", "hour");
    const empty = await explained(page, ["Changed: Last hour"], ["Clear filters"]);
    await empty.getByRole("button", { name: "Clear filters" }).click();
    await page.waitForSelector('[data-testid="thread-row"]');
    await close();
  }, 90_000);

  it.each([[1440, 900], [390, 844]])("beside an open conversation at %i a search with a filter names both and offers three ways out", async (width, height) => {
    const { page, close } = await open(width, height, true);
    await inConversation(page, width);
    await page.locator('[data-testid="thread-search"]').first().fill("Plan");
    await pick(page, "thread-recency-filter", "hour");
    const empty = await explained(page, ["“Plan”", "Changed: Last hour"], ["Clear search", "Clear filters", "Clear all"]);
    await empty.getByRole("button", { name: "Clear all" }).click();
    await page.waitForSelector('[data-testid="thread-row"]');
    expect(await page.locator('[data-testid="thread-search"]').first().inputValue() === "", "Clear all empties the search box").toBe(true);
    await close();
  }, 90_000);

  it.each([[1440, 900], [390, 844]])("a feedback filter that matches no turn, with no search text, at %i names it and offers Clear filters", async (width, height) => {
    const { page, close } = await open(width, height, false);
    await inConversation(page, width);
    await page.locator('[data-testid="thread-filter-toggle"]').first().click();
    await page.locator('[data-testid="thread-feedback-key"]').first().fill("thumbs");
    const empty = await explained(page, ["Feedback: thumbs"], ["Clear filters"]);
    await empty.getByRole("button", { name: "Clear filters" }).click();
    await page.waitForSelector('[data-testid="thread-row"]');
    await close();
  }, 90_000);

  it.each([[1440, 900], [390, 844]])("a search that matches nothing at %i names the words and offers Clear search", async (width, height) => {
    const { page, close } = await open(width, height, false);
    await inConversation(page, width);
    await page.locator('[data-testid="thread-search"]').first().fill("zzz-nothing");
    const empty = await explained(page, ["“zzz-nothing”"], ["Clear search"]);
    await empty.getByRole("button", { name: "Clear search" }).click();
    await page.waitForSelector('[data-testid="thread-row"]');
    await close();
  }, 90_000);
});
