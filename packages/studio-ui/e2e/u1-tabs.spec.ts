// Lane U1, S1: several Studio tabs in ONE browser (one context, so one connection pool: six HTTP/1.1 connections to
// omega dev), in Chromium, Firefox and WebKit (Playwright 1.60) against the BUILT `omega dev` on a copy of the Studio
// fixture (function models, deterministic). The verifier's case (s1-u1 verify2): each tab held its own project change
// stream and its own dev stream, so a third tab had no connection left for its reads and stayed loading.
//  1. Three Home tabs open one after another; every one is ready within 15 s, and between them the browser opened the
//     change stream once (the tabs share it; shared-stream.ts). Home never says a worker is starting meanwhile.
//  2. A decision started from the API reaches Waiting for you, and the header's count, in all three tabs.
//  3. The first tab (the one holding the stream) is closed: the next tab opens it again, once, and a second decision
//     reaches both tabs left, with the header's count at 2 in each.
// Every non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page error.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const CHANGES = "/studio/v1/changes/stream";

describe.each(e2eEngines())("U1 three Studio tabs in one browser in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext | undefined;

  beforeAll(async () => {
    ws = await workspace(`u1-tabs-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await watched?.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const changeStreams = () => watched!.requests.filter((item) => new URL(item.url).pathname === CHANGES).length;
  async function decide(name: string): Promise<void> {
    const thread = await dev.api("/studio/v1/threads", { entryId: "review-gate", name });
    await dev.api(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { order: name } });
  }
  const waitingRow = (page: Page, name: string) => page.locator('[data-testid="home-waiting-row"]', { hasText: name });
  const badge = async (page: Page) => (await page.locator(S.waitingBadge).textContent().catch(() => ""))?.trim() ?? "";

  it("three Home tabs in one browser all load, share one change stream, and each hears every decision, also after the first tab closes", async () => {
    watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const pages: Page[] = [];
    const sawWorker: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      pages.push(page);
    }
    for (const [index, page] of pages.entries()) {
      const started = Date.now();
      while (await page.locator(HOME_READY).count() === 0) {
        if (Date.now() - started > 15_000) throw new Error(`tab ${index + 1} is still ${await page.locator('[data-testid="entries-home"]').getAttribute("data-state")}`);
        const words = await page.evaluate(() => document.body.innerText);
        if (words.includes("Starting the project worker")) sawWorker.push(`tab ${index + 1}`);
        await page.waitForTimeout(250);
      }
    }
    expect(sawWorker, "no tab said a worker was starting while the worker ran").toEqual([]);
    expect(changeStreams(), "the browser opened the change stream once for three tabs").toBe(1);

    await decide("Refund for order A-3003");
    for (const [index, page] of pages.entries()) {
      await waitingRow(page, "Refund for order A-3003").waitFor({ timeout: 15_000 });
      await expect.poll(() => badge(page), { message: `tab ${index + 1}'s count` }).toMatch(/^1 waiting/);
    }

    await pages[0]!.close();
    const left = pages.slice(1);
    await decide("Refund for order A-4004");
    for (const [index, page] of left.entries()) {
      await waitingRow(page, "Refund for order A-4004").waitFor({ timeout: 15_000 });
      await expect.poll(() => badge(page), { message: `tab ${index + 2}'s count` }).toMatch(/^2 waiting/);
      expect(await page.locator('[data-testid="entries-home"]').getAttribute("data-live")).toBe("true");
    }
    expect(changeStreams(), "the next tab opened it again, once").toBe(2);
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  }, 120_000);
});
