// The Chat | Graph switch, at 1440 and 390 px on the built `omega dev` and its real worker (the Studio fixture's scripted
// `support` agent): one fixed place on screen in both views (switching Chat -> Graph -> Chat never moves it), and each of
// its two choices a target at least 44 by 44 px.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env.STUDIO_E2E_SHOTS;

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

describe.each([[1440, 900], [390, 844]] as const)("the Chat | Graph switch at %i px", (width, height) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const phone = width < 600;
  const shot = async (name: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/r6-${name}-${String(width)}.png` }); };

  beforeAll(async () => {
    ws = await workspace(`chat-graph-r6-switch-${width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, hasTouch: phone });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => { await browser?.close(); killAllDevServers(); });

  // Both choices' boxes, read once the layout has settled (two frames with the same boxes).
  const boxes = async (): Promise<{ chat: Box; graph: Box }> => {
    const read = () => page.evaluate(() => {
      const box = (id: string) => {
        const r = document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      return { chat: box("mode-chat"), graph: box("mode-graph") };
    });
    let last = await read();
    for (let tries = 0; tries < 20; tries += 1) {
      await page.waitForTimeout(150);
      const next = await read();
      if (JSON.stringify(next) === JSON.stringify(last)) return next;
      last = next;
    }
    return last;
  };
  const same = (a: Box, b: Box) => Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2;
  const big = (box: Box) => box.width >= 44 && box.height >= 44;

  it("keeps the switch in one place in Chat and in Graph, each choice at least 44 by 44 px", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await page.locator('[data-testid="chat-input"]').fill("Hello");
    await page.locator('[data-testid="chat-send"]').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]').length >= 1, undefined, { timeout: 30_000 });
    const inChat = await boxes();
    await shot("chat");
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    const inGraph = await boxes();
    await shot("graph");
    await page.locator('[data-testid="mode-chat"]').click();
    await page.waitForSelector('[data-testid="chat-view"]');
    const back = await boxes();

    expect(big(inChat.chat), "Chat choice is 44 px or more each way in Chat").toBe(true);
    expect(big(inChat.graph), "Graph choice is 44 px or more each way in Chat").toBe(true);
    expect(big(inGraph.chat), "Chat choice is 44 px or more each way in Graph").toBe(true);
    expect(big(inGraph.graph), "Graph choice is 44 px or more each way in Graph").toBe(true);
    expect(same(inChat.chat, inGraph.chat), "Chat choice in the same place in both views").toBe(true);
    expect(same(inChat.graph, inGraph.graph), "Graph choice in the same place in both views").toBe(true);
    expect(same(inChat.chat, back.chat), "Chat choice back in its place in Chat").toBe(true);
    expect(same(inChat.graph, back.graph), "Graph choice back in its place in Chat").toBe(true);
    expect(watched.violations).toEqual([]);
  }, 150_000);
});
