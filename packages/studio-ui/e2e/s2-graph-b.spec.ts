// Lane S2-GRAPH-B in real browsers, against the BUILT `omega dev`, scripted tools only (keyless):
//   P. Three edges between one pair of steps plus an edge that skips a row (the round-4 verifier's v4-parallel, which
//      core accepts): the map is drawn (it went blank), one line for the three, every pill on it, nothing overlapping,
//      at 1440 and 390, light and dark; after a run the shared line is drawn taken.
//   L. A failed step whose error is one 900-character line: Show all shows all of it and keeps its title.
//   F. Draft and review's declared map at 1440 x 900, before the first run and after one: every step's name and every condition in the
//      pane on first open, the line about pause points in the map's head.
// Shots and records go to STUDIO_S2_GRAPH_EVIDENCE (b-*).

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { StudioClient } from "@omega/studio-protocol/client";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import type { L5Workspace } from "./l5-support.js";
import { evidence, layoutSettled, loopWorkspace, mapOverlaps, type MapOverlaps } from "./s2-graph.js";
import { drawnEdges, go, mapEdges, mapZoom, panIntoView, showMap, startRun, waitCard, waitForRun } from "./u3-map.js";

const LONG_ERROR = `Upstream answered 502: ${"the policy service returned a body we could not read as JSON and the proxy closed the connection before the retry window ended; ".repeat(7)}END-OF-ERROR`;
const ENTRIES = `import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowEdge } from "@omega/core";
import { houseModel } from "./house-model.ts";
export const app = createOmega({ providers: [houseModel()], trace: new InMemoryTraceSink() });
const pretend = (name) => tool({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true, idempotent: true }, execute: async () => ({ ok: true }) });
const failing = (name) => tool({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true, idempotent: true }, execute: async () => { throw new Error(${JSON.stringify(LONG_ERROR)}); } });
const steps = () => [inputStep("n0", { label: "Start" }), toolStep("n1", pretend("one"), { label: "One" }), toolStep("n6", pretend("six"), { label: "Six" }), toolStep("n9", pretend("nine"), { label: "Nine" }), outputStep("n11", { label: "End" })];
export const parallel = defineWorkflow({
  id: "b-parallel", name: "Three ways to one step", steps: steps(),
  edges: [workflowEdge("n0", "n1"), workflowEdge("n1", "n6", { id: "d" }), workflowEdge("n1", "n6", { id: "e" }), workflowEdge("n1", "n6", { id: "f" }), workflowEdge("n6", "n9"), workflowEdge("n1", "n9"), workflowEdge("n9", "n11")]
});
export const labelled = defineWorkflow({
  id: "b-parallel-labelled", name: "Three ways to one step, two with conditions", steps: steps(),
  edges: [workflowEdge("n0", "n1"), workflowEdge("n1", "n6", { id: "d", kind: "branch", label: "route = refund", condition: { path: "output.content.ok", equals: true } }),
    workflowEdge("n1", "n6", { id: "e", kind: "branch", label: "route = escalate to a senior agent", condition: { path: "output.content.ok", equals: false } }),
    workflowEdge("n1", "n6", { id: "f" }), workflowEdge("n6", "n9"), workflowEdge("n1", "n9", { kind: "branch", label: "status = open", condition: { path: "output.content.ok", equals: true } }), workflowEdge("n9", "n11")]
});
export const longError = defineWorkflow({
  id: "b-long-error", name: "One long error line",
  steps: [inputStep("in", { label: "Order" }), toolStep("check", failing("check_policy"), { label: "Check the policy" }), toolStep("after", pretend("after"), { label: "After" }), outputStep("out", { label: "Result" })],
  edges: [workflowEdge("in", "check"), workflowEdge("check", "after"), workflowEdge("after", "out")]
});
`;
const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const THEMES = ["light", "dark"] as const;
const OVERLAPS = ["cardOnCard", "pillOnCard", "pillOnPill", "lineThroughCard", "lineUnderPill"] as const;
const overlapsOf = (read: MapOverlaps) => Object.fromEntries(OVERLAPS.map((key) => [key, read[key]]));
const NONE = Object.fromEntries(OVERLAPS.map((key) => [key, []]));

describe.each(e2eEngines())("S2-GRAPH-B in %s (built omega dev)", (engine: EngineName) => {
  let ws: L5Workspace;
  let dev: DevServer;
  let browser: Browser;
  const out: Record<string, unknown> = {};

  beforeAll(async () => {
    ws = await loopWorkspace(`s2g-b-${engine}`);
    writeFileSync(path.join(ws.project, "entries", "b-graphs.ts"), ENTRIES);
    const manifestPath = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: unknown[] };
    for (const [id, name] of [["b-parallel", "parallel"], ["b-parallel-labelled", "labelled"], ["b-long-error", "longError"]] as const) {
      manifest.entries.push({ id, kind: "workflow", module: "./entries/b-graphs.ts", export: name, label: id });
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    writeFileSync(evidence(`b-${engine}-records.json`), JSON.stringify(out, null, 2));
    await browser?.close();
    killAllDevServers();
  });

  async function open(size: { readonly width: number; readonly height: number }, hash: string): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: size });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    await go(page, hash);
    await showMap(page);
    return { watched, page };
  }
  const clean = (watched: WatchedContext) => ({
    errors: watched.errors, elsewhere: watched.elsewhere, csp: watched.violations.filter((item) => !(engine === "webkit" && item.trim() === "style-src-elem inline"))
  });
  /** Each of the three edges' paths: whether it draws a stroke, and the line it is on. */
  const shared = (page: Page) => page.evaluate(() => ["d", "e", "f"].map((id) => {
    const path = document.querySelector<SVGPathElement>(`[data-testid="studio-edge"][data-edge-id="${id}"]`);
    return { id, present: path !== null, line: path?.dataset.line ?? null, stroke: path === null ? null : getComputedStyle(path).stroke, d: path?.getAttribute("d") ?? null };
  }));

  for (const size of SIZES) {
    for (const entry of ["b-parallel", "b-parallel-labelled"] as const) {
      it(`P. ${entry} at ${size.width}: the map is drawn, one line for the three edges, every pill on it, nothing overlapping, light and dark`, async () => {
        const { watched, page } = await open(size, `#/e/${entry}`);
        await page.waitForSelector('[data-testid="studio-node"]', { timeout: 20_000 });
        await drawnEdges(page, 7);
        await layoutSettled(page);
        const record: Record<string, unknown> = { cards: await page.locator('[data-testid="studio-node"]').count(), problem: await page.locator('[data-testid="map-problem"]').count() };
        const paths = await shared(page);
        record.paths = paths;
        for (const theme of THEMES) {
          await page.emulateMedia({ colorScheme: theme });
          await page.waitForTimeout(150);
          const overlaps = await mapOverlaps(page);
          record[theme] = { overlaps: overlapsOf(overlaps), pills: overlaps.pills };
          await page.screenshot({ path: evidence(`b-${engine}-${entry}-${size.width}-${theme}.png`), caret: "initial" });
          expect(overlapsOf(overlaps), `${theme}: nothing overlaps`).toEqual(NONE);
          if (entry === "b-parallel-labelled") {
            // The map cuts a condition at 24 characters (model.ts) and keeps the whole of it as the pill's title.
            const titles = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="edge-label"]')].map((pill) => pill.title).sort());
            expect(same(titles, ["route = escalate to a senior agent", "route = refund", "status = open"]), "every condition has its pill, whole on hover").toBe(true);
            expect(same(overlaps.pills.map((pill) => pill.text).sort(), [`${"route = escalate to a senior agent".slice(0, 23)}\u2026`, "route = refund", "status = open"]), "as drawn").toBe(true);
          }
        }
        record.page = clean(watched);
        out[`P-${entry}-${size.width}`] = record;
        expect({ cards: record.cards, problem: record.problem }, "drawn, not the could-not-draw state").toEqual({ cards: 5, problem: 0 });
        expect(paths.map((item) => [item.present, item.line]), "all three edges are in the page, on d's line").toEqual([[true, "d"], [true, "d"], [true, "d"]]);
        expect(new Set(paths.map((item) => item.d)).size, "one route").toBe(1);
        expect(paths.map((item) => item.stroke === "none"), "only d draws the line").toEqual([false, true, true]);
        expect(clean(watched)).toEqual({ errors: [], elsewhere: [], csp: [] });
        await watched.context.close();
      }, 120_000);
    }
  }

  it("P. after a run of b-parallel the shared line is drawn taken and every step ran", async () => {
    const runId = await startRun(dev, "/studio/v1/runs", { entry: "b-parallel", input: {} });
    await waitForRun(dev, runId, "succeeded", 60_000);
    const { watched, page } = await open(SIZES[0], `#/e/b-parallel?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "n11", "done", 30_000);
    await drawnEdges(page, 7);
    await layoutSettled(page);
    const edges = Object.fromEntries((await mapEdges(page)).map((edge) => [edge.id, edge]));
    out["P-run"] = { edges, overlaps: overlapsOf(await mapOverlaps(page)), page: clean(watched) };
    await page.screenshot({ path: evidence(`b-${engine}-b-parallel-run-1440-light.png`), caret: "initial" });
    expect(edges.d!.width, "the line is drawn taken (2 px)").toBe(2);
    expect(overlapsOf(await mapOverlaps(page))).toEqual(NONE);
    expect(clean(watched)).toEqual({ errors: [], elsewhere: [], csp: [] });
    await watched.context.close();
  }, 120_000);

  it("L. a 900-character one-line error: Show all shows all of it, keeps its title, and says what it does", async () => {
    const runId = await startRun(dev, "/studio/v1/runs", { entry: "b-long-error", input: { order: "A-1001" } });
    await waitForRun(dev, runId, "failed", 60_000);
    const { watched, page } = await open(SIZES[0], `#/e/b-long-error?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "check", "failed", 30_000);
    await layoutSettled(page);
    const check = page.locator('[data-testid="studio-node"][data-node-id="check"]');
    await panIntoView(page, check);
    const read = () => check.evaluate((card) => {
      const line = card.querySelector<HTMLElement>('[data-testid="node-error-line"]')!;
      const more = card.querySelector<HTMLElement>('[data-testid="node-error-more"]');
      return { text: line.textContent ?? "", cut: line.scrollHeight > line.clientHeight + 1, title: line.getAttribute("title"), button: more?.textContent ?? null, label: more?.getAttribute("aria-label") ?? null };
    });
    const closed = await read();
    await check.locator('[data-testid="node-error-more"]').click();
    await layoutSettled(page);
    await panIntoView(page, check);
    await page.waitForTimeout(250);
    const opened = await read();
    const overlaps = overlapsOf(await mapOverlaps(page));
    for (const theme of THEMES) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(150);
      await page.screenshot({ path: evidence(`b-${engine}-long-error-opened-1440-${theme}.png`), caret: "initial" });
    }
    out.L = { errorLength: LONG_ERROR.length, closed: { ...closed, text: closed.text.length }, opened: { ...opened, text: opened.text.length }, overlaps, page: clean(watched) };
    expect(closed.cut || closed.text.length < LONG_ERROR.length, "the closed error is cut").toBe(true);
    expect(closed.title === LONG_ERROR, "the closed error keeps the whole error in its title").toBe(true);
    expect(closed.label === "Show the whole error", "the closed error's button says it shows the whole error").toBe(true);
    expect(opened.text === LONG_ERROR, "the opened error shows the whole error").toBe(true);
    expect(opened.cut, "the opened error is not cut").toBe(false);
    expect(opened.title === LONG_ERROR, "the opened error keeps the whole error in its title").toBe(true);
    expect(opened.button === "Show less", "the opened error's button says Show less").toBe(true);
    expect(opened.label === "Show less of the error", "the opened error's button label says show less").toBe(true);
    expect(overlaps, "nothing overlaps once opened").toEqual(NONE);
    expect(clean(watched)).toEqual({ errors: [], elsewhere: [], csp: [] });
    await watched.context.close();
  }, 180_000);

  it.each(["before the first run", "after a run"] as const)("F. Draft and review's declared map at 1440 x 900, %s: every step's name and every condition in the pane on first open", async (when) => {
    if (when === "after a run") {
      const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
      await client.runOnThread((await client.createThread({ entryId: "draft-review" })).id, { input: { topic: "tea" } });
    }
    const { watched, page } = await open(SIZES[0], "#/e/draft-review");
    if (when === "after a run") await page.waitForSelector('[data-testid="map-last-run"]');
    await drawnEdges(page, 9);
    await layoutSettled(page);
    const geometry = await page.evaluate(() => {
      const pane = document.querySelector(".react-flow")!.getBoundingClientRect();
      const names = [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')].map((card) => ({
        id: card.dataset.nodeId!, bottom: card.querySelector<HTMLElement>('[data-testid="node-name"]')!.getBoundingClientRect().bottom - pane.bottom
      }));
      const pills = [...document.querySelectorAll<HTMLElement>('[data-testid="edge-label"]')].map((pill) => ({ text: pill.textContent ?? "", bottom: pill.getBoundingClientRect().bottom - pane.bottom }));
      return { paneHeight: Math.round(pane.height), names, pills };
    });
    // The line about pause points stands in the map's head, on at most two lines, clear of the head's own words.
    const heading = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const head = box(".map-head"), hint = box('[data-testid="pause-hint"]');
      return { above: hint.top >= head.top && hint.bottom <= head.bottom, clear: hint.left - Math.max(...[...document.querySelectorAll(".map-head > :not(:empty)")].map((part) => part.getBoundingClientRect().right)) };
    });
    expect(heading.above, "the line about pause points is inside the head").toBe(true);
    expect(heading.clear, "between the head's words and the line").toBeGreaterThanOrEqual(8);
    const zoom = await mapZoom(page);
    out[`F ${when}`] = { zoom, ...geometry, page: clean(watched) };
    await page.screenshot({ path: evidence(`b-${engine}-draft-review-declared-${when === "after a run" ? "ran" : "new"}-1440-light.png`), caret: "initial" });
    expect(zoom).toBeGreaterThanOrEqual(0.85);
    expect(geometry.names.filter((name) => name.bottom > 0), "names past the pane's bottom").toEqual([]);
    expect(geometry.pills.filter((pill) => pill.bottom > 0).length, "pills past the pane's bottom").toBe(0);
    expect(geometry.pills).toHaveLength(4);
    expect(clean(watched)).toEqual({ errors: [], elsewhere: [], csp: [] });
    await watched.context.close();
  }, 120_000);
});
