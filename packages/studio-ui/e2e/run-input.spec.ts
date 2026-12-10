// The run input of an agent with no input schema, end to end in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one
// per run) against the BUILT `omega dev` with a temp HOME/XDG (harness.ts). Scripted: the fixture's keyless function models.
//
//   steady   typing in the JSON box moves nothing: the box and Run keep their bounding boxes at 390 while a mistake is
//            named under the box, while unfinished JSON is named after a pause, and once the JSON is whole again
//   folded   a form folded after its turn draws no empty line under it: the folded composer is its one line and Run

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";

interface Box { readonly top: number; readonly left: number; readonly width: number; readonly height: number }

describe.each(e2eEngines())("run input in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`run-input-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hash: string, viewport: { width: number; height: number }): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  const boxOf = (page: Page, selector: string): Promise<Box> => page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { top: Math.round(rect.top), left: Math.round(rect.left), width: Math.round(rect.width), height: Math.round(rect.height) };
  });

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  it("bounding boxes of the box and Run equal before and after typing at 390", async () => {
    const { watched, page } = await openPage("#/e/slow-steps", { width: 390, height: 844 });
    await page.waitForSelector(S.runInput);
    expect(await page.locator(S.inputEditor).getAttribute("data-mode")).toBe("raw");
    const area = page.locator(S.runInput);
    // The first-use box: nothing typed yet, nothing said under it.
    await page.waitForTimeout(800);
    expect(await page.locator('[data-testid="input-status"]').innerText()).toBe("");
    const before = { box: await boxOf(page, S.runInput), run: await boxOf(page, S.runSubmit) };
    const now = async () => ({ box: await boxOf(page, S.runInput), run: await boxOf(page, S.runSubmit) });
    // A mistake, typed key by key, is named at once under the box.
    await area.focus();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type('{"a": 1,}');
    await page.waitForSelector('[data-testid="input-json-live"]');
    expect(await now(), "a mistake named").toEqual(before);
    // Unfinished JSON is named after a pause.
    await area.fill('{"a": ');
    await page.waitForSelector('[data-testid="input-json-unfinished"]', { timeout: 5_000 });
    expect(await now(), "unfinished JSON named").toEqual(before);
    // Whole again (laid out as Format would): nothing is said, and nothing moves back.
    await area.fill('{\n  "a": 2\n}');
    await page.waitForTimeout(800);
    expect(await page.locator('[data-testid="input-status"]').innerText()).toBe("");
    expect(await now(), "whole again").toEqual(before);
    await finish(watched);
  }, 90_000);

  it("a form folded after its turn draws no empty status line", async () => {
    const { watched, page } = await openPage("#/e/support-tools", { width: 1440, height: 900 });
    expect(await page.locator(S.inputEditor).getAttribute("data-mode")).toBe("form");
    expect(await page.locator('[data-testid="input-status"]').count(), "an untouched form").toBe(0);
    await page.locator(S.field("/note")).fill("A short note.");
    await page.locator(S.field("/file")).fill("note.txt");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    await page.locator('[data-testid="decision"] [data-testid="decision-approve"]').click();
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await page.waitForSelector('[data-testid="composer-summary"]');
    expect(await page.locator('[data-testid="input-status"]').count(), "the folded form").toBe(0);
    await finish(watched);
  }, 90_000);
});
