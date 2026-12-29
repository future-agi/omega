// Lane STUDIO-R12 (the round-12 integrator): the states that exist only on the merged build, where S2-GRAPH's loops
// (Aggregated | Expanded), S2-TRACE's Timing ([Map | Timing], the step view's calls) and S2-EDIT's editors (the gear's
// settings, the step view's ⋯) meet. Chromium, Firefox and WebKit against the BUILT `omega dev` on a copy of the samples
// project whose house model is scripted (deterministic, keyless; s2-graph.ts), so Draft and review runs its real loop.
// Proved here, after a run approved at pass 2:
//   1. the map head carries [Map | Timing] and Aggregated | Expanded, and the workspace is within 14 controls at rest;
//   2. Timing in the map's place: Aggregated | Expanded, which changes only the map, is not offered there; the map and
//      the toggle come back with [Map | Timing]; within 14;
//   3. a step of the loop open (the step view with its calls and its ⋯), with the map, then with Timing: within 14;
//   4. the gear's settings for a step of the loop, with both toggles in the head: within 14;
//   5. at 390: the story, the map with both toggles, Timing (no Aggregated | Expanded) and a step of the loop open, each
//      within 14 and with nothing scrolling sideways (P10). A narrow window shows one column: each state is read only
//      once the workspace has laid out for the new width (`data-wide`), and only after the column it names is the one
//      on screen (a resize that has not landed yet must fail the test, never measure the other column under its name);
//   6. every state again in dark (the theme is System, so the page follows the scheme): the same controls, the heads
//      the union shares ([Map | Timing], Aggregated | Expanded, the step view's and the gear's) readable by axe's
//      color-contrast, nothing sideways at 390, and a shot of each in both themes;
//   7. (fix round 2) Timing's rows break no word of a name or a time across lines, at 390 as at 1440 (the trace list
//      lays its rows out for its own width); the gear's Model and Temperature fields are painted as its Instructions
//      box is (fill and border), in light and in dark.
// Every state's count and controls go to .omega/program/STUDIO-R12/e2e/<engine>-density.json before any assertion.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { AT_REST_BUDGET, density, type Density } from "./density.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import type { L5Workspace } from "./l5-support.js";
import { layoutSettled, loopWorkspace, sidewaysAt } from "./s2-graph.js";
import { drawnEdges, go, showMap, startRun, waitCard, waitForRun } from "./u3-map.js";

const ENTRY = "draft-review";
const EDGES = 9;
const BRIEF = "Announce that Acme now opens on Saturdays and Sundays, 10:00 to 16:00, from 1 November";
const OUT = process.env.STUDIO_R12_EVIDENCE
  ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".omega", "program", "STUDIO-R12", "e2e");
const card = (id: string) => `[data-testid="studio-node"][data-node-id="${id}"]`;
const MODE = '[data-testid="map-mode"]';
const TIMING = '[data-testid="map-timing-toggle"]';
const STEP_VIEW = '[data-testid="step-view"][data-node-id="write"]';
const MAP_BACK = '[data-testid="view-story"]';
const MAP_AGAIN = '[data-testid="map-pane"] .map-view:not([hidden]) [data-testid="studio-node"]';
const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
type Column = "story" | "map";

/**
 * The window at `width`, once the page and the workspace have laid out for it: the window has the width and the entry
 * view has re-rendered for it (`data-wide`: two columns from 1280 px, one below). A resize is read only after that, never
 * on a frame between the old layout and the new one.
 */
async function atWidth(page: Page, width: 1440 | 390): Promise<void> {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.waitForFunction((want) => window.innerWidth === want, width);
  await page.waitForSelector(`[data-testid="entry-view"][data-wide="${width >= 1280}"]`, { state: "attached" });
}

/** The column(s) on screen, from the workspace's own `hidden` (a narrow window shows exactly one). */
function columns(page: Page): Promise<string> {
  return page.evaluate(() => [
    document.querySelector<HTMLElement>('[data-testid="entry-view"] .story-pane')?.hidden === false ? "story" : "",
    document.querySelector<HTMLElement>('[data-testid="map-pane"]')?.hidden === false ? "map" : ""
  ].filter(Boolean).join("+"));
}

/** Waits for the one column a narrow window should show, then says so as an assertion (a wrong column fails). */
async function onlyColumn(page: Page, want: Column, state: string): Promise<void> {
  await page.waitForFunction((target) => [
    document.querySelector<HTMLElement>('[data-testid="entry-view"] .story-pane')?.hidden === false ? "story" : "",
    document.querySelector<HTMLElement>('[data-testid="map-pane"]')?.hidden === false ? "map" : ""
  ].filter(Boolean).join("+") === target, want, { timeout: 10_000 }).catch(() => undefined);
  expect(await columns(page), `${state}: the column on screen`).toBe(want);
}

/** The effective background of the page's main column, as relative luminance (0 black, 1 white). */
function background(page: Page): Promise<number> {
  return page.evaluate(() => {
    const channel = (value: number) => { const c = value / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    for (let node: Element | null = document.querySelector(".workspace-main"); node !== null; node = node.parentElement) {
      const parts = getComputedStyle(node).backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [];
      if (parts.length >= 3 && (parts[3] ?? 1) > 0) return 0.2126 * channel(parts[0]!) + 0.7152 * channel(parts[1]!) + 0.0722 * channel(parts[2]!);
    }
    return -1;
  });
}

/**
 * The words of Timing's rows (each name and its times) that a line break cuts in two: "Mo / del", "Revie / w" in a name
 * squeezed into a column narrower than its words. Read from the text itself: a run of letters or digits whose boxes sit
 * on two lines. A word is that run, not the text between spaces: a long argument preview such as
 * `"{\"verdict\":\"approved\",\"notes\…` may wrap at its punctuation (a break the text allows, as a URL does), never
 * inside "verdict".
 */
function brokenWords(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const broken: string[] = [];
    for (const part of document.querySelectorAll<HTMLElement>('[data-testid="timing-view"] :is(.trace-label, .trace-meta)')) {
      if (part.getBoundingClientRect().width === 0) continue;
      const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) {
        for (const word of (text.textContent ?? "").matchAll(/[\p{L}\p{N}]+/gu)) {
          const range = document.createRange();
          range.setStart(text, word.index ?? 0);
          range.setEnd(text, (word.index ?? 0) + word[0].length);
          const lines = new Set([...range.getClientRects()].filter((box) => box.width > 0).map((box) => Math.round(box.top)));
          if (lines.size > 1) broken.push(`${(part.textContent ?? "").trim()}: ${word[0]}`);
        }
      }
    }
    return broken;
  });
}

/** How the page paints the gear's settings fields: each one's fill and border, beside the Instructions box's. */
function fieldLooks(page: Page): Promise<{ model: string; temperature: string; instructions: string }> {
  return page.evaluate(() => {
    const look = (testid: string) => {
      const item = document.querySelector(`[data-testid="node-settings"] [data-testid="${testid}"]`);
      if (item === null) return `${testid} missing`;
      const style = getComputedStyle(item);
      return `${style.backgroundColor} / ${style.borderTopColor}`;
    };
    return { model: look("settings-model"), temperature: look("settings-temperature"), instructions: look("settings-instructions") };
  });
}

describe.each(e2eEngines())("STUDIO-R12: loops, Timing and editors on one build in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: L5Workspace;
  let dev: DevServer;
  let browser: Browser;
  let runId: string;
  const counts: Record<string, Density> = {};

  beforeAll(async () => {
    ws = await loopWorkspace(`r12-union-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    runId = await startRun(dev, "/studio/v1/runs", { entry: ENTRY, input: { brief: BRIEF } });
    const run = await waitForRun(dev, runId, "succeeded", 60_000);
    expect(run.steps.filter((step: { nodeId: string }) => step.nodeId === "write"), "the loop went round once").toHaveLength(2);
  }, 180_000);

  afterAll(async () => {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(path.join(OUT, `${engine}-density.json`), `${JSON.stringify(counts, null, 2)}\n`);
    await browser?.close();
    killAllDevServers();
  });

  async function openRun(): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    await go(page, `#/e/${ENTRY}?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "final", "done", 30_000);
    await drawnEdges(page, EDGES);
    await layoutSettled(page);
    return { watched, page };
  }

  /** Counts the state (rule 14) and keeps it; the assertion comes after, so a red run still records every number. */
  async function measure(page: Page, state: string): Promise<Density> {
    await page.mouse.move(2, 2);
    await page.waitForFunction(() => [...document.querySelectorAll(".map-controls")].every((el) => getComputedStyle(el).opacity === "0"), undefined, { timeout: 2_000 }).catch(() => {});
    await page.waitForTimeout(250);
    counts[state] = await density(page);
    return counts[state]!;
  }

  const shot = (page: Page, state: string, theme: "light" | "dark") =>
    page.screenshot({ path: path.join(OUT, `${engine}-${state}-${page.viewportSize()?.width ?? 0}-${theme}.png`), caret: "initial" });

  /**
   * axe's color-contrast over those of `heads` that are on screen: what fails it. None of them on screen, or no text in
   * them that axe could read, is itself a finding (a check that read nothing proves nothing).
   */
  async function contrast(page: Page, heads: readonly string[]): Promise<string[]> {
    await page.evaluate(AXE);
    return page.evaluate(async (selectors) => {
      type Rule = { id: string; nodes: Array<{ target: string[] }> };
      const axe = (window as unknown as { axe: { run(context: object, options: object): Promise<{ violations: Rule[]; passes: Rule[] }> } }).axe;
      const onScreen = selectors.filter((selector) => [...document.querySelectorAll(selector)].some((item) => item.getBoundingClientRect().width > 0));
      if (onScreen.length === 0) return ["none of the heads is on screen"];
      const result = await axe.run({ include: onScreen.map((selector) => [selector]) }, { runOnly: ["color-contrast"] });
      const read = result.passes.reduce((sum, item) => sum + item.nodes.length, 0) + result.violations.reduce((sum, item) => sum + item.nodes.length, 0);
      if (read === 0) return [`axe read no text in ${onScreen.join(", ")}`];
      return result.violations.flatMap((item) => item.nodes.map((node) => `${item.id}: ${node.target.join(" ")}`));
    }, heads);
  }

  /**
   * The state just measured in light, again in dark: the page follows the scheme (theme System) and its background is
   * dark; the same controls (rule 14 does not change with the theme); the heads the union shares (`heads`) pass axe's
   * color-contrast in both themes; at 390, nothing sideways. A shot in each theme; the page goes back to light. `also`
   * runs the state's own checks in each theme.
   */
  async function inDark(page: Page, state: string, light: Density, heads: readonly string[],
    also?: (theme: "light" | "dark") => Promise<void>): Promise<void> {
    mkdirSync(OUT, { recursive: true });
    const lit = await background(page);
    expect(await contrast(page, heads), `${state}: contrast in light`).toEqual([]);
    await also?.("light");
    await shot(page, state, "light");
    await page.emulateMedia({ colorScheme: "dark" });
    try {
      expect(await page.evaluate(() => window.matchMedia("(prefers-color-scheme: dark)").matches), `${state}: the page reads dark`).toBe(true);
      const dim = await background(page);
      expect([lit > 0.5, dim >= 0 && dim < 0.2], `${state}: background light ${lit.toFixed(3)}, dark ${dim.toFixed(3)}`).toEqual([true, true]);
      const dark = await measure(page, `${state}-dark`);
      expect(dark.counted, `${state}: the same controls in dark`).toEqual(light.counted);
      expect(await contrast(page, heads), `${state}: contrast in dark`).toEqual([]);
      await also?.("dark");
      if (page.viewportSize()?.width === 390) expect(await sidewaysAt(page, 390), `${state}: sideways scroll at 390 in dark`).toBeLessThanOrEqual(0);
      await shot(page, state, "dark");
    } finally {
      await page.emulateMedia({ colorScheme: "light" });
    }
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.errors, "page errors").toEqual([]);
    expect(watched.elsewhere, "requests that left the machine").toEqual([]);
    expect(watched.violations.filter((item) => !(engine === "webkit" && item.trim() === "style-src-elem inline")), "CSP violations").toEqual([]);
    await watched.context.close();
  }

  const shown = (page: Page, selector: string) => page.locator(selector).evaluateAll((items) => items.filter((item) => {
    const box = item.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(item).visibility !== "hidden";
  }).length);

  const HEAD = ".map-head";
  const STEP_HEAD = '[data-testid="step-view"] .step-view-head';
  const SETTINGS = '[data-testid="node-settings"]';

  it("the map head carries [Map | Timing] and Aggregated | Expanded after a loop run; within 14 at rest; light and dark", async () => {
    const { watched, page } = await openRun();
    expect(await shown(page, MODE), "Aggregated | Expanded: a step ran twice").toBe(1);
    expect(await shown(page, TIMING), "[Map | Timing]: the turn has a trace").toBe(1);
    const rest = await measure(page, "loop-run-at-rest");
    expect(rest.count, rest.counted.join(" | ")).toBeLessThanOrEqual(AT_REST_BUDGET);
    await inDark(page, "loop-run-at-rest", rest, [HEAD]);
    await finish(watched);
  }, 120_000);

  it("Timing in the map's place does not offer Aggregated | Expanded (it changes only the map); the map brings it back; " +
    "within 14; light and dark", async () => {
    const { watched, page } = await openRun();
    await page.locator(TIMING).click();
    await page.waitForSelector('[data-testid="map-pane"] [data-testid="timing-view"] [data-testid="trace-span"]');
    const timing = await measure(page, "loop-run-timing");
    const modeInTiming = await shown(page, MODE);
    expect(modeInTiming, "Aggregated | Expanded beside Timing").toBe(0);
    expect(timing.count, timing.counted.join(" | ")).toBeLessThanOrEqual(AT_REST_BUDGET);
    expect(await brokenWords(page), "loop-run-timing: words broken across lines").toEqual([]);
    await inDark(page, "loop-run-timing", timing, [HEAD]);
    await page.locator(TIMING).click();
    await page.waitForSelector(MAP_AGAIN);
    expect(await shown(page, MODE), "back on the map, the toggle is back").toBe(1);
    await finish(watched);
  }, 120_000);

  it("a step of the loop open in the step view, with the map and then with Timing: within 14; light and dark", async () => {
    const { watched, page } = await openRun();
    await page.locator(card("write")).click();
    await page.waitForSelector(STEP_VIEW);
    const withMap = await measure(page, "loop-step-view-map");
    expect(withMap.count, withMap.counted.join(" | ")).toBeLessThanOrEqual(AT_REST_BUDGET);
    await inDark(page, "loop-step-view-map", withMap, [HEAD, STEP_HEAD]);
    await page.locator(TIMING).click();
    await page.waitForSelector('[data-testid="map-pane"] [data-testid="timing-view"] [data-testid="trace-span"]');
    const withTiming = await measure(page, "loop-step-view-timing");
    expect(withTiming.count, withTiming.counted.join(" | ")).toBeLessThanOrEqual(AT_REST_BUDGET);
    expect(await brokenWords(page), "loop-step-view-timing: words broken across lines").toEqual([]);
    await inDark(page, "loop-step-view-timing", withTiming, [HEAD, STEP_HEAD]);
    await finish(watched);
  }, 120_000);

  it("at 390 (P10, P14): the loop run's story, its map with both toggles, Timing, and a step of the loop open: each the " +
    "one column on screen, within 14, nothing scrolls sideways; light and dark", async () => {
    const { watched, page } = await openRun();
    // Each state is read only once it is the column on screen (onlyColumn), so its count is that column's.
    const narrow = async (state: string, column: Column, heads: readonly string[], check?: () => Promise<void>) => {
      await onlyColumn(page, column, state);
      const counted = await measure(page, state);
      expect(counted.count, `${state}: ${counted.counted.join(" | ")}`).toBeLessThanOrEqual(AT_REST_BUDGET);
      expect(await sidewaysAt(page, 390), `${state}: sideways scroll at 390`).toBeLessThanOrEqual(0);
      await check?.();
      await inDark(page, state, counted, heads);
    };
    await atWidth(page, 390);
    await narrow("390-loop-run-story", "story", ['[data-testid="header"]', '[data-testid="turn"]']);
    await showMap(page);
    await page.waitForSelector('[data-testid="map-pane"]:not([hidden]) [data-testid="studio-node"]');
    expect(await shown(page, MODE), "Aggregated | Expanded with the map at 390").toBe(1);
    await narrow("390-loop-run-map", "map", [HEAD]);
    await page.locator(TIMING).click();
    await page.waitForSelector('[data-testid="map-pane"] [data-testid="timing-view"] [data-testid="trace-span"]');
    expect(await shown(page, MODE), "Aggregated | Expanded beside Timing at 390").toBe(0);
    await narrow("390-loop-run-timing", "map", [HEAD], async () => {
      expect(await brokenWords(page), "390-loop-run-timing: words broken across lines").toEqual([]);
    });
    await page.locator(TIMING).click();
    await page.waitForSelector(MAP_AGAIN);
    // A step of the loop opened wide, then read narrow (as u3-trace measures its step view at 390). The map was the
    // column on screen when the window last was narrow, so it is again: its way back shows the step view.
    await atWidth(page, 1440);
    await page.locator(card("write")).click();
    await page.waitForSelector(STEP_VIEW);
    await atWidth(page, 390);
    await onlyColumn(page, "map", "390, back from 1440 with the map open last");
    await page.locator(MAP_BACK).click();
    await onlyColumn(page, "story", "390-loop-step-view");
    expect(await shown(page, STEP_VIEW), "the step view is in the story's column at 390").toBe(1);
    expect(await shown(page, '[data-testid="step-view-back"]'), "its way back to the conversation").toBe(1);
    expect(await shown(page, '[data-testid="map-pane"]'), "the map is out of sight").toBe(0);
    await narrow("390-loop-step-view", "story", [STEP_HEAD]);
    await finish(watched);
  }, 120_000);

  it("the gear's settings for a step of the loop, both toggles in the head: within 14; its fields painted alike; light and dark", async () => {
    const { watched, page } = await openRun();
    await page.locator(card("write")).hover();
    await page.locator(`${card("write")} [data-testid="node-gear-open"]`).click();
    await page.waitForSelector('[data-testid="node-settings-title"]');
    expect((await page.locator('[data-testid="node-settings-title"]').innerText()).trim()).toBe("Settings for Write the draft");
    expect(await shown(page, MODE), "Aggregated | Expanded stays with the map").toBe(1);
    const settings = await measure(page, "loop-settings-editor");
    expect(settings.count, settings.counted.join(" | ")).toBeLessThanOrEqual(AT_REST_BUDGET);
    await inDark(page, "loop-settings-editor", settings, [HEAD, SETTINGS], async (theme) => {
      const looks = await fieldLooks(page);
      expect([looks.model, looks.temperature], `loop-settings-editor in ${theme}: Model and Temperature painted as Instructions (fill / border)`)
        .toEqual([looks.instructions, looks.instructions]);
    });
    await finish(watched);
  }, 120_000);
});
