// One conversation across Chat and Graph, round 4, at 1440 and 390 px on the built `omega dev` and its real worker (the Studio
// fixture's scripted `support` agent): a run started in Graph with fields shows in Chat as a turn with its input and its
// result, scrolled into view, with a link back; the reply box says what the next reply sees; nothing in the transcript sits
// under the bar below it (nor under the Graph story's Now at strip) at 390; the open run is marked by a shape, not colour alone;
// two conversations never read the same in the list.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env.STUDIO_E2E_SHOTS;

describe.each([[1440, 900], [390, 844]] as const)("Chat and Graph, one conversation, at %i px", (width, height) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const phone = width < 600;
  const shot = async (name: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/r4-${name}-${String(width)}.png` }); };

  beforeAll(async () => {
    ws = await workspace(`chat-graph-r4-${width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, hasTouch: phone });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => { await browser?.close(); killAllDevServers(); });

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
  const toGraph = async () => { await page.locator('[data-testid="mode-graph"]').click(); await page.waitForSelector('[data-testid="agent-graph"]'); };
  const toChat = async () => { await page.locator('[data-testid="mode-chat"]').click(); await page.waitForSelector('[data-testid="chat-view"]'); };
  const runFromGraph = async (input: unknown) => {
    // An Agent entry's Graph composer is a message box; fields go in Advanced input.
    await page.waitForSelector('[data-testid="composer-message"]');
    // Advanced input is in the composer's Options.
    if (!(await page.locator('[data-testid="input-mode"]').isVisible())) await page.locator('[data-testid="composer-options"]').click();
    await page.locator('[data-testid="input-mode"]').click();
    await page.waitForSelector(S.runInput);
    await page.locator(S.runInput).fill(JSON.stringify(input));
    await page.locator(S.runSubmit).click();
    await page.waitForFunction(() => /[?&]run=/.test(window.location.hash) && /view=graph/.test(window.location.hash), undefined, { timeout: 30_000 });
    await page.waitForFunction(() => /\bDone\b/.test(document.body.innerText) || document.querySelectorAll('[data-testid="agent-graph"] [data-status="succeeded"]').length > 0, undefined, { timeout: 30_000 });
    await page.waitForTimeout(1_000);
  };

  it("shows a Graph run with fields as a turn in Chat: its input, its result, in view, with a link back", async () => {
    await openChat();
    await say("Hello", 1);
    await say("And again", 2);
    await say("A third time", 3);
    await toGraph();
    await runFromGraph({ topic: "weather", n: 3 });
    await toChat();
    const row = page.locator('[data-testid="chat-transcript"] [data-testid="chat-graph-run"]').last();
    await row.waitFor({ timeout: 15_000 });
    const result = row.locator('[data-testid="chat-graph-result"]');
    await result.waitFor({ timeout: 15_000 });
    expect((await row.innerText()).includes("topic weather"), "the row shows the topic field").toBe(true);
    // Once the run is over its row says what came of it (read again while it still goes).
    await page.waitForFunction(() => {
      const text = document.querySelector('[data-testid="chat-transcript"] [data-testid="chat-graph-run"]:last-of-type [data-testid="chat-graph-result"]')?.textContent ?? "";
      return text.trim() !== "" && !/Still running|Waiting for its turn/.test(text);
    }, undefined, { timeout: 20_000 });
    expect(/workflow_run_/.test(await row.innerText()), "the row shows no run id").toBe(false);
    // In view: inside the transcript's visible box, the reply box below it.
    await page.waitForFunction(() => {
      const r = document.querySelector('[data-testid="chat-transcript"] [data-testid="chat-graph-run"]:last-of-type')!.getBoundingClientRect();
      const box = document.querySelector('[data-testid="chat-transcript"]')!.getBoundingClientRect();
      return r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
    }, undefined, { timeout: 5_000 });
    await shot("chat-graph-run");
    await row.getByRole("button", { name: "Open in Graph" }).click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    expect(new URL(page.url()).hash).toMatch(/run=workflow_run_/);
    expect(watched.violations).toEqual([]);
  }, 150_000);

  it("keeps the conversation going after a Graph run on the same thread, and says what the reply sees", async () => {
    await openChat();
    await say("Start", 1);
    await toGraph();
    await runFromGraph({ topic: "orders" });
    await toChat();
    const thread = await page.locator('[data-testid="chat-view"]').getAttribute("data-thread-id");
    const note = page.locator('[data-testid="chat-fresh-note"]');
    await note.waitFor({ timeout: 10_000 });
    expect(/start fresh/i.test(await note.innerText()), "the note does not say start fresh").toBe(false);
    expect(/sees the messages above/.test(await note.innerText()), "the note says the next reply sees the messages above").toBe(true);
    const before = await page.locator('[data-testid="chat-message"][data-role="agent"]').count();
    await say("Follow up", before + 1);
    expect(await page.locator('[data-testid="chat-view"]').getAttribute("data-thread-id")).toBe(thread);
    expect(await page.locator('[data-testid="chat-graph-run"]').count()).toBeGreaterThan(0);
    expect(watched.violations).toEqual([]);
  }, 150_000);

  it("leaves nothing of the transcript under the bar below it or the Graph story's Now at strip", async () => {
    await openChat();
    await say("One", 1);
    await say("Two", 2);
    await toGraph();
    await runFromGraph({ topic: "phone" });
    await toChat();
    // The chat is read before a message is sent (until then Send sends nothing): its Graph run row is the sign it is.
    await page.waitForSelector('[data-testid="chat-transcript"] [data-testid="chat-graph-run"]', { timeout: 15_000 });
    await say("After the graph", 3);
    await page.locator('[data-testid="chat-transcript"]').evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await page.waitForTimeout(300);
    const chat = await page.evaluate(() => {
      const last = [...document.querySelectorAll('[data-testid="chat-transcript"] .chat-list > li')].at(-1)!.getBoundingClientRect();
      const box = document.querySelector('[data-testid="chat-transcript"]')!.getBoundingClientRect();
      const composer = document.querySelector('[data-testid="chat-input"]')!.getBoundingClientRect();
      return { lastBottom: last.bottom, boxBottom: box.bottom, composerTop: composer.top };
    });
    expect(chat.lastBottom, JSON.stringify(chat)).toBeLessThanOrEqual(Math.min(chat.boxBottom, chat.composerTop) + 1);
    await toGraph();
    if (phone) {
      const strip = page.locator('[data-testid="now-at-strip"]');
      await strip.waitFor({ timeout: 10_000 });
      await page.locator(".story-scroll").evaluate((node) => { node.scrollTop = node.scrollHeight; });
      await page.waitForTimeout(300);
      const story = await page.evaluate(() => {
        const bar = document.querySelector('[data-testid="now-at-strip"]')!.getBoundingClientRect();
        const scroll = document.querySelector(".story-scroll")!.getBoundingClientRect();
        const cards = [...document.querySelectorAll(".story-scroll [data-testid^='turn'], .story-scroll .turn")];
        const top = Math.min(...cards.map((node) => node.getBoundingClientRect().top));
        return { barBottom: bar.bottom, scrollTop: scroll.top, firstCardTop: top, count: cards.length };
      });
      // The strip sits above the scrolling story, never over it.
      expect(story.scrollTop, JSON.stringify(story)).toBeGreaterThanOrEqual(story.barBottom - 1);
    }
    await shot("graph-end");
  }, 150_000);

  it("marks the open run in the list by a shape as well as aria-current, and gives two conversations of one agent two titles", async () => {
    await openChat();
    await say("hello there", 1);
    const openRail = async () => {
      if (phone && (await page.locator('[data-testid="threads-rail"][data-open="true"]').count()) === 0) await page.locator('[data-testid="header-conversations"], [data-testid="rail-toggle"]').first().click();
      await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]');
    };
    await openRail();
    await page.locator('[data-testid="thread-new"]').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-message"]').length === 0, undefined, { timeout: 10_000 });
    await say("hello there", 1);
    await openRail();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="thread-open"]').length >= 2, undefined, { timeout: 15_000 });
    const titles = await page.locator('[data-testid="thread-open"] .thread-label').allInnerTexts();
    expect(titles.length).toBeGreaterThanOrEqual(2);
    expect(new Set(titles).size, "the thread titles are all different").toBe(titles.length);
    if ((await page.locator('[data-testid="thread-run"]').count()) === 0) await page.locator('[data-testid="thread-caret"]').first().click();
    const open = page.locator('[data-testid="thread-run"][aria-current="page"]');
    await open.first().waitFor({ timeout: 10_000 });
    expect(await open.first().locator('[data-testid="thread-run-open"]').count()).toBe(1);
    expect(await page.locator('[data-testid="thread-run-open"]').count()).toBe(1);
    await shot("rail");
  }, 150_000);
});
