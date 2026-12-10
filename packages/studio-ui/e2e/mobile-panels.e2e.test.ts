// Real built Studio, deterministic fixture model, and loopback-only browser requests.
// The story/composer replaced the input panel (0d44e14765), step dots were removed (b8218b576d), and
// nodes moved to the left-column step view (4706c8d585). Checkpoint state still uses PanelFrame.
// Record the step-view desktop baseline with STUDIO_DESKTOP_BASELINE_MODE=record; never reuse the retired B2 layout.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { openEntry, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const SIZES = [{ width: 390, height: 844 }, { width: 768, height: 1024 }];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Wait for two identical painted frames, without tolerances, masks or choosing a frame by its baseline. */
async function stableScreenshot(page: Page, file: string): Promise<Buffer> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  let previous = await page.screenshot({ animations: "disabled" });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const image = await page.screenshot({ animations: "disabled" });
    if (image.equals(previous)) { writeFileSync(file, image); return image; }
    previous = image;
  }
  throw new Error("Desktop screenshot did not reach two byte-identical painted frames");
}

describe.each(e2eEngines())("responsive inspection panels in %s", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let runId: string;
  beforeAll(async () => {
    ws = await workspace(`mobile-panels-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    const run = await dev.api("/studio/v1/runs", { entry: "router", input: { question: "Mobile inspection fixture" } });
    runId = run.id;
    expect(run.status).toBe("succeeded");
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function geometry(page: Page, panel: Locator, label: string): Promise<void> {
    const width = page.viewportSize()!.width;
    // A node is a reading page in the full-width story column, with its composer still below it, not a modal.
    const frame = label === "node" ? page.locator(".story-pane") : panel;
    const box = await frame.boundingBox();
    await page.screenshot({ path: path.join(artifactsDir(), `${engine}-${width}-${label}.png`), fullPage: true });
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    writeFileSync(path.join(artifactsDir(), `${engine}-${width}-${label}.json`), JSON.stringify({ box, width, scrollWidth }));
    expect(box, "panel exists").not.toBeNull();
    expect(box!.width, "panel spans at least 90% of viewport").toBeGreaterThanOrEqual(width * 0.9);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(box!.height).toBeGreaterThan(300);
    expect(scrollWidth, "document has no horizontal overflow").toBeLessThanOrEqual(width);
    const close = await panel.locator(label === "node" ? S.stepViewBack : '[data-testid="panel-close"]').boundingBox();
    expect(close).not.toBeNull();
    expect(close!.x).toBeGreaterThanOrEqual(0);
    expect(close!.x + close!.width).toBeLessThanOrEqual(width);
    expect(close!.y).toBeGreaterThanOrEqual(0);
    expect(close!.y + close!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    if (label === "node") {
      const content = await panel.boundingBox();
      expect(content).not.toBeNull();
      const readingWidth = await page.locator('[data-testid="story-replaced"]').evaluate((el) => el.clientWidth);
      expect(content!.width).toBeGreaterThanOrEqual(readingWidth - 80); // At most 40 px gutters per side, excluding the scrollbar.
      expect(content!.x).toBeGreaterThanOrEqual(0);
      expect(content!.x + content!.width).toBeLessThanOrEqual(width);
      expect(await panel.getAttribute("aria-modal")).not.toBe("true");
      expect(await page.locator(S.runSubmit).isVisible(), "the composer remains available below the step").toBe(true);
    }
  }

  async function visibleContent(page: Page, selector: string, text: string): Promise<void> {
    const content = page.locator(selector);
    await content.waitFor();
    await content.scrollIntoViewIfNeeded();
    expect(await content.textContent()).toContain(text);
    const box = await content.boundingBox();
    expect(box!.width).toBeGreaterThan(100);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeLessThan(page.viewportSize()!.height);
  }

  for (const viewport of SIZES) for (const kind of ["node", "checkpoint"] as const) {
    it(`${viewport.width}x${viewport.height}: ${kind} content, close, Escape and focus restoration`, async () => {
      const watched = await watchedContext(browser, { viewport, reducedMotion: "reduce" });
      const page = await watched.context.newPage();
      try {
        await page.goto(`${dev.url}/#/e/router?run=${runId}&t=${dev.token}`);
        await waitForRunStatus(page, "succeeded");
        const mapButton = page.locator('[data-testid="map-open"]');
        await mapButton.click();
        const trigger = kind === "node" ? page.locator(S.canvas).locator(S.node("route")).locator("..") : mapButton;
        const open = async () => {
          await trigger.focus();
          if (kind === "node") await trigger.click();
          // Checkpoints are opened by their retained deep link, as inspect.spec.ts does; there is no step-dot control.
          // A same-document navigation preserves the focused map control for PanelFrame to restore on dismissal.
          else await page.evaluate((hash) => { window.location.hash = hash; }, `#/e/router?run=${encodeURIComponent(runId)}&step=2&tab=state`);
        };
        await open();
        const panel = page.locator(kind === "node" ? S.stepView : S.stepPanel);
        const close = panel.locator(kind === "node" ? S.stepViewBack : '[data-testid="panel-close"]');
        // The narrow map is hidden when a node opens: returning to the conversation must restore its visible Map control,
        // not attempt to focus the now-hidden node. Checkpoint overlays return to the map control they covered.
        const returnFocus = kind === "node" ? mapButton : trigger;
        await panel.waitFor();
        await geometry(page, panel, kind);
        expect(await panel.evaluate((el) => el.contains(document.activeElement)), "focus moved into inspection").toBe(true);
        if (kind === "node") {
          await visibleContent(page, '[data-testid="step-did"]', "fast");
          await visibleContent(page, '[data-testid="step-given"]', "Mobile inspection fixture");
        } else {
          await visibleContent(page, '[data-testid="state-value"]', "Mobile inspection fixture");
        }
        const motion = await panel.evaluate((el) => ({ animation: getComputedStyle(el).animationName, transition: getComputedStyle(el).transitionDuration }));
        expect(motion).toEqual({ animation: "none", transition: "0s" });
        await close.focus();
        // Checkpoint overlays still trap Tab. The non-modal step page instead follows document order: Back, then its menu.
        await page.keyboard.press(kind === "node" ? "Tab" : "Shift+Tab");
        expect(await panel.evaluate((el) => el.contains(document.activeElement))).toBe(true);
        await page.keyboard.press(kind === "node" ? "Shift+Tab" : "Tab");
        expect(await close.evaluate((el) => el === document.activeElement)).toBe(true);
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
        expect(await returnFocus.evaluate((el) => el === document.activeElement), "focus restored after Escape").toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
        if (kind === "node") await mapButton.click();
        await open();
        await close.click();
        await panel.waitFor({ state: "detached" });
        expect(await returnFocus.evaluate((el) => el === document.activeElement), "focus restored after close").toBe(true);
      } finally {
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
        await watched.context.close();
      }
    }, 60_000);
  }

  it("1440 desktop step view: layout, close, Escape and focus restoration", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", colorScheme: "light" });
    const page = await watched.context.newPage();
    try {
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "checkout");
      expect(await page.locator('[data-testid="input-panel"]').count(), "the input is the composer, not an automatically opened panel").toBe(0);
      const trigger = page.locator(S.canvas).locator(S.node("charge")).locator("..");
      await trigger.focus();
      await trigger.click();
      const panel = page.locator(S.stepView);
      await panel.locator('[data-testid="about-retries"]').waitFor();
      expect(await panel.evaluate((el) => el.contains(document.activeElement)), "focus moved into inspection").toBe(true);
      // Wait until React Flow has fitted the graph (the transform stops changing).
      let previous = "";
      await expect.poll(async () => {
        const current = await page.locator(".react-flow__viewport").getAttribute("style") ?? "";
        const stable = current === previous; previous = current; return stable;
      }, { interval: 300 }).toBe(true);
      await page.mouse.move(0, 0);
      const box = await panel.boundingBox();
      const story = await page.locator(".story-pane").boundingBox();
      const map = await page.locator('[data-testid="map-pane"]').boundingBox();
      expect(box).not.toBeNull();
      expect(story).not.toBeNull();
      expect(map).not.toBeNull();
      expect(story!.x).toBe(0);
      expect(story!.width).toBeGreaterThan(1440 * 0.5);
      expect(story!.width).toBeLessThan(1440 * 0.6);
      expect(box!.x).toBeGreaterThanOrEqual(story!.x);
      expect(box!.x + box!.width).toBeLessThanOrEqual(story!.x + story!.width);
      expect(map!.x).toBe(story!.x + story!.width);
      expect(map!.x + map!.width).toBe(1440);
      expect(await page.locator(S.runSubmit).isVisible()).toBe(true);
      expect(await page.locator(S.nodePanel).count(), "a node no longer shrinks the map with a right-hand panel").toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
      const image = await stableScreenshot(page, path.join(artifactsDir(), `${engine}-1440-step-view.png`));
      const baselineDir = process.env.STUDIO_DESKTOP_BASELINE;
      if (baselineDir !== undefined) {
        mkdirSync(baselineDir, { recursive: true });
        const baseline = path.join(baselineDir, `${engine}-1440-step-view.png`);
        if (process.env.STUDIO_DESKTOP_BASELINE_MODE === "record") writeFileSync(baseline, image);
        else expect(hash(image), "desktop screenshot must be byte-identical to the step-view baseline").toBe(hash(readFileSync(baseline)));
      }
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "detached" });
      expect(await trigger.evaluate((el) => el === document.activeElement), "focus restored after Escape").toBe(true);
      await trigger.click();
      await panel.locator(S.stepViewBack).click();
      await panel.waitFor({ state: "detached" });
      expect(await trigger.evaluate((el) => el === document.activeElement), "focus restored after close").toBe(true);
    } finally {
      expect(watched.elsewhere).toEqual([]);
      expect(watched.violations).toEqual([]);
      expect(watched.errors).toEqual([]);
      await watched.context.close();
    }
  }, 60_000);
});
