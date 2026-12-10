// A pick in the conversations list keeps the view it was made in, at 1440 and 390 px on the built `omega dev` and its
// real worker (the Studio fixture's scripted `support` agent): with two turns shown in Graph, picking Turn 1 in the list
// (on a phone through Show conversations) stays in Graph with Turn 1 selected. On a phone Graph also comes back on Map
// after Map -> Chat -> Graph (at 1440 the story and the map show side by side, with no Story / Map choice).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env.STUDIO_E2E_SHOTS;

describe.each([[1440, 900], [390, 844]] as const)("a list pick in Graph at %i px", (width, height) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const phone = width < 600;
  const shot = async (name: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/r8-${name}-${String(width)}.png` }); };

  beforeAll(async () => {
    ws = await workspace(`chat-graph-r8-list-pick-${width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, hasTouch: phone });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => { await browser?.close(); killAllDevServers(); });

  const send = async (text: string, replies: number) => {
    await page.locator('[data-testid="chat-input"]').fill(text);
    await page.locator('[data-testid="chat-send"]').click();
    await page.waitForFunction((count) => document.querySelectorAll('[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]').length >= count,
      replies, { timeout: 30_000 });
  };
  const label = () => page.locator('[data-testid="graph-run-label"]').innerText();

  it("stays in Graph with Turn 1 selected when Turn 1 is picked in the list", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await send("Where is my order 1042?", 1);
    await send("And order 7?", 2);
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="graph-run-label"]')?.textContent?.includes("Turn 2 of 2") === true, undefined, { timeout: 15_000 });
    if (phone) await page.locator('[data-testid="header-conversations"]').click();
    const turn1 = page.locator('[data-testid="thread-run"]', { hasText: "Turn 1" }).first();
    await turn1.waitFor({ state: "visible", timeout: 15_000 });
    const turn1Run = await turn1.getAttribute("data-run-id");
    await turn1.click();
    await page.waitForFunction((run) => window.location.hash.includes(`run=${run}`), turn1Run, { timeout: 15_000 });
    await page.waitForTimeout(300);
    await shot("picked-turn1");
    expect(window_hash_view(await page.evaluate(() => window.location.hash)), "view=graph stays in the URL").toBe("graph");
    expect(await page.locator('[data-testid="agent-graph"]').count(), "the Graph is still shown").toBe(1);
    expect(await page.locator('[data-testid="chat-view"]').count(), "Chat is not shown").toBe(0);
    await page.waitForFunction(() => document.querySelector('[data-testid="graph-run-label"]')?.textContent?.includes("Turn 1 of 2") === true, undefined, { timeout: 15_000 });
    expect(await label()).toContain("Turn 1 of 2");
    expect(watched.violations).toEqual([]);
  }, 150_000);

  it.runIf(phone)("comes back on Map after Map -> Chat -> Graph", async () => {
    if (await page.locator('[data-testid="agent-graph"]').count() === 0) {
      await page.locator('[data-testid="mode-graph"]').click();
      await page.waitForSelector('[data-testid="agent-graph"]');
    }
    await page.locator('[data-testid="map-open"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="map-open"]')?.getAttribute("aria-checked") === "true", undefined, { timeout: 10_000 });
    await page.locator('[data-testid="mode-chat"]').click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    await page.waitForSelector('[data-testid="map-open"]');
    await page.waitForTimeout(300);
    await shot("map-back");
    expect(await page.locator('[data-testid="map-open"]').getAttribute("aria-checked"), "Map is still the checked choice").toBe("true");
    // A list pick on Map keeps Map too.
    await page.locator('[data-testid="header-conversations"]').click();
    const turn2 = page.locator('[data-testid="thread-run"]', { hasText: "Turn 2" }).first();
    await turn2.waitFor({ state: "visible", timeout: 15_000 });
    await turn2.click();
    await page.waitForFunction(() => document.querySelector('[data-testid="graph-run-label"]')?.textContent?.includes("Turn 2 of 2") === true, undefined, { timeout: 15_000 });
    await page.waitForTimeout(300);
    await shot("map-picked-turn2");
    expect(await page.locator('[data-testid="agent-graph"]').count(), "the Graph is still shown").toBe(1);
    expect(await page.locator('[data-testid="map-open"]').getAttribute("aria-checked"), "Map stays checked after the pick").toBe("true");
    expect(watched.violations).toEqual([]);
  }, 150_000);
});

function window_hash_view(hash: string): string | null {
  return new URLSearchParams(hash.split("?")[1] ?? "").get("view");
}
