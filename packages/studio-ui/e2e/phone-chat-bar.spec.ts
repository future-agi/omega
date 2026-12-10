// Chat's bar on a phone (390 x 844), in Chromium against the BUILT `omega dev` on a copy of the Studio fixture project
// (support answers with a keyless function model, so the run is deterministic). The bar is two rows: the agent's name,
// Chat | Graph and ⋯ on the first; the Run settings summary row (the assistant, the model and the project, in words not cut;
// it opens them as a sheet) on the second. "Ran with …" for the reply on screen sits in that sheet, under the three choices,
// so the bar stays two rows after a reply too. ⋯ > "Show more choices" is offered only where the "more" row would hold a
// choice (the reasoning effort); with a function model it is not offered.
// No two boxes in the bar overlap (the closed conversations strip's button at its left edge included), every target is at
// least 44 px each way, the page does not scroll sideways, and the transcript starts under the bar. Screenshots go to
// .omega/e2e/phone-chat-bar (ignored).
//   pnpm --filter @omega/studio-ui exec vitest run --dir e2e e2e/phone-chat-bar.spec.ts

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { REPO, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = path.join(REPO, ".omega", "e2e", "phone-chat-bar");

interface Box { readonly name: string; readonly target: boolean; readonly left: number; readonly right: number; readonly top: number; readonly bottom: number; readonly width: number; readonly height: number }

/** Every drawn box in the chat bar a person reads or presses, the bar's own box, and the page's width. */
const measure = (page: Page) => page.evaluate(() => {
  const bar = document.querySelector<HTMLElement>('[data-testid="chat-bar"]')!;
  const drawn = (item: HTMLElement) => {
    if (item.closest("[hidden], .sr-only") !== null) return false;
    const style = getComputedStyle(item);
    if (style.visibility === "hidden" || style.position === "absolute") return false;
    const box = item.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const named = (item: HTMLElement) => item.getAttribute("data-testid") ?? item.className.toString().split(" ")[0] ?? item.tagName;
  // The closed conversations strip's button sits over the bar's left edge, so it is measured with the bar.
  const railToggle = document.querySelector<HTMLElement>('.chat-workspace > .rail-closed [data-testid="rail-toggle"]');
  const boxes = [...bar.querySelectorAll<HTMLElement>("button, select, a[href], input, .run-title, .ran-with, .preset-new-runs, .quiet, [role=status], [role=alert]"), ...(railToggle === null ? [] : [railToggle])]
    .filter(drawn)
    // A target holds its own words: count the control, not the words inside it.
    .filter((item) => item.parentElement?.closest("button, select, a[href], .ran-with") === null || item.matches("button, select, a[href]"))
    .map((item) => {
      const box = item.getBoundingClientRect();
      return { name: named(item), target: item.matches("button, select, a[href], input"), left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
    });
  const more = document.querySelector<HTMLElement>('[data-testid="chat-run-settings-row"]');
  const moreBox = more?.getBoundingClientRect();
  const transcript = document.querySelector<HTMLElement>(".chat-scroll")?.getBoundingClientRect();
  const summary = bar.querySelector<HTMLElement>('[data-testid="run-settings-summary"]');
  return {
    bar: bar.getBoundingClientRect().toJSON() as DOMRect,
    // The summary is one line (a 44 px target), cut with an ellipsis where it must; its title holds all its words.
    summaryOneLine: summary !== null && summary.getBoundingClientRect().height <= 46 && summary.scrollHeight <= summary.clientHeight
      && summary.title !== "" && (summary.textContent ?? "").endsWith(summary.title),
    boxes,
    more: more === null || moreBox === undefined ? undefined : { height: moreBox.height, items: [...more.querySelectorAll<HTMLElement>("button, select, a[href], input, .ran-with")].filter(drawn).length },
    transcriptTop: transcript?.top,
    scrollWidth: document.documentElement.scrollWidth,
    window: window.innerWidth
  };
});

type Measured = Awaited<ReturnType<typeof measure>>;
const one = (measured: Measured, name: string): Box => {
  const found = measured.boxes.find((box) => box.name === name);
  expect(found, `${name} is drawn in the bar: ${JSON.stringify(measured.boxes.map((box) => box.name))}`).toBeDefined();
  return found!;
};
const sameRow = (a: Box, b: Box) => a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

/** The rules every state of the bar keeps: no overlap, 44 px targets, nothing past the window, the transcript under the bar. */
function expectTidy(measured: Measured, label: string): void {
  expect(measured.scrollWidth, `${label}: the page does not scroll sideways`).toBeLessThanOrEqual(measured.window);
  for (const box of measured.boxes) {
    expect(box.left, `${label}: ${box.name} starts inside the window`).toBeGreaterThanOrEqual(-0.5);
    expect(box.right, `${label}: ${box.name} ends inside the window`).toBeLessThanOrEqual(measured.window + 0.5);
    if (box.target) {
      expect(box.height, `${label}: ${box.name} is at least 44 px tall`).toBeGreaterThanOrEqual(44);
      expect(box.width, `${label}: ${box.name} is at least 44 px wide`).toBeGreaterThanOrEqual(44);
    }
  }
  for (const [at, a] of measured.boxes.entries()) for (const b of measured.boxes.slice(at + 1)) {
    const apart = a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;
    expect(apart, `${label}: ${a.name} and ${b.name} overlap: ${JSON.stringify([a, b])}`).toBe(true);
  }
  for (const box of measured.boxes) expect(box.bottom, `${label}: ${box.name} lies inside the bar`).toBeLessThanOrEqual(measured.bar.bottom + 0.5);
  if (measured.transcriptTop !== undefined) expect(measured.transcriptTop, `${label}: the transcript starts under the bar`).toBeGreaterThanOrEqual(measured.bar.bottom - 0.5);
  // The "more" row is drawn only while it holds a control or "Ran with …"; empty, it takes no room.
  if (measured.more !== undefined && measured.more.items === 0) expect(measured.more.height, `${label}: an empty more row takes no room`).toBe(0);
}

/** Row 1: the conversations button, name, Chat | Graph, ⋯; row 2: the Run settings summary, under row 1, its words whole;
 *  anything else drawn in the bar is in the more row, under both. Without the more row the bar is two 44 px rows tall at most. */
function expectTwoRows(measured: Measured, label: string, moreOpen: boolean): void {
  const title = one(measured, "run-title");
  const menu = one(measured, "chat-menu");
  const segments = measured.boxes.filter((box) => box.name === "mode-chat" || box.name === "mode-graph");
  expect(segments.length, `${label}: mode-segment count`).toBeGreaterThan(0);
  const rail = one(measured, "rail-toggle");
  const first = [title, rail, menu, ...segments];
  for (const item of first) expect(sameRow(title, item), `${label}: ${item.name} shares the first row with the name`).toBe(true);
  const summary = one(measured, "run-settings-summary");
  const firstBottom = Math.max(...first.map((box) => box.bottom));
  expect(summary.top, `${label}: run-settings-summary top vs first row`).toBeGreaterThanOrEqual(firstBottom - 0.5);
  expect(measured.summaryOneLine, `${label}: run-settings-summary one line with its words in its title`).toBe(true);
  for (const box of measured.boxes.filter((item) => !first.includes(item) && item !== summary)) {
    expect(box.top, `${label}: ${box.name} is in the more row, under the summary`).toBeGreaterThanOrEqual(summary.bottom - 0.5);
  }
  if (!moreOpen) expect(measured.bar.height, `${label}: the bar is two rows tall at most`).toBeLessThanOrEqual(2 * 44 + 24);
}

describe("Chat's bar at 390 px", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;

  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    ws = await workspace("phone-chat-bar");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width: 390, height: 844 } });
    page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
  }, 120_000);
  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("a new chat: the name, Chat | Graph and ⋯ on the first row, the Run settings summary on the second, nothing overlapping", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await page.waitForSelector('[data-testid="chat-bar"] [data-testid="run-settings-summary"]');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, "new-chat.png") });
    const measured = await measure(page);
    console.log("CHATBAR390 new", JSON.stringify(measured));
    expectTwoRows(measured, "new chat", false);
    expectTidy(measured, "new chat");
  }, 60_000);

  it("after a reply: the bar still keeps two rows", async () => {
    await page.locator('[data-testid="chat-input"]').fill("Where is my refund?");
    await page.locator('[data-testid="chat-input"]').press("Enter");
    await page.waitForFunction(() => {
      const replies = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
      return replies.length === 1 && replies[0]?.getAttribute("data-status") === "succeeded";
    }, undefined, { timeout: 30_000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(SHOTS, "after-reply.png") });
    const measured = await measure(page);
    console.log("CHATBAR390 reply", JSON.stringify(measured));
    expectTwoRows(measured, "after a reply", false);
    expect(measured.boxes.some((box) => box.name === "ran-with" || box.name === "preset-new-runs"), "ran-with or preset-new-runs in chat-bar").toBe(false);
    expectTidy(measured, "after a reply");
  }, 60_000);

  it("⋯ offers no Show more choices when the more row would be empty (a function model takes no reasoning effort); the two rows stay", async () => {
    await page.locator('[data-testid="chat-menu"]').click();
    await page.waitForSelector('[role="menu"]');
    expect(await page.locator('[data-testid="chat-run-settings"]').count(), "no item that opens an empty row").toBe(0);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, "menu-closed.png") });
    const measured = await measure(page);
    console.log("CHATBAR390 menu", JSON.stringify(measured));
    expect(await page.locator('[data-testid="chat-run-settings-row"]').count(), "no more row").toBe(0);
    expectTwoRows(measured, "after the menu", false);
    expectTidy(measured, "after the menu");
    expect(watched.errors).toEqual([]);
  }, 60_000);

  it("the Run settings sheet says Ran with … under the three choices, and ⋯ adds no row to the bar", async () => {
    await page.locator('[data-testid="chat-menu"]').click();
    expect(await page.locator('[data-testid="chat-run-settings"]').count(), "chat-run-settings count").toBe(0);
    await page.keyboard.press("Escape");
    const before = await page.locator('[data-testid="chat-bar"]').boundingBox();
    await page.locator('[data-testid="run-settings-summary"]').click();
    await page.waitForSelector('[data-testid="run-settings-more"] [data-testid="ran-with"]', { state: "visible" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, "sheet-ran-with.png") });
    const ranWith = await page.locator('[data-testid="run-settings-more"] [data-testid="ran-with"]').boundingBox();
    const window = page.viewportSize()!;
    expect(ranWith!.x + ranWith!.width, "ran-with right edge in viewport").toBeLessThanOrEqual(window.width + 0.5);
    // The sheet lies over the page: the bar keeps its two rows' height.
    expect((await page.locator('[data-testid="chat-bar"]').boundingBox())!.height, "chat-bar height").toBeLessThanOrEqual(before!.height + 0.5);
    await page.locator('[data-testid="run-settings-close"]').click();
    expect(watched.errors).toEqual([]);
  }, 60_000);

  it("in Graph: Chat | Graph above the graph are 44 px targets inside the window", async () => {
    await page.locator('[data-testid="chat-bar"] [data-testid="mode-graph"]').click();
    await page.waitForSelector('.agent-graph-bar [data-testid="mode-chat"]');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, "graph.png") });
    const measured = await page.evaluate(() => ({
      segments: [...document.querySelectorAll<HTMLElement>(".agent-graph-bar .mode-segment")].map((item) => {
        const box = item.getBoundingClientRect();
        return { name: item.getAttribute("data-testid") ?? "mode-segment", left: box.left, right: box.right, width: box.width, height: box.height };
      }),
      scrollWidth: document.documentElement.scrollWidth,
      window: window.innerWidth
    }));
    console.log("CHATBAR390 graph", JSON.stringify(measured));
    expect(measured.segments.length, "agent-graph-bar mode-segment count").toBe(2);
    for (const box of measured.segments) {
      expect(box.height, `graph: ${box.name} is at least 44 px tall`).toBeGreaterThanOrEqual(44);
      expect(box.width, `graph: ${box.name} is at least 44 px wide`).toBeGreaterThanOrEqual(44);
      expect(box.left, `graph: ${box.name} starts inside the window`).toBeGreaterThanOrEqual(-0.5);
      expect(box.right, `graph: ${box.name} ends inside the window`).toBeLessThanOrEqual(measured.window + 0.5);
    }
    expect(measured.scrollWidth, "graph: the page does not scroll sideways").toBeLessThanOrEqual(measured.window);
    expect(watched.errors).toEqual([]);
  }, 60_000);
});
