// The controls that start a run (Retry, Edit, Run again) on a phone (390 x 844), in Chromium against the BUILT `omega dev` on
// a copy of the Studio fixture project (support answers with a keyless function model, so the run is deterministic). A tap
// on a phone has no hover before it, so a control revealed on hover was a target while it could not be seen: one stray tap
// on an empty spot under a reply sent the reply again. Here every run starter drawn on the page is seen (opacity 1 up its
// ancestors, visibility visible), lies in the window once scrolled to, and is a 44 px target each way; and no element that
// cannot be seen (opacity 0 up its ancestors, or visibility hidden) is what a tap at its centre lands on. Chat after a reply,
// then the same conversation in Graph. Screenshots go to .omega/e2e/phone-run-controls (ignored).
//   pnpm --filter @omega/studio-ui exec vitest run --dir e2e e2e/phone-run-controls.spec.ts

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { REPO, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = path.join(REPO, ".omega", "e2e", "phone-run-controls");

/** The run starters: Chat's Retry and Edit, the failure card's Retry, and any button whose words start Retry, Edit or Run again. */
const STARTERS = '[data-testid="chat-retry"], [data-testid="chat-edit"], [data-testid="retry-step"], [data-testid="step-run-again"]';

interface Starter {
  readonly name: string; readonly opacity: number; readonly visibility: string; readonly drawn: boolean; readonly hit: boolean;
  readonly top: number; readonly bottom: number; readonly left: number; readonly right: number; readonly width: number; readonly height: number;
}

/** Each run starter in the page: its seen opacity (its own times its ancestors'), visibility, box, and whether a tap at its centre lands on it. */
const measure = (page: Page, selector: string) => page.evaluate((starters) => {
  const words = /^(Retry|Edit|Run again)\b/;
  const found = new Set<HTMLElement>([...document.querySelectorAll<HTMLElement>(starters)]);
  for (const button of document.querySelectorAll<HTMLElement>("button, [role=button], [role=menuitem]")) {
    if (words.test((button.textContent ?? "").trim())) found.add(button);
  }
  return [...found].map((item) => {
    let opacity = 1;
    for (let at: Element | null = item; at !== null; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
    const style = getComputedStyle(item);
    const box = item.getBoundingClientRect();
    const drawn = item.closest("[hidden]") === null && style.display !== "none" && box.width > 0 && box.height > 0;
    const under = drawn ? document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) : null;
    const hit = under !== null && (under === item || item.contains(under));
    return {
      // Named by test id, or tag and first class: the control's words stay out of failure output.
      name: item.getAttribute("data-testid") ?? `${item.tagName.toLowerCase()}.${item.className.toString().split(" ")[0] ?? ""}`,
      opacity, visibility: style.visibility, drawn, hit,
      top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height
    };
  });
}, selector);

/** Scroll each starter into view, then measure them: every one seen and a 44 px target, none hit while unseen. */
async function expectSeenStarters(page: Page, label: string, atLeast: readonly string[]): Promise<readonly Starter[]> {
  const count = await page.locator(STARTERS).count();
  for (let at = 0; at < count; at++) {
    const one = page.locator(STARTERS).nth(at);
    if (await one.isVisible()) await one.scrollIntoViewIfNeeded();
  }
  // A tap is not a hover: take the mouse off every control before measuring.
  await page.mouse.move(1, 843);
  await page.waitForTimeout(250);
  const starters = await measure(page, STARTERS);
  console.log("RUNCONTROLS390", label, JSON.stringify(starters));
  for (const name of atLeast) expect(starters.some((item) => item.drawn && item.name.startsWith(name)), `${label}: ${name} is drawn: ${JSON.stringify(starters.map((item) => item.name))}`).toBe(true);
  const window = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  for (const item of starters) {
    const unseen = item.opacity < 0.999 || item.visibility !== "visible";
    if (unseen) expect(item.hit, `${label}: ${item.name} cannot be seen (opacity ${item.opacity}, ${item.visibility}) yet a tap at its centre starts it`).toBe(false);
    if (!item.drawn && !item.hit) continue;
    expect(item.opacity, `${label}: ${item.name} is seen without a hover`).toBe(1);
    expect(item.visibility, `${label}: ${item.name} is visible`).toBe("visible");
    expect(item.height, `${label}: ${item.name} is at least 44 px tall`).toBeGreaterThanOrEqual(44);
    expect(item.width, `${label}: ${item.name} is at least 44 px wide`).toBeGreaterThanOrEqual(44);
    expect(item.left, `${label}: ${item.name} starts inside the window`).toBeGreaterThanOrEqual(-0.5);
    expect(item.right, `${label}: ${item.name} ends inside the window`).toBeLessThanOrEqual(window.width + 0.5);
  }
  return starters;
}

describe("run starters at 390 px", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;

  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    ws = await workspace("phone-run-controls");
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

  it("Chat after a reply: Edit and Retry are seen, in the window and 44 px targets; nothing unseen takes a tap", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await page.locator('[data-testid="chat-input"]').fill("Where is my refund?");
    await page.locator('[data-testid="chat-input"]').press("Enter");
    await page.waitForFunction(() => {
      const replies = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
      return replies.length === 1 && replies[0]?.getAttribute("data-status") === "succeeded";
    }, undefined, { timeout: 30_000 });
    await page.locator('[data-testid="chat-retry"]').waitFor({ state: "attached" });
    const starters = await expectSeenStarters(page, "chat", ["chat-edit", "chat-retry"]);
    await page.screenshot({ path: path.join(SHOTS, "chat.png") });
    // The reply's Retry sits on the reply's own tools row, under its words.
    const retry = starters.find((item) => item.name.startsWith("chat-retry"))!;
    expect(retry.bottom, "chat: Retry lies inside the window once scrolled to").toBeLessThanOrEqual(844 + 0.5);
    // A second reply, so Graph holds a turn that is not the one at rest (its hover row is the one a hover reveals).
    await page.locator('[data-testid="chat-input"]').fill("And my order?");
    await page.locator('[data-testid="chat-input"]').press("Enter");
    await page.waitForFunction(() => {
      const replies = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
      return replies.length === 2 && [...replies].every((reply) => reply.getAttribute("data-status") === "succeeded");
    }, undefined, { timeout: 30_000 });
    await expectSeenStarters(page, "chat after two replies", ["chat-edit", "chat-retry"]);
    expect(watched.errors).toEqual([]);
  }, 90_000);

  it("Graph of the same conversation: every run starter drawn is seen and a 44 px target; nothing unseen takes a tap", async () => {
    await page.locator('[data-testid="chat-bar"] [data-testid="mode-graph"]').click();
    await page.waitForSelector('.agent-graph-bar [data-testid="mode-chat"]');
    await page.waitForSelector('[data-testid="turn-actions"]', { state: "attached" });
    await expectSeenStarters(page, "graph", []);
    const earlier = page.locator('.turn[data-at-rest="false"] [data-testid="turn-actions"]').first();
    await earlier.waitFor({ state: "attached" });
    await earlier.scrollIntoViewIfNeeded();
    await page.mouse.move(1, 843);
    await page.waitForTimeout(250);
    // The turn's hover row (Why?, ⋯) is seen without a hover on a phone, or takes no tap while it is not.
    const actions = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="turn-actions"] button')].map((item) => {
      let opacity = 1;
      for (let at: Element | null = item; at !== null; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
      const box = item.getBoundingClientRect();
      const under = box.width > 0 ? document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) : null;
      return { name: item.getAttribute("data-testid") ?? item.className, opacity, hit: under !== null && (under === item || item.contains(under)), inView: box.top >= 0 && box.bottom <= innerHeight };
    }));
    console.log("RUNCONTROLS390 turn-actions", JSON.stringify(actions));
    expect(actions.length, "graph: the turns' rows of actions are drawn").toBeGreaterThanOrEqual(2);
    for (const item of actions) if (item.inView) {
      expect(item.opacity === 1 || !item.hit, `graph: ${item.name} cannot be seen (opacity ${item.opacity}) yet takes a tap`).toBe(true);
      expect(item.opacity, `graph: ${item.name} is seen without a hover on a phone`).toBe(1);
    }
    await page.screenshot({ path: path.join(SHOTS, "graph.png") });
    expect(watched.errors).toEqual([]);
  }, 60_000);
});
