// One conversation across Chat and Graph, at 1440 and 390 px, on the built `omega dev` and its real worker (the Studio
// fixture's scripted `support` agent). The Graph view's header names the run that is open; the conversations list gives a
// phone its screen back once a conversation is picked; the tools pill leaves the map's zoom controls free; the Chat rail
// marks the open run at once; a run started in Graph says what it was started with, and Chat says what the next reply sees.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const hashOf = (page: Page) => new URL(page.url()).hash;
const SHOTS = process.env.STUDIO_E2E_SHOTS;

describe.each([[1440, 900], [390, 844]] as const)("Chat and Graph at %i px", (width, height) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const phone = width < 600;

  const shot = async (name: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/${name}-${String(width)}.png` }); };

  beforeAll(async () => {
    ws = await workspace(`chat-graph-r2-${width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, hasTouch: phone });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  const openChat = async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
  };

  const say = async (text: string, replies: number) => {
    await page.locator('[data-testid="chat-input"]').fill(text);
    await page.locator('[data-testid="chat-send"]').click();
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]').length >= n, replies, { timeout: 30_000 });
  };

  const backToChat = async () => {
    await page.locator('[data-testid="mode-chat"]').click();
    try { await page.waitForSelector('[data-testid="chat-view"]', { timeout: 15_000 }); } catch (error) {
      if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/stuck-${String(width)}.png` });
      throw new Error(`Chat did not open: ${page.url()}`, { cause: error });
    }
  };

  const toGraph = async () => {
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
  };

  const runFromGraph = async (input: unknown) => {
    // An Agent entry's Graph composer is a message box; fields go in Advanced input.
    await page.waitForSelector('[data-testid="composer-message"]');
    // Advanced input is in the composer's Options.
    if (!(await page.locator('[data-testid="input-mode"]').isVisible())) await page.locator('[data-testid="composer-options"]').click();
    await page.locator('[data-testid="input-mode"]').click();
    await page.waitForSelector(S.runInput);
    await page.locator(S.runInput).fill(typeof input === "string" ? JSON.stringify(input) : JSON.stringify(input));
    await page.locator(S.runSubmit).click();
    await page.waitForFunction(() => /[?&]run=/.test(window.location.hash) && /view=graph/.test(window.location.hash), undefined, { timeout: 30_000 });
    // The run's own answer lands in Graph (the scripted reply takes about two seconds); Chat is asked for after that.
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-graph"] [data-status="succeeded"], [data-testid="agent-graph"] .story-turn-done').length > 0 || /\bDone\b/.test(document.body.innerText), undefined, { timeout: 30_000 });
    await page.waitForTimeout(1_000);
  };

  it("names the open run in the Graph view's header, with its full text in a title, and no empty band under it", async () => {
    await openChat();
    await say("Where is order 1?", 1);
    await say("Where is order 2?", 2);
    await toGraph();
    if (!phone) {
      // Beside the map, its own head says where the map is.
      expect(/^Turn 2/.test(await page.locator('[data-testid="map-where"]').innerText()), "the map head names turn 2").toBe(true);
    } else {
      const label = page.locator('[data-testid="graph-run-label"]');
      await label.waitFor({ timeout: 15_000 });
      expect(/^Turn 2/.test(await label.innerText()), "the run label names turn 2").toBe(true);
      expect(/^Turn 2/.test((await label.getAttribute("title")) ?? ""), "the run label's title names turn 2").toBe(true);
      const barBox = (await page.locator(".agent-graph-bar").boundingBox())!;
      const labelBox = (await label.boundingBox())!;
      expect(labelBox.y).toBeGreaterThanOrEqual(barBox.y);
      expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(barBox.y + barBox.height + 1);
      expect(labelBox.x).toBeGreaterThanOrEqual(0);
      expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      // The bar is the run and the toggle on one row, Story / Map and the tools on rows of their own: no empty band under them.
      expect(barBox.height).toBeLessThanOrEqual(phone ? 140 : 76);
      const gap = await page.evaluate(() => {
        const bar = document.querySelector(".agent-graph-bar")!.getBoundingClientRect();
        const next = document.querySelector('[data-testid="now-at-strip"], .story-pane')!.getBoundingClientRect();
        return next.top - bar.bottom;
      });
      expect(gap).toBeLessThanOrEqual(2);
    }
    await shot("graph-header");
    expect(watched.violations).toEqual([]);
  }, 120_000);

  it("keeps the tools pill off the map's zoom controls", async () => {
    await openChat();
    await toGraph();
    await page.waitForSelector('[data-testid="agent-tools"]');
    // A phone shows the map behind "Map": open it, with the bar still above.
    if (phone) await page.locator('[data-testid="now-at-strip"], [data-testid="map-open"], button:has-text("Map")').first().click().catch(() => undefined);
    await page.waitForSelector(".map-controls", { state: "visible" });
    const boxes = await page.evaluate(() => {
      const box = (selector: string) => { const r = document.querySelector(selector)!.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
      return { tools: box('[data-testid="agent-tools"]'), controls: [...document.querySelectorAll(".map-controls .map-control")].map((node) => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }) };
    });
    expect(boxes.controls.length).toBeGreaterThan(0);
    for (const control of boxes.controls) {
      const apart = control.x + control.w <= boxes.tools.x || boxes.tools.x + boxes.tools.w <= control.x || control.y + control.h <= boxes.tools.y || boxes.tools.y + boxes.tools.h <= control.y;
      expect(apart, JSON.stringify({ control, tools: boxes.tools })).toBe(true);
    }
    await shot("tools-controls");
  }, 120_000);

  it("a run started in Graph with fields shows their values in Chat, and says what the next reply sees where the reply box is", async () => {
    await openChat();
    await say("Hello", 1);
    await toGraph();
    await runFromGraph({ order: 1042, priority: "high" });
    await backToChat();
    const row = page.locator('[data-testid="chat-transcript"] [data-testid="chat-graph-run"]').last();
    await row.waitFor({ timeout: 15_000 });
    const text = await row.innerText();
    expect(text.includes("order 1042"), "the row shows the order field").toBe(true);
    expect(text.includes("priority high"), "the row shows the priority field").toBe(true);
    const fresh = page.locator('[data-testid="chat-fresh-note"]');
    await fresh.waitFor({ timeout: 5_000 });
    expect(/start fresh/i.test(await fresh.innerText()), "the note does not say start fresh").toBe(false);
    expect(/does not see the run started in Graph/.test(await fresh.innerText()), "the note says the next reply does not see the Graph run").toBe(true);
    const freshBox = (await fresh.boundingBox())!;
    const inputBox = (await page.locator('[data-testid="chat-input"]').boundingBox())!;
    expect(Math.abs(freshBox.y - inputBox.y)).toBeLessThan(160);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot("chat-fresh");
    expect(watched.violations).toEqual([]);
  }, 120_000);

  it("marks the run that was open in Graph in the Chat rail at once, whether it was a message or fields", async () => {
    await openChat();
    await say("One", 1);
    await toGraph();
    await runFromGraph("From the graph");
    await backToChat();
    await toGraph();
    await runFromGraph({ x: 2 });
    await backToChat();
    if (phone) await page.locator('[data-testid="rail-toggle"]').first().click();
    await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]');
    await page.waitForSelector('[data-testid="thread-open"]');
    if ((await page.locator('[data-testid="thread-run"]').count()) === 0) await page.locator('[data-testid="thread-caret"]').first().click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="thread-run"]').length >= 3, undefined, { timeout: 15_000 });
    const marked = await page.evaluate(() => [...document.querySelectorAll('[data-testid="thread-run"]')].map((node) => ({ id: node.getAttribute("data-run-id"), current: node.getAttribute("aria-current") })));
    expect(marked.at(-1)?.current, JSON.stringify(marked)).toBe("page");
    expect(marked.filter((item) => item.current === "page")).toHaveLength(1);
  }, 120_000);

  if (phone) {
    it("closes the conversations list once a conversation is picked, and puts keyboard focus in the opened conversation", async () => {
      await openChat();
      await say("First", 1);
      // A second conversation.
      await page.locator('[data-testid="header-conversations"], [data-testid="rail-toggle"]').first().click();
      const rail = page.locator('[data-testid="threads-rail"]');
      await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]');
      await page.waitForSelector('[data-testid="thread-open"]');
      await page.locator('[data-testid="thread-open"]').first().click();
      await page.waitForSelector('[data-testid="chat-transcript"]');
      expect(await rail.getAttribute("data-open")).toBe("false");
      const focus = await page.evaluate(() => { const a = document.activeElement; return { inChat: a?.closest('[data-testid="chat-view"] .chat-main') !== null, tag: a?.tagName, id: a?.getAttribute("data-testid") }; });
      expect(focus.inChat, JSON.stringify(focus)).toBe(true);
      await shot("drawer-closed");
    }, 120_000);
  }
});
