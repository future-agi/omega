// Phone fixes end to end against the BUILT `omega dev` (scripted, keyless, loopback only): Fit shows every step at 390 px,
// the map's keys work after a click on the map, and a question typed on Home's card goes with Open into the conversation.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

const PHONE = { width: 390, height: 844 };
const WIDE = { width: 1440, height: 900 };
const QUESTIONS = ["Where is my order A-1001?", "Where is my order A-1042?"];

describe.each(e2eEngines())("Studio phone fixes in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`fix-phone-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function open(size: { width: number; height: number }, hash: string) {
    const watched = await watchedContext(browser, { viewport: { ...size } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    return { watched, page };
  }
  const zoom = (page: Page) => page.evaluate(() => {
    const match = /scale\(([\d.]+)\)/.exec(document.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform);
    return match === null ? NaN : Number(match[1]);
  });

  it("at 390 Fit shows every step of the map inside the pane", async () => {
    const { watched, page } = await open({ width: 390, height: 844 }, "#/e/router");
    // On a phone the map is behind the Now at strip once a question was asked.
    await page.locator('[data-testid="composer-message"]').fill("Where is my order A-1001?");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), { timeout: 30_000 }).toBe(1);
    await page.locator('[data-testid="now-at-strip"]').click();
    await page.waitForSelector('[data-testid="map-fit"]');
    await page.waitForSelector(".react-flow__node");
    await page.locator('[data-testid="map-fit"]').click();
    await page.waitForTimeout(500);
    const pane = (await page.locator('[data-testid="canvas"]').boundingBox())!;
    const outside = await page.evaluate(({ left, top, right, bottom }) => [...document.querySelectorAll<HTMLElement>(".react-flow__node")].flatMap((node) => {
      const box = node.getBoundingClientRect();
      return box.left < left || box.top < top || box.right > right || box.bottom > bottom ? [node.getAttribute("data-id") ?? "node"] : [];
    }), { left: pane.x, top: pane.y, right: pane.x + pane.width, bottom: pane.y + pane.height });
    expect(outside, "steps outside the pane after Fit").toEqual([]);
    await watched.context.close();
  }, 60_000);

  it("the map's keys work after a click on the map, not only on a focused button", async () => {
    const { watched, page } = await open({ width: 1440, height: 900 }, "#/e/router");
    await page.waitForSelector('[data-testid="canvas"]');
    await page.waitForTimeout(500);
    const first = await zoom(page);
    const pane = (await page.locator('[data-testid="canvas"]').boundingBox())!;
    await page.mouse.click(pane.x + 8, pane.y + pane.height - 8);
    await page.keyboard.press("+");
    await page.waitForTimeout(400);
    expect(await zoom(page)).toBeGreaterThan(first * 1.05);
    await watched.context.close();
  }, 60_000);

  it("a question typed on Home's card goes into the conversation when Open is pressed", async () => {
    const { watched, page } = await open({ width: 390, height: 844 }, "#/");
    const card = page.locator('[data-testid="agent-card"][data-entry-id="router"]');
    await card.locator('[data-testid="ask-box"]').fill("Where is my order A-1042?");
    await card.locator('[data-testid="card-open"]').click();
    await page.waitForSelector('[data-testid="composer-message"]');
    expect(await page.locator('[data-testid="composer-message"]').inputValue()).toBe("Where is my order A-1042?");
    await watched.context.close();
  }, 60_000);
});
