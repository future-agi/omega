// Step through in a browser, against the BUILT `omega dev` (scripted, deterministic): from Studio's landing screen,
// "Pause after every step" turns on the after-point of every step that can take one, and "Clear all pause points"
// turns every point off. No run is started; every non-loopback request, CSP violation and page error is recorded.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { openEntry, STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

describe.each(e2eEngines())("Step through pause points in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`step-through-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("from the landing screen, Pause after every step sets every step's after-point and Clear all pause points clears them", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await openEntry(page, "router");
    const offered = page.locator(`${S.breakpointDot}[data-side="after"]`);
    const afterOn = page.locator(`${S.breakpointDot}[data-side="after"][data-on="true"]`);
    const anyOn = page.locator(`${S.breakpointDot}[data-on="true"]`);
    await expect.poll(() => offered.count(), { timeout: 15_000 }).toBeGreaterThan(0);
    const steps = await offered.count();
    expect(await anyOn.count()).toBe(0);

    await page.getByTestId("pause-points").locator("summary").click();
    await page.getByRole("group", { name: "Stop at steps in the whole workflow" }).getByRole("button", { name: "Pause after every step" }).click();
    await expect.poll(() => afterOn.count(), { timeout: 15_000 }).toBe(steps);
    await expect.poll(() => page.getByRole("status").allTextContents()).toContain("Saved for next run");

    await page.getByRole("group", { name: "Stop at steps in the whole workflow" }).getByRole("button", { name: "Clear all pause points" }).click();
    await expect.poll(() => anyOn.count(), { timeout: 15_000 }).toBe(0);

    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 120_000);

  it("Space opens and closes Stop at a step, as Enter does, and a drag still moves the map", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await openEntry(page, "router");
    await page.locator('[data-testid="studio-node"]').first().waitFor();
    const open = () => page.getByTestId("pause-points").evaluate((details) => (details as HTMLDetailsElement).open);
    await page.getByTestId("pause-points").locator("summary").focus();
    for (const [key, then] of [["Space", true], ["Space", false], ["Enter", true], ["Space", false]] as const) {
      await page.keyboard.press(key);
      await expect.poll(open, { message: `${key} ${then ? "opens" : "closes"} it` }).toBe(then);
    }
    const view = () => page.locator(".react-flow__viewport").evaluate((element) => (element as HTMLElement).style.transform);
    const before = await view(), pane = (await page.locator(".react-flow__pane").boundingBox())!;
    await page.mouse.move(pane.x + 8, pane.y + pane.height - 8);
    await page.mouse.down();
    await page.mouse.move(pane.x + 68, pane.y + pane.height - 48, { steps: 5 });
    await page.mouse.up();
    await expect.poll(view).not.toBe(before);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 120_000);
});
