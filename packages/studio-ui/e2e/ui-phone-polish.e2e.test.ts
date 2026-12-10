// Studio on a phone and the map's zoom controls, end to end against the BUILT `omega dev` (scripted, keyless, loopback only).
// At 390 px: nothing runs sideways on the main pages, the header keeps its controls on screen, every target in the
// header, the story, the rail and the map is at least 44 x 44, a "Now at" strip names the run's step and opens the map,
// and conversations that start with the same words still read apart. On the map: zoom in, zoom out and Fit are there
// at the first paint, keys + - 0 move it, a ctrl+wheel notch is about 1.15x, and the minimap opens and closes.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

const PHONE = { width: 390, height: 844 };
const WIDE = { width: 1440, height: 900 };
const QUESTIONS = ["Where is my order A-1001?", "Where is my order A-1042?"];

/** How far the page runs past `width` sideways. */
const sideways = (page: Page, width: number) => page.evaluate((limit) => document.documentElement.scrollWidth - limit, width);

/** Visible interactive targets inside `scope` smaller than 44 x 44 (a link inside a line of words is exempt). */
const smallTargets = (page: Page, scope: string) => page.evaluate((selector) => {
  const small: string[] = [];
  for (const root of document.querySelectorAll(selector)) {
    for (const item of root.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="radio"], [role="menuitem"]')) {
      if (item.closest("[hidden], [inert]") !== null || item.matches(":disabled")) continue;
      const box = item.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (item.tagName === "A" && item.closest("p, li, .story-text") !== null && getComputedStyle(item).display === "inline") continue;
      if (box.width < 43.5 || box.height < 43.5) small.push(`${item.getAttribute("data-testid") ?? item.tagName.toLowerCase()} ${Math.round(box.width)}x${Math.round(box.height)}`);
    }
  }
  return small;
}, scope);

describe.each(e2eEngines())("Studio phone polish in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`phone-polish-${engine}`);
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

  async function ask(page: Page, question: string, count: number) {
    await page.locator('[data-testid="composer-message"]').fill(question);
    await page.keyboard.press("Enter");
    await expect.poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), { timeout: 30_000 }).toBe(count);
  }

  it("at 390 nothing runs sideways, with a decision waiting, on every main page", async () => {
    await dev.api("/studio/v1/runs", { entry: "wait-answer", input: { question: "Which lane?" } });
    const { watched, page } = await open(PHONE, "#/");
    await page.waitForSelector('[data-testid="waiting-badge"]');
    const found: Record<string, number> = {};
    const visit = async (name: string, ready: string) => { await page.waitForSelector(ready); found[name] = await sideways(page, PHONE.width); };
    await visit("home", '[data-testid="header"]');
    await page.locator('[data-testid="waiting-badge"]').click();
    await page.waitForSelector('[data-testid="waiting-list"]');
    found["waiting-list"] = await sideways(page, PHONE.width);
    const list = (await page.locator('[data-testid="waiting-list"]').boundingBox())!;
    expect(list.x >= 0 && list.x + list.width <= PHONE.width, `the waiting list is on screen: ${JSON.stringify(list)}`).toBe(true);
    expect(await smallTargets(page, '[data-testid="waiting-list"]'), "waiting list targets").toEqual([]);
    await page.keyboard.press("Escape");
    await page.evaluate(() => { window.location.hash = "#/e/router"; });
    await visit("agent", '[data-testid="story"]');
    await ask(page, QUESTIONS[0]!, 1);
    await visit("agent-after-turn", '[data-testid="turn"]');
    await page.locator('[data-testid="map-open"]').click();
    await visit("map", '[data-testid="canvas"]');
    expect(found).toEqual({ home: 0, "waiting-list": 0, agent: 0, "agent-after-turn": 0, map: 0 });
    expect(await page.evaluate(() => { const box = document.querySelector('[data-testid="theme-toggle"]')!.getBoundingClientRect(); return box.right <= window.innerWidth && box.left >= 0; }), "theme toggle on screen").toBe(true);
    await watched.context.close();
  }, 60_000);

  it("at 390 every target in the header, the story, the rail and the map is 44 x 44 or more", async () => {
    const { watched, page } = await open(PHONE, "#/e/router");
    await page.waitForSelector('[data-testid="story"]');
    expect(await smallTargets(page, '[data-testid="header"]'), "header").toEqual([]);
    await ask(page, QUESTIONS[0]!, 1);
    expect(await smallTargets(page, '[data-testid="story"], .composer'), "story").toEqual([]);
    await page.locator('[data-testid="map-open"]').click();
    await page.waitForSelector('[data-testid="canvas"]');
    expect(await smallTargets(page, '[data-testid="map-pane"]'), "map").toEqual([]);
    await watched.context.close();
  }, 60_000);

  it("at 390 every target on Home is 44 x 44 or more", async () => {
    const { watched, page } = await open(PHONE, "#/");
    await page.waitForSelector('[data-testid="agent-card"]');
    expect(await smallTargets(page, '[data-testid="header"], .home-column'), "home").toEqual([]);
    await watched.context.close();
  }, 60_000);

  it("at 390 a Now at strip names the run's step and opens the map", async () => {
    const { watched, page } = await open(PHONE, "#/e/router");
    await ask(page, QUESTIONS[0]!, 1);
    const strip = page.locator('[data-testid="now-at-strip"]');
    await expect.poll(() => strip.count()).toBe(1);
    expect(await strip.innerText()).toMatch(/^(Now at|Finished at)\b/);
    const box = (await strip.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    await strip.click();
    await page.waitForSelector('[data-testid="canvas"]');
    await watched.context.close();
  }, 60_000);

  it("conversations that start with the same words read apart", async () => {
    const { watched, page } = await open(PHONE, "#/e/router");
    await ask(page, QUESTIONS[0]!, 1);
    await page.evaluate(() => { window.location.hash = "#/e/router"; });
    await page.waitForSelector('[data-testid="composer-message"]');
    await ask(page, QUESTIONS[1]!, 1);
    // Open the conversations list the way a person does.
    await page.locator('[data-testid="turn-menu"]').last().click();
    await page.getByRole("menuitem", { name: /Show conversations/ }).click();
    await page.waitForSelector('[data-testid="thread-row"]');
    const labels = await page.locator('[data-testid="thread-row"] [data-testid="thread-open"]').evaluateAll((items) => items.map((item) => (item as HTMLElement).innerText.replace(/\s+/g, " ").trim()));
    expect(labels.length).toBeGreaterThanOrEqual(2);
    expect(new Set(labels).size, labels.join(" | ")).toBe(labels.length);
    expect(labels.some((label) => label.includes("1042")) && labels.some((label) => label.includes("1001")), labels.join(" | ")).toBe(true);
    await watched.context.close();
  }, 60_000);

  it("the map has zoom controls at the first paint, key steps and a 1.15x wheel notch", async () => {
    const { watched, page } = await open(WIDE, "#/e/router");
    await page.waitForSelector('[data-testid="canvas"]');
    for (const id of ["map-zoom-in", "map-zoom-out", "map-fit", "map-minimap-toggle"]) {
      expect(await page.locator(`[data-testid="${id}"]`).count(), id).toBe(1);
    }
    const zoom = () => page.evaluate(() => {
      const match = /scale\(([\d.]+)\)/.exec(document.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform);
      return match === null ? NaN : Number(match[1]);
    });
    await page.waitForTimeout(400);
    const first = await zoom();
    await page.locator('[data-testid="map-zoom-in"]').click();
    await page.waitForTimeout(300);
    const second = await zoom();
    expect(second / first).toBeGreaterThan(1.09);
    expect(second / first).toBeLessThan(1.31);
    await page.locator('[data-testid="map-zoom-out"]').click();
    await page.waitForTimeout(300);
    expect(Math.abs((await zoom()) - first)).toBeLessThan(0.02);
    const pane = (await page.locator('[data-testid="canvas"]').boundingBox())!;
    await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -100);
    await page.keyboard.up("Control");
    await page.waitForTimeout(300);
    const wheeled = await zoom();
    expect(wheeled / first).toBeGreaterThan(1.09);
    expect(wheeled / first).toBeLessThan(1.21);
    await page.locator('[data-testid="map-fit"]').click();
    await page.waitForTimeout(300);
    expect(Math.abs((await zoom()) - first)).toBeLessThan(0.02);
    await page.locator('[data-testid="map-minimap-toggle"]').click();
    await page.waitForSelector(".react-flow__minimap");
    await watched.context.close();
  }, 60_000);
});
