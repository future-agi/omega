// An agent's Graph on a phone (390 x 844) and on a wide window (1440 x 900) on the built `omega dev` and its real worker
// (the Studio fixture's scripted `support` agent): the story takes the room the page leaves it, the input box under it
// (the message box the Agent entry opens with) does not take half the screen, and a turn picked above the newest, in
// Chat's conversations rail or in Graph, is the one the story shows, marked and in view.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env.STUDIO_E2E_SHOTS;

describe.each([
  { name: "phone", width: 390, height: 844 },
  { name: "wide", width: 1440, height: 900 }
])("an agent's Graph story at $width px", ({ name, width, height }) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const shot = async (what: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/graph-story-${name}-${what}.png` }); };

  beforeAll(async () => {
    ws = await workspace(`graph-story-${name}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, ...(width < 600 ? { hasTouch: true } : {}) });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => { await browser?.close(); killAllDevServers(); });

  const say = async (text: string, replies: number) => {
    await page.locator('[data-testid="chat-input"]').fill(text);
    await page.locator('[data-testid="chat-send"]').click();
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]').length >= n, replies, { timeout: 30_000 });
  };
  const runOf = () => /[?&]run=([^&]+)/.exec(page.url())?.[1];
  // Where the picked turn's head is against the story's box: in view, marked, the only one marked.
  const pickedInView = async (runId: string) => {
    await page.waitForFunction((id) => document.querySelector(`.story-scroll [data-testid="turn"][data-run-id="${id}"]`)?.getAttribute("aria-current") === "true", runId, { timeout: 10_000 });
    // Late turns and their steps have come in, and the story has settled.
    await page.waitForTimeout(1_000);
    return page.evaluate((id) => {
      const box = document.querySelector(".story-scroll")!.getBoundingClientRect();
      const turn = document.querySelector(`.story-scroll [data-testid="turn"][data-run-id="${id}"] .turn-head`)!.getBoundingClientRect();
      const inView = turn.top >= box.top - 1 && turn.bottom <= box.bottom + 1;
      return { inView, marked: document.querySelectorAll('.story-scroll [data-testid="turn"][aria-current="true"]').length, boxTop: Math.round(box.top), boxBottom: Math.round(box.bottom), turnTop: Math.round(turn.top) };
    }, runId);
  };

  it("shows the turn picked in Chat's rail when Graph opens, and again after a reload", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await say("Hello", 1);
    await say("And again", 2);
    await say("A third time", 3);
    const newest = runOf();
    if (await page.locator(S.rail).getAttribute("data-open") !== "true") await page.locator(`${S.rail} [data-testid="rail-toggle"]`).click();
    await expect.poll(() => page.locator(S.threadRun).count()).toBe(3);
    // "Turn 1", the oldest of the three.
    const first = page.locator(`${S.threadRun}[title="Turn 1"]`);
    const picked = await first.getAttribute("data-run-id");
    expect(picked).not.toBe(newest);
    await first.click();
    await expect.poll(runOf).toBe(picked);
    // On a phone the rail lies over the page: it is closed again before Graph is picked.
    if (width < 600 && await page.locator(S.rail).getAttribute("data-open") === "true") await page.keyboard.press("Escape");
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    await page.waitForFunction(() => document.querySelectorAll('.story-scroll [data-testid="turn"]').length >= 3, undefined, { timeout: 20_000 });
    const opened = await pickedInView(picked!);
    await shot("chat-pick");
    expect(opened.marked, "one turn marked").toBe(1);
    expect(opened.inView, `turn picked in Chat in view on Graph open ${JSON.stringify(opened)}`).toBe(true);

    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('.story-scroll [data-testid="turn"]').length >= 3, undefined, { timeout: 20_000 });
    const reloaded = await pickedInView(picked!);
    expect(reloaded.inView, `turn picked in Chat in view after a reload ${JSON.stringify(reloaded)}`).toBe(true);
  }, 150_000);

  it("gives the story the room, and shows the turn picked above the newest", async () => {
    // The newest turn picked again: the story follows its end.
    const last = await page.locator('.story-scroll [data-testid="turn"]').last().getAttribute("data-run-id");
    await page.evaluate((runId) => { window.location.hash = window.location.hash.replace(/run=[^&]+/, `run=${runId}`); }, last!);
    // The composer the Agent entry opens with is its message box.
    await page.waitForSelector('[data-testid="story"] [data-testid="composer-message"]');
    await page.waitForTimeout(500);
    const room = await page.evaluate(() => {
      const scroll = document.querySelector(".story-scroll")!.getBoundingClientRect();
      const composer = document.querySelector('[data-testid="story"] .composer')?.getBoundingClientRect();
      return { story: Math.round(scroll.height), composer: Math.round(composer?.height ?? 0), width: Math.round(scroll.width) };
    });
    await shot("room");
    expect(room.composer, `composer shown ${JSON.stringify(room)}`).toBeGreaterThan(0);
    if (width < 600) {
      // The story is what is read here: the whole width and the most of the height (the page's header and the Graph bar
      // take the rest); the input box, while nobody types in it, a quarter of the screen at most.
      expect(room.story, JSON.stringify(room)).toBeGreaterThanOrEqual(height * 0.4);
      expect(room.composer, JSON.stringify(room)).toBeLessThanOrEqual(height / 4);
      expect(room.width, JSON.stringify(room)).toBeGreaterThanOrEqual(width - 2);
    }

    // Pick the first turn in Graph (as a link does): the story shows it, marked, not the newest turn.
    const first = await page.locator('.story-scroll [data-testid="turn"][data-turn="1"]').getAttribute("data-run-id");
    await page.evaluate((runId) => { window.location.hash = window.location.hash.replace(/run=[^&]+/, `run=${runId}`); }, first!);
    const seen = await pickedInView(first!);
    await shot("picked");
    expect(seen.inView, `turn picked in Graph in view ${JSON.stringify(seen)}`).toBe(true);
    expect(watched.violations).toEqual([]);
  }, 150_000);
});
