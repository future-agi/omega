// The conversations rail pages with the keyboard, against the BUILT `omega dev` (no model call): with 101
// conversations, Next reaches the last page and Previous returns to the first. Each page step focuses the list's
// heading at once (the step used may not be shown on the new page), and the page arriving later never takes focus
// back from where the viewer moved it. No disabled page control is ever on screen.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { openEntry, STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

describe.each(e2eEngines())("Conversation pages in %s (built omega dev; no model call)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`rail-paging-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    for (let index = 0; index < 101; index += 1) {
      const response = await fetch(`${dev.url}/studio/v1/threads`, { method: "POST",
        headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json" }, body: JSON.stringify({ entryId: "support-tools" }) });
      expect(response.ok).toBe(true);
    }
  }, 180_000);

  afterAll(async () => {
    killAllDevServers();
    try { await browser?.close(); } finally { if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true }); }
  });

  const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);
  const disabledPageControls = (page: Page) => page.locator('nav[aria-label="Chat pages"] button:disabled').count();
  const rows = (page: Page) => page.locator(S.threadRow).count();
  // Hold every conversation-list response while a page step is pending, so checks run before the new page arrives.
  // Runs `step` with the list held; `whileHeld` checks the page before the new page can arrive. The hold is always
  // released, and a step that sends no list request fails within 15 s, naming the step.
  async function withListHeld(page: Page, name: string, step: () => Promise<void>, whileHeld: () => Promise<void>): Promise<void> {
    let free!: () => void, seen!: () => void;
    const held = new Promise<void>((resolve) => { free = resolve; });
    const requested = new Promise<void>((resolve) => { seen = resolve; });
    const list = (url: URL) => url.pathname.endsWith("/studio/v1/threads") && url.searchParams.has("offset");
    await page.route(list, async (route) => { seen(); await held; await route.continue(); });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await step();
      await Promise.race([requested, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${name} sent no conversation list request within 15 s`)), 15_000);
      })]);
      await whileHeld();
    } finally {
      clearTimeout(timer);
      free();
      // This helper owns every route on the page: remove them all once every running handler has finished.
      await page.unrouteAll({ behavior: "wait" });
    }
  }

  it("pages with the keyboard, focuses the list's heading at once, and never takes focus back later", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await openEntry(page, "support-tools");
    const next = page.locator('[data-testid="thread-next-page"]'), previous = page.locator('[data-testid="thread-previous-page"]');
    await next.waitFor({ timeout: 30_000 });
    await expect.poll(() => rows(page), { timeout: 15_000 }).toBe(100);
    expect(await previous.count()).toBe(0);
    expect(await disabledPageControls(page)).toBe(0);

    // Next: while the last page is held back, focus is already on the heading.
    await next.focus();
    await withListHeld(page, "Next", () => page.keyboard.press("Enter"), async () => {
      expect(await focused(page)).toBe("rail-title");
    });
    await previous.waitFor({ timeout: 30_000 });
    await expect.poll(() => rows(page), { timeout: 15_000 }).toBe(1);
    expect(await next.count()).toBe(0);
    expect(await focused(page)).toBe("rail-title");

    // Previous, then move focus away while the first page is held back: its arrival must not take focus back.
    await previous.focus();
    await withListHeld(page, "Previous", () => page.keyboard.press("Enter"), async () => {
      expect(await focused(page)).toBe("rail-title");
      await page.locator('[data-testid="rail-toggle"]').focus();
      expect(await focused(page)).toBe("rail-toggle");
    });
    await next.waitFor({ timeout: 30_000 });
    await expect.poll(() => rows(page), { timeout: 15_000 }).toBe(100);
    expect(await previous.count()).toBe(0);
    expect(await focused(page)).toBe("rail-toggle");
    expect(await disabledPageControls(page)).toBe(0);

    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 180_000);
});
