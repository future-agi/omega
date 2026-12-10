// The Graph story's Now at strip on a phone (390 x 844), on the built `omega dev` and its real worker (the Studio fixture's
// scripted `support` agent): nothing in the story sits under the strip. A turn picked in Chat and shown as Graph opens has
// its "You · Turn N" head below the strip, as has the story's line of totals at its top; once a turn sent from Graph, or
// sent in Chat as Graph opens on it, is done, the newest turn's head is not cut off behind the strip either.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env.STUDIO_E2E_SHOTS;

describe("the Graph story's Now at strip at 390 px", () => {
  const width = 390;
  const height = 844;
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const shot = async (name: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/r6-strip-${name}.png` }); };

  beforeAll(async () => {
    ws = await workspace("chat-graph-r6-strip");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, hasTouch: true });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => { await browser?.close(); killAllDevServers(); });

  const say = async (text: string, replies: number) => {
    await page.locator('[data-testid="chat-input"]').fill(text);
    await page.locator('[data-testid="chat-send"]').click();
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]').length >= n, replies, { timeout: 30_000 });
  };
  const runOf = () => /[?&]run=([^&]+)/.exec(page.url())?.[1];
  const toGraph = async () => {
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    await page.waitForSelector('[data-testid="now-at-strip"]', { timeout: 10_000 });
  };
  // The turn shown is marked, its steps have been read and the story has settled.
  const settled = async (runId: string) => {
    await page.waitForFunction((id) => document.querySelector(`.story-scroll [data-testid="turn"][data-run-id="${id}"]`)?.getAttribute("aria-current") === "true", runId, { timeout: 20_000 });
    await page.waitForTimeout(1_500);
  };
  // Where a turn's head ("You · Turn N" and the input under it) and the story's totals line are against the strip: a line
  // is under the strip when its box and the strip's share a height on the screen (drawn over it, or cut off behind it).
  const boxes = (runId: string) => page.evaluate((id) => {
    const strip = document.querySelector('[data-testid="now-at-strip"]')!.getBoundingClientRect();
    const scroll = document.querySelector(".story-scroll")!.getBoundingClientRect();
    const turn = document.querySelector(`.story-scroll [data-testid="turn"][data-run-id="${id}"]`)!.getBoundingClientRect();
    const head = document.querySelector(`.story-scroll [data-testid="turn"][data-run-id="${id}"] .turn-head`)!.getBoundingClientRect();
    const totals = document.querySelector('.story-scroll [data-testid="conversation-totals"]')?.getBoundingClientRect();
    const under = (box: DOMRect | undefined) => box !== undefined && box.top < strip.bottom - 1 && box.bottom > strip.top + 1;
    return {
      headUnder: under(head), totalsUnder: under(totals),
      // A turn the story has room for is shown whole, its head below the strip.
      fits: turn.height + 16 <= scroll.height, headInView: head.top >= scroll.top - 1 && head.top >= strip.bottom - 1 && head.bottom <= scroll.bottom + 1
    };
  }, runId);
  const newestRun = async () => (await page.locator('.story-scroll [data-testid="turn"]').last().getAttribute("data-run-id"))!;

  it("keeps the shown turn's head and the totals line clear of the strip: a turn picked in Chat, a run sent from Graph, the newest from Chat", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await say("Hello", 1);
    await say("And again", 2);
    await say("A third time", 3);

    // "Turn 2", picked in Chat's rail, above the newest.
    if (await page.locator(S.rail).getAttribute("data-open") !== "true") await page.locator('[data-testid="header-conversations"], [data-testid="rail-toggle"]').first().click();
    await expect.poll(() => page.locator(S.threadRun).count()).toBe(3);
    const second = page.locator(`${S.threadRun}[title="Turn 2"]`);
    const picked = (await second.getAttribute("data-run-id"))!;
    await second.click();
    await expect.poll(runOf).toBe(picked);
    if (await page.locator(S.rail).getAttribute("data-open") === "true") await page.keyboard.press("Escape");
    await toGraph();
    await settled(picked);
    const fromChat = await boxes(picked);
    await shot("picked");
    expect(fromChat.headUnder, "picked turn head under strip").toBe(false);
    expect(fromChat.headInView, "picked turn head in view").toBe(true);
    expect(fromChat.totalsUnder, "totals line under strip").toBe(false);

    // A message sent from Graph's composer: once it is done, the newest turn's head is not under the strip.
    await page.locator('[data-testid="composer-message"]').fill("From the graph");
    await page.locator(S.runSubmit).click();
    await page.waitForFunction(() => {
      const turns = document.querySelectorAll('.story-scroll [data-testid="turn"]');
      return turns.length >= 4 && turns[turns.length - 1]!.getAttribute("data-at-rest") === "true";
    }, undefined, { timeout: 30_000 });
    const sent = await newestRun();
    await settled(sent);
    const afterRun = await boxes(sent);
    await shot("graph-run");
    expect(afterRun.headUnder, "newest turn head under strip after a Graph run").toBe(false);
    if (afterRun.fits) expect(afterRun.headInView, "newest turn head in view after a Graph run").toBe(true);
    expect(afterRun.totalsUnder, "totals line under strip").toBe(false);

    // The newest turn, sent in Chat, as Graph opens on it.
    await page.locator('[data-testid="mode-chat"]').click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await say("Back in Chat", 5);
    const latest = runOf()!;
    await toGraph();
    await settled(latest);
    const newest = await boxes(latest);
    await shot("newest");
    expect(newest.headUnder, "newest turn head under strip from Chat").toBe(false);
    if (newest.fits) expect(newest.headInView, "newest turn head in view from Chat").toBe(true);
    expect(newest.totalsUnder, "totals line under strip").toBe(false);
    expect(watched.violations).toEqual([]);
  }, 180_000);
});
