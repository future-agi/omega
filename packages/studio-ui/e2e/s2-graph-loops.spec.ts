// Lane S2-GRAPH: loops and graphs on the map (STUDIO-10X §6.5), in Chromium, Firefox and WebKit against the BUILT
// `omega dev` on a copy of the samples project whose house model is scripted (deterministic, keyless; s2-graph.ts), so
// the real Draft and review sample runs its real loop. Runs are started through the API (Prefer: respond-async) and
// read on the page as a person sees it. Proved here:
//   1. before any run the declared graph shows the loop as a back edge beside the cards ("needs work · max 3") and the
//      branch's pills; it crosses no card; no Aggregated | Expanded toggle (nothing ran);
//   2. after a run approved at pass 2: ×2 on the three steps of the loop, the loop edge taken, publish done and editor
//      not run; the toggle appears (one control), the workspace stays within 14 controls at rest; Expanded lists each
//      run with its pass, Aggregated puts every card back exactly where it was; no edge ever vanishes;
//   3. live: while the writer runs its second pass the card says "pass 2 · max 3" and only the loop edge runs into it;
//   4. never approved: three passes, then "Hand to an editor", the "still needs work" pill taken;
//   5. positions are the same before a run and after two different runs, and nothing scrolls sideways at 390.
// Evidence shots at 1440 and 390, light and dark, go to the lane's .omega/program/S2-GRAPH/shots.

import { writeFileSync } from "node:fs";
import { isDeepStrictEqual as same } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { density, AT_REST_BUDGET } from "./density.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import type { L5Workspace } from "./l5-support.js";
import { cardPlaces, evidence, HOLD, layoutSettled, loopGeometry, loopWorkspace, NEVER, runningSnapshot, sidewaysAt } from "./s2-graph.js";
import { drawnEdges, go, mapCards, showMap, startRun, waitCard, waitForRun } from "./u3-map.js";

const ENTRY = "draft-review";
const EDGES = 9;
const LOOP = "revise";
const BRIEF = "Announce that Acme now opens on Saturdays and Sundays, 10:00 to 16:00, from 1 November";
const NODES = ["approved", "brief", "editor", "final", "publish", "review", "verdict", "write"];

describe.each(e2eEngines())("S2-GRAPH loops on the map in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: L5Workspace;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await loopWorkspace(`s2-graph-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  async function openPage(width = 1440, height = 900): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    return { watched, page };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.errors, "page errors").toEqual([]);
    expect(watched.elsewhere, "requests that left the machine").toEqual([]);
    expect(watched.violations.filter((item) => !(engine === "webkit" && item.trim() === "style-src-elem inline")), "CSP violations").toEqual([]);
    await watched.context.close();
  }

  /** Shots of the state at 1440 and 390, light and dark; returns the widest sideways scroll seen at 390. */
  async function shots(page: Page, state: string): Promise<number> {
    let sideways = 0;
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.waitForTimeout(200);
      if (width === 390) {
        // Measured on the story first, then on the map: neither may scroll sideways (P10), each read once laid out at 390.
        sideways = Math.max(sideways, await sidewaysAt(page, 390));
        await showMap(page);
        await page.waitForSelector('[data-testid="map-pane"]:not([hidden]) [data-testid="studio-node"]');
        sideways = Math.max(sideways, await sidewaysAt(page, 390));
        // The map head's words are whole at 390, with or without the toggle beside them.
        expect(await page.evaluate(() => {
          const where = document.querySelector<HTMLElement>('[data-testid="map-pane"]:not([hidden]) [data-testid="map-where"]');
          return where === null ? "no head" : where.scrollWidth <= where.clientWidth ? "whole" : "cut";
        }), `the map head's words at 390 (${state})`).toBe("whole");
      }
      await layoutSettled(page);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(150);
        await page.screenshot({ path: evidence(`${engine}-${state}-${width}-${theme}.png`), caret: "initial" });
      }
      const back = page.locator('[data-testid="view-story"]');
      if (width === 390 && await back.count() > 0 && await back.isVisible()) await back.click();
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    return sideways;
  }

  const finished = async (brief: string) => {
    const runId = await startRun(dev, "/studio/v1/runs", { entry: ENTRY, input: { brief } });
    return { runId, run: await waitForRun(dev, runId, "succeeded", 60_000) };
  };
  const openRun = async (page: Page, runId: string) => {
    await go(page, `#/e/${ENTRY}?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "final", "done", 30_000);
    await drawnEdges(page, EDGES);
    await layoutSettled(page);
  };

  it("before any run: the declared graph with the loop beside the cards, its pill and ceiling, the branch's pills; no toggle", async () => {
    const { watched, page } = await openPage();
    await go(page, `#/e/${ENTRY}`);
    await page.waitForSelector('[data-testid="studio-node"]');
    const edges = await drawnEdges(page, EDGES);
    expect(edges.every((edge) => edge.drawn && !edge.taken)).toBe(true);
    await layoutSettled(page);
    const cards = await mapCards(page);
    expect(Object.keys(cards).sort()).toEqual(NODES);
    expect(same({ name: cards.write?.name, kind: cards.write?.kind, status: cards.write?.status }, { name: "Write the draft", kind: "Agent", status: "static" }), "the write card's name, kind and status").toBe(true);
    expect(same({ name: cards.verdict?.name, kind: cards.verdict?.kind, line2: cards.verdict?.line2 }, { name: "Read the verdict", kind: "Tool", line2: "tool read_verdict" }), "the verdict card's name, kind and second line").toBe(true);
    expect(same({ name: cards.approved?.name, kind: cards.approved?.kind, line2: cards.approved?.line2 }, { name: "Approved?", kind: "Decision", line2: "route on content.verdict" }), "the approved card's name, kind and second line").toBe(true);
    expect(same((await page.locator('[data-testid="edge-label"]').allTextContents()).sort(),
      ["approved", "needs work · max 3", "once the loop ends", "still needs work"]), "the four condition pills").toBe(true);
    const loop = await loopGeometry(page, LOOP);
    expect(loop).toMatchObject({ drawn: true, back: "side", crossed: [] });
    const places = await cardPlaces(page);
    for (const id of ["write", "review", "verdict"]) {
      const box = places.screen.find((card) => card.id === id)!;
      expect(loop.laneX, `the loop's lane runs beside ${id}`).toBeGreaterThan(box.x + box.width);
    }
    expect(loop.pillLeft, "the loop's pill sits beside its lane, off the cards").toBeGreaterThan(loop.laneX);
    expect(await page.locator('[data-testid="map-mode"]').count(), "no Aggregated | Expanded before anything ran twice").toBe(0);
    expect(await page.locator('[data-testid="node-repeat"]').count()).toBe(0);
    expect(await shots(page, "01-before-a-run"), "no sideways scroll at 390").toBeLessThanOrEqual(0);
    await finish(watched);
  }, 120_000);

  it("approved at pass 2: ×2 on the loop's steps, the loop edge taken, publish done, editor not run; the toggle is one control; " +
    "Expanded lists each pass and Aggregated puts every card back where it was; no edge vanishes", async () => {
    const { runId, run } = await finished(BRIEF);
    expect(run.steps.filter((step: { nodeId: string }) => step.nodeId === "write")).toHaveLength(2);
    const { watched, page } = await openPage();
    await openRun(page, runId);
    const cards = await mapCards(page);
    for (const id of ["write", "review", "verdict"]) {
      expect(cards[id]!.status, id).toBe("done");
      expect(await page.locator(`[data-testid="studio-node"][data-node-id="${id}"] [data-testid="node-repeat"]`).textContent() === "×2", `${id} node-repeat`).toBe(true);
    }
    expect(cards.publish!.status).toBe("done");
    expect(cards.editor!.status).toBe("not-run");
    expect(await page.locator('[data-testid="studio-node"][data-node-id="publish"] [data-testid="node-repeat"]').count()).toBe(0);
    const edges = Object.fromEntries((await drawnEdges(page, EDGES)).map((edge) => [edge.id, edge]));
    expect(edges[LOOP]).toMatchObject({ taken: true, width: 2, running: false });
    expect(edges["approved-editor"]!.taken).toBe(false);
    const taken = await page.locator('[data-testid="edge-label"].taken').allTextContents();
    expect(["needs work · max 3", "approved"].every((label) => taken.includes(label)), "the loop and approved pills are drawn taken").toBe(true);
    expect((await loopGeometry(page, LOOP)).crossed).toEqual([]);
    // Aggregated | Expanded: one control (one Tab stop), and the workspace stays within the resting budget.
    await page.waitForSelector('[data-testid="map-mode"]');
    expect(await page.locator('[data-testid="map-mode"] [tabindex="0"]').count()).toBe(1);
    const resting = await density(page);
    expect(resting.count, `controls at rest: ${resting.counted.map((item) => item.split(":")[0]).join(", ")}`).toBeLessThanOrEqual(AT_REST_BUDGET);
    writeCount(engine, resting.count, resting.counted);
    const aggregated = await cardPlaces(page);
    expect(await shots(page, "02-aggregated"), "no sideways scroll at 390").toBeLessThanOrEqual(0);
    await page.locator('[data-testid="map-mode-expanded"]').click();
    await page.waitForSelector('[data-testid="studio-node"][data-node-id="write"] [data-testid="node-runs"]');
    expect(same(await page.locator('[data-testid="studio-node"][data-node-id="write"] [data-testid="node-run"] .map-run-label').allTextContents(),
      ["Pass 1 of 2", "Pass 2 of 2"]), "Expanded names the writer's two passes").toBe(true);
    const lines = await page.locator('[data-testid="studio-node"][data-node-id="write"] [data-testid="node-run"] .map-run-line').allTextContents();
    expect((lines[0] ?? "").includes("Draft v1"), "pass 1 shows the first draft").toBe(true);
    expect((lines[1] ?? "").includes("Draft v2"), "pass 2 shows the second draft").toBe(true);
    expect(await page.locator('[data-testid="studio-node"][data-node-id="publish"] [data-testid="node-runs"]').count()).toBe(0);
    await drawnEdges(page, EDGES);
    await layoutSettled(page);
    expect((await loopGeometry(page, LOOP)).crossed, "Expanded: the loop still crosses no card").toEqual([]);
    expect(await shots(page, "03-expanded"), "no sideways scroll at 390").toBeLessThanOrEqual(0);
    // The keyboard moves the choice back (arrows in the radio group), and every card returns to its place.
    await page.locator('[data-testid="map-mode-expanded"]').focus();
    await page.keyboard.press("ArrowLeft");
    await page.waitForFunction(() => document.querySelector('[data-testid="node-runs"]') === null);
    await drawnEdges(page, EDGES);
    await layoutSettled(page);
    expect((await cardPlaces(page)).flow).toEqual(aggregated.flow);
    await finish(watched);
  }, 180_000);

  it("live: while the writer runs its second pass, its card says pass 2 · max 3 and only the loop edge runs into it", async () => {
    const { watched, page } = await openPage();
    // The map is open before the run starts, so the run opens by a hash change; [hold] makes the writer's second draft
    // take 12 s, a step long enough that a frame held back shows (WebKit once received each frame's rest only with the
    // next frame, so the card read "done" through all of pass 2: fixed by the stream writer's blank line, sse-writer.ts).
    await go(page, `#/e/${ENTRY}`);
    await drawnEdges(page, EDGES, 30_000);
    const runId = await startRun(dev, "/studio/v1/runs", { entry: ENTRY, input: { brief: `${BRIEF} ${HOLD}` } });
    await go(page, `#/e/${ENTRY}?run=${encodeURIComponent(runId)}`);
    // One snapshot of the card and its edges while the writer runs pass 2 (the step may end between separate reads);
    // the trail of the card's states is the failure's message, so a miss says what the page showed instead.
    let seen: Awaited<ReturnType<typeof runningSnapshot>> | undefined;
    const trail: string[] = [];
    const until = Date.now() + 40_000;
    while (seen === undefined && Date.now() < until) {
      const now = await runningSnapshot(page, "write");
      const said = `${now.status ?? "no card"}${now.pass === null ? "" : now.pass === "pass 2 · max 3" ? " (pass 2)" : " (another pass)"}`;
      if (trail.at(-1) !== said) trail.push(said);
      if (now.status === "running" && now.pass === "pass 2 · max 3") seen = now;
      else await page.waitForTimeout(50);
    }
    expect(seen, `the writer's card said: ${trail.join(" → ")}`).toBeDefined();
    expect(seen!.edges[LOOP]).toEqual({ taken: true, running: true });
    expect(seen!.edges["brief-write"]).toEqual({ taken: true, running: false });
    expect(seen!.animation).toBe("pulse");
    await page.screenshot({ path: evidence(`${engine}-04-live-pass-2-1440-light.png`), caret: "initial" });
    await waitCard(page, "final", "done", 30_000);
    expect(await page.locator('[data-testid="node-pass"]').count(), "no pass word once nothing runs").toBe(0);
    await finish(watched);
  }, 120_000);

  it("never approved: three passes, then Hand to an editor; the still-needs-work pill is the branch taken; positions never moved", async () => {
    const { watched, page } = await openPage();
    await go(page, `#/e/${ENTRY}`);
    await page.waitForSelector('[data-testid="studio-node"]');
    await drawnEdges(page, EDGES);
    await layoutSettled(page);
    const declared = (await cardPlaces(page)).flow;
    const { runId, run } = await finished(`${BRIEF} ${NEVER}`);
    expect(run.steps.filter((step: { nodeId: string }) => step.nodeId === "write")).toHaveLength(3);
    expect(run.stopReason?.message).toContain("hit 3 passes");
    await openRun(page, runId);
    expect(await page.locator('[data-testid="studio-node"][data-node-id="write"] [data-testid="node-repeat"]').textContent() === "×3", "the writer's card says it ran three times").toBe(true);
    const cards = await mapCards(page);
    expect(cards.editor!.status).toBe("done");
    expect(cards.publish!.status).toBe("not-run");
    expect((await page.locator('[data-testid="edge-label"].taken').allTextContents()).includes("still needs work"), "the still-needs-work pill is drawn taken").toBe(true);
    // The same places before any run and after a run (Aggregated): the layout reads the declaration only.
    expect((await cardPlaces(page)).flow).toEqual(declared);
    expect(await shots(page, "05-never-approved"), "no sideways scroll at 390").toBeLessThanOrEqual(0);
    await finish(watched);
  }, 180_000);
});

/** The resting control count per engine, for the evidence (P14 is lane Q's; this records the state this lane adds). */
function writeCount(engine: string, count: number, counted: readonly string[]): void {
  writeFileSync(evidence(`${engine}-density-after-loop-run.json`), JSON.stringify({ count, counted }, null, 2));
}
