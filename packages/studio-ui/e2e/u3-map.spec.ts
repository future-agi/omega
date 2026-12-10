// Lane U3, slice S1: the map (STUDIO-10X §6.5, §6.3 scale floor, §3 calm rules 4, 7, 8, 10 and 16, proof P4) in
// Chromium, Firefox and WebKit against the BUILT `omega dev` on a copy of the Studio fixture project. Scripted: the
// fixture's function models are deterministic and keyless (the harness drops every provider credential). Every card,
// edge and pill is read as a person sees it; runs are started and decided through the API and continued with the
// page's own key, so the spec holds whichever layout (run bar or story) holds the map. Evidence shots at 1440 and
// 390, light and dark, go to `.omega/studio-10x/s1-u3/`. What a person's step says, targets at the floor and cut
// labels are u3-map-words.spec.ts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import {
  cardsPastPane, decide, drawnEdges, go, mapCards, mapEdges, mapMoreSides, mapSettled, mapZoom, shootState, showMap, sidewaysScroll, smallestCardText, startRun,
  matches, waitCard, waitForRun
} from "./u3-map.js";

const QUESTION = { question: "Which lane?" };
// The router fixture's edges: input → route, route → fast and → slow (its two pills), fast → final and slow → final.
const ROUTER_EDGES = 5;
const FLOOR = 0.85;
type Checkpoint = { id: string; phase: string; matchedEdgeIds: string[]; completedNodeIds: string[] };
const stepsOf = (run: Record<string, any>) => (run.checkpoints as Checkpoint[]).filter((checkpoint) => checkpoint.phase !== "finished");

describe.each(e2eEngines())("U3 the map in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let capabilities: readonly string[] = [];

  beforeAll(async () => {
    ws = await workspace(`u3-map-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    capabilities = (await dev.api("/studio/v1/info")).capabilities ?? [];
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  async function openPage(width = 1440, height = 900): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    // The page has read its key and shows Home before a test moves it anywhere.
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
    return { watched, page };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.errors, "page errors").toEqual([]);
    expect(watched.elsewhere, "requests that left the machine").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    await watched.context.close();
  }

  const routerRun = (extra: Record<string, unknown> = {}) => startRun(dev, "/studio/v1/runs", { entry: "router", input: QUESTION, ...extra });
  it("before a run every card says what its node is, from the graph: name, kind and line 2; no graph checks, no zoom buttons; " +
    "readable at 1280 × 720 with the panel open", async () => {
    const { watched, page } = await openPage(1280, 720);
    await go(page, "#/e/router");
    await page.waitForSelector('[data-testid="studio-node"]');
    await page.waitForFunction(() => /scale\(/.test(document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? ""));
    const cards = await mapCards(page);
    expect(Object.keys(cards).sort()).toEqual(["fast", "final", "input", "route", "slow"]);
    // A workflow's agent node declares only its agent's id; its model and tools reach the card once the graph says them.
    expect(matches(cards.route, { name: "Route", kind: "Agent", line2: null, word: null, status: "static" }), "the route card's name, kind, line2, word, status").toBe(true);
    expect(matches(cards.fast, { name: "Fast lane", kind: "Decision", word: null }), "the fast card's name, kind, word").toBe(true);
    expect(matches(cards.input, { name: "Input", kind: "Input", line2: "Your input" }), "the input card's name, kind, line2").toBe(true);
    expect(matches(cards.final, { name: "Final", kind: "Output", line2: "The answer" }), "the final card's name, kind, line2").toBe(true);
    expect(Object.values(cards).every((card) => card.word === null && card.time === null)).toBe(true);
    expect(await page.locator('[data-testid="node-issue"]').count(), "graph checks are not drawn on the map").toBe(0);
    expect(await page.locator(".react-flow__controls").count(), "no zoom buttons").toBe(0);
    expect(await page.locator('[data-testid="map-fit"]').count(), "Fit is drawn from the first paint").toBe(1);
    expect(await page.locator('[data-testid="map-fit"][data-moved="true"]').count(), "and says the map is where Fit put it").toBe(0);
    const edges = await drawnEdges(page, ROUTER_EDGES);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="edge-label"]').length === 2);
    expect((await page.locator('[data-testid="edge-label"]').allTextContents()).sort().join("\n") === "route = fast\nroute = slow", "the two condition pills").toBe(true);
    expect(edges.every((edge) => !edge.taken && edge.width === 1 && edge.drawn)).toBe(true);
    const zoom = await mapZoom(page);
    expect(zoom).toBeGreaterThanOrEqual(FLOOR);
    expect(zoom).toBeLessThanOrEqual(1);
    expect(await smallestCardText(page)).toBeGreaterThanOrEqual(11);
    await page.setViewportSize({ width: 1440, height: 900 });
    await shootState(page, engine, "01-before-a-run", undefined, watched.violations);
    await finish(watched);
  }, 90_000);

  it("a finished run puts each step's output on its node, draws taken edges 2 px solid primary and the rest 1 px grey, " +
    "and tints the taken condition's pill; times come only from the server's totals", async () => {
    const runId = await routerRun();
    const run = await waitForRun(dev, runId, "succeeded");
    const { watched, page } = await openPage();
    await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "final", "done");
    const cards = await mapCards(page);
    expect(matches(cards.route, { status: "done", word: "Done", line2: 'route: "fast"' }), "the route card's status, word, line2").toBe(true);
    expect(matches(cards.fast, { status: "done", word: "Done", line2: "→ Final" }), "the fast card's status, word, line2").toBe(true);
    expect(cards.input?.line2 === "Which lane?", "the input card shows the question's words, as Chat does").toBe(true);
    expect(matches(cards.slow, { status: "not-run", word: "Not run", line2: null }), "the slow card's status, word, line2").toBe(true);
    for (const card of Object.values(cards)) expect(/token|\$|run_|workflow_run|agentId/.test(card.text), `${card.id}: no tokens, cost or ids on a card`).toBe(false);
    const last = stepsOf(run).at(-1)!;
    const edges = await drawnEdges(page, ROUTER_EDGES);
    expect(edges.filter((edge) => edge.taken).map((edge) => edge.id).sort()).toEqual([...last.matchedEdgeIds].sort());
    for (const edge of edges) {
      expect(edge.drawn, edge.id).toBe(true);
      expect(edge.width, edge.id).toBe(edge.taken ? 2 : 1);
      if (edge.taken) expect(edge.dash, edge.id).toBe("none");
      expect(edge.running, edge.id).toBe(false);
    }
    await page.waitForSelector('[data-testid="edge-label"].taken');
    expect((await page.locator('[data-testid="edge-label"].taken').allTextContents()).join("\n") === "route = fast", "only the fast pill is drawn taken").toBe(true);
    if (capabilities.includes("run-totals")) {
      // Calm rule 16: a card's time is the server's figure for that step (lane L3's totals), never one worked out here.
      // The page reads the totals after the run view, so a card can say Done a moment before its time arrives: the
      // times are compared once the page has drawn them (read until they agree), never before.
      const totals = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}/totals`);
      const want = Object.fromEntries((totals.steps as Array<{ nodeId: string; agentMs: number | null }>)
        .filter((row) => row.agentMs !== null && cards[row.nodeId] !== undefined)
        .map((row) => [row.nodeId, `${(row.agentMs! / 1000).toFixed(1)} s`]));
      expect(Object.keys(want).length, "the server times at least one card").toBeGreaterThan(0);
      await expect.poll(async () => {
        const shown = await mapCards(page);
        return matches(Object.fromEntries(Object.keys(want).map((id) => [id, shown[id]?.time ?? null])), want);
      }, { timeout: 10_000, message: "each card shows the server's time for its step" }).toBe(true);
    } else {
      expect(Object.values(cards).every((card) => card.time === null), "no server totals: no time on any card").toBe(true);
    }
    await shootState(page, engine, "02-finished", undefined, watched.violations);
    await finish(watched);
  }, 90_000);

  it("while a step runs its card pulses and the edge into it is dashed and moving; both settle when it is done", async () => {
    const { watched, page } = await openPage();
    const runId = await routerRun();
    await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "route", "running", 15_000);
    const running = (await drawnEdges(page, ROUTER_EDGES)).find((edge) => edge.id === "input-route")!;
    expect(running).toMatchObject({ taken: true, running: true, width: 2 });
    expect(running.dash).not.toBe("none");
    expect(running.animation).toBe("map-dash");
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="studio-node"][data-node-id="route"]')!).animationName)).toBe("pulse");
    expect(matches((await mapCards(page)).route, { word: "Running", line2: null }), "the route card's word, line2").toBe(true);
    await waitCard(page, "final", "done");
    await expect.poll(async () => (await mapEdges(page)).some((edge) => edge.running)).toBe(false);
    await finish(watched);
  }, 90_000);

  // On the conversation page (lane U2, STUDIO-10X §12.3) the step strip is gone: the story's step rows are the steps. So
  // "the strip agrees" reads the story here: a node picked is the one row selected, and no strip is drawn to disagree.
  it("selecting an earlier step draws the map as it was then: later steps dimmed to Not run, the edge taken by then " +
    "still taken, and the note names the step; a selected node alone moves nothing; a parallel peer is never dimmed", async () => {
    const runId = await routerRun();
    const run = await waitForRun(dev, runId, "succeeded");
    const steps = stepsOf(run);
    const { watched, page } = await openPage();
    await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "final", "done");
    // A node picked on a finished run is shown where it is: no moment of its own, so the story and the map agree.
    await page.locator('[data-testid="studio-node"][data-node-id="route"]').click();
    await expect.poll(() => page.evaluate(() => new URLSearchParams(location.hash.split("?")[1] ?? "").get("node"))).toBe("route");
    expect(await page.locator('[data-testid="map-note"]').count(), "a node alone never dims the map").toBe(0);
    expect(Object.values(await mapCards(page)).filter((card) => card.dimmed)).toEqual([]);
    // The node opens its step view in the story's column (STUDIO-10X §6.6), which names where it is in the turn, numbered
    // as the map's note numbers it (the same words head both, critique M9).
    await page.waitForSelector('[data-testid="step-view"][data-node-id="route"]');
    expect((await page.locator('[data-testid="step-view-where"]').textContent())?.replace(/ of \d+ \((older|latest)\)/, "") === `Turn 1 · step ${steps.findIndex((checkpoint) => checkpoint.completedNodeIds.includes("route")) + 1} of ${steps.length}`, "the step view names the step picked").toBe(true);
    expect(await page.locator('[data-testid="step-dot"], [data-testid="strip-meta"]').count(), "no step strip beside the story").toBe(0);
    expect(await page.locator('[data-testid="map-fit"][data-moved="true"]').count(), "a click on a card is not a pan: the map is still where Fit put it").toBe(0);

    // Step 2 (Route finished) chosen (a link names it): the map and the note say step 2 of 4.
    const routeStep = steps.findIndex((checkpoint) => checkpoint.completedNodeIds.includes("route"));
    await go(page, `#/e/router?run=${encodeURIComponent(runId)}&step=${routeStep + 1}`);
    await page.waitForSelector('[data-testid="map-note"]');
    const note = page.locator('[data-testid="map-note"]');
    expect(await note.textContent() === `Showing the map at step ${routeStep + 1} of ${steps.length}: later steps are dimmed`, "the note names the step shown").toBe(true);
    expect(await note.getAttribute("role"), "the note is announced").toBe("status");
    expect(await page.locator('[data-testid="step-dot"], [data-testid="strip-meta"]').count(), "the note alone names the step").toBe(0);
    const cards = await mapCards(page);
    for (const id of ["fast", "final"]) {
      expect(matches(cards[id], { dimmed: true, status: "not-run", word: "Not run" }), `${id}: dimmed, status, word`).toBe(true);
      expect(/, not run by the step shown$/.test(cards[id]!.aria ?? ""), `${id}: its name says the step shown did not run it`).toBe(true);
    }
    for (const id of ["input", "route"]) expect(matches(cards[id], { dimmed: false, status: "done", word: "Done" }), `${id}: dimmed, status, word`).toBe(true);
    expect(matches(cards.slow, { dimmed: false, status: "not-run", word: "Not run" }), "the slow card's dimmed, status, word").toBe(true);
    const edges = await drawnEdges(page, ROUTER_EDGES);
    expect(edges.filter((edge) => edge.taken).map((edge) => edge.id).sort()).toEqual(["input-route", "route-fast"]);
    // The edge the run had taken by then stays drawn as taken (route had chosen fast), though fast ran later.
    for (const id of ["input-route", "route-fast"]) expect(edges.find((edge) => edge.id === id), id).toMatchObject({ taken: true, dimmed: false, width: 2, dash: "none" });
    expect(edges.filter((edge) => edge.dimmed).map((edge) => edge.id).sort()).toEqual(["fast-final", "slow-final"]);
    await page.waitForSelector('[data-testid="edge-label"].taken');
    expect((await page.locator('[data-testid="edge-label"].taken').allTextContents()).join("\n") === "route = fast", "only the fast pill is drawn taken").toBe(true);
    expect(await page.locator('[data-testid="edge-label"].dimmed').count(), "a pill fades only with an edge that faded").toBe(0);
    await shootState(page, engine, "03-earlier-step-dimmed", () => page.waitForSelector('[data-testid="map-note"]'), watched.violations);

    // Approval pair: refund and discount ran side by side (both asked in one step); at the step refund finished in,
    // discount stays lit, as it was then: still waiting for its own decision (decided apart, they finish one step apart).
    const pair = await startRun(dev, "/studio/v1/runs", { entry: "approval-pair", input: { order: "A-1" } });
    await decide(dev, pair, "approve", "refund");
    await decide(dev, pair, "approve", "discount");
    const pairRun = await waitForRun(dev, pair, "succeeded");
    const pairSteps = stepsOf(pairRun);
    const refundStep = pairSteps.findIndex((checkpoint) => checkpoint.completedNodeIds.includes("refund") && !checkpoint.completedNodeIds.includes("discount"));
    expect(refundStep, "refund finished one step before discount").toBeGreaterThanOrEqual(0);
    await go(page, `#/e/approval-pair?run=${encodeURIComponent(pair)}&step=${refundStep + 1}`);
    await page.waitForSelector('[data-testid="studio-node"][data-node-id="discount"]');
    await page.waitForSelector('[data-testid="studio-node"][data-node-id="refund"]:not([data-status="static"])');
    await page.waitForSelector('[data-testid="map-note"]');
    const peers = await mapCards(page);
    expect(matches(peers.discount, { dimmed: false, status: "waiting", word: "Waiting for you" }), "the discount card's dimmed, status, word").toBe(true);
    expect(peers.refund).toMatchObject({ dimmed: false, status: "done" });
    for (const id of ["settle", "final"]) expect(peers[id], id).toMatchObject({ dimmed: true, status: "not-run" });
    await finish(watched);
  }, 120_000);

  it("the Route card opens the exact step position in a single-turn conversation", async () => {
    const runId = await routerRun();
    const run = await waitForRun(dev, runId, "succeeded");
    const steps = stepsOf(run);
    const index = steps.findIndex((checkpoint) => checkpoint.completedNodeIds.includes("route"));
    expect(index).toBeGreaterThanOrEqual(0);
    const { watched, page } = await openPage();
    try {
      await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
      await waitCard(page, "final", "done");
      await page.locator('[data-testid="studio-node"][data-node-id="route"]').click();
      await page.locator('[data-testid="step-view"][data-node-id="route"]').waitFor();
      expect(await page.getByTestId("step-view-where").allTextContents()).toEqual([`Turn 1 · step ${index + 1} of ${steps.length}`]);
    } finally {
      await finish(watched);
    }
  }, 90_000);

  it("a step that asks a person says Waiting for you on the map exactly while the conversation waits, then Done", async () => {
    const thread = await dev.api("/studio/v1/threads", { entryId: "support-tools", name: "U3 waiting" });
    const runId = await startRun(dev, `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { note: "Refund please.", file: `u3-${engine}.txt` } });
    const { watched, page } = await openPage();
    await go(page, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "assist", "waiting");
    const shown = await dev.api(`/studio/v1/threads/${encodeURIComponent(thread.id)}`);
    expect(shown.status, "the server's shown status for the conversation").toBe("waiting");
    const cards = await mapCards(page);
    expect(matches(cards.assist, { word: "Waiting for you", status: "waiting" }), "the assist card's word, status").toBe(true);
    expect(Object.values(cards).filter((card) => card.status === "waiting").map((card) => card.id)).toEqual(["assist"]);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="studio-node"][data-node-id="assist"]')!).animationName)).toBe("pulse-slow");
    await shootState(page, engine, "04-waiting-for-you", () => waitCard(page, "assist", "waiting"), watched.violations);
    // Picking a step that finished while the turn waits dims nothing: the map keeps saying what the conversation says.
    await page.locator('[data-testid="studio-node"][data-node-id="input"]').click();
    await expect.poll(() => page.evaluate(() => new URLSearchParams(location.hash.split("?")[1] ?? "").get("node"))).toBe("input");
    expect(matches((await mapCards(page)).assist, { status: "waiting", dimmed: false, word: "Waiting for you" }), "the assist card's status, dimmed, word").toBe(true);
    expect(await page.locator('[data-testid="map-note"]').count()).toBe(0);
    // Back to the turn as a whole.
    await go(page, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    await decide(dev, runId, "approve");
    await waitCard(page, "final", "done");
    expect((await dev.api(`/studio/v1/threads/${encodeURIComponent(thread.id)}`)).status).toBe("idle");
    expect(matches((await mapCards(page)).assist, { word: "Done", status: "done" }), "the assist card's word, status").toBe(true);
    await finish(watched);
  }, 120_000);

  it("a failed step shows its error's first line under its card, never only in a tooltip", async () => {
    const pair = await startRun(dev, "/studio/v1/runs", { entry: "approval-pair", input: { order: "A-2" } });
    await decide(dev, pair, "approve", "refund");
    await decide(dev, pair, "reject", "discount", "Discount is too high");
    const run = await waitForRun(dev, pair, "failed");
    const recorded = (run.steps as Array<{ nodeId: string; status: string; error?: string }>).find((step) => step.status === "failed")!;
    const { watched, page } = await openPage();
    await go(page, `#/e/approval-pair?run=${encodeURIComponent(pair)}`);
    await waitCard(page, recorded.nodeId, "failed");
    const card = (await mapCards(page))[recorded.nodeId]!;
    expect(card.word).toBe("Rejected");
    expect(card.error === recorded.error!.split("\n")[0]!.trim(), "the card shows the recorded error's first line").toBe(true);
    expect((card.error ?? "").includes("Discount is too high"), "the card's error says why").toBe(true);
    await shootState(page, engine, "05-failed", () => waitCard(page, recorded.nodeId, "failed"), watched.violations);
    await finish(watched);
  }, 120_000);

  it("P4: over 50 pause and continue cycles the map never loses an edge, and the paused node says Paused before", async () => {
    const { watched, page } = await openPage();
    await go(page, "#/e/router");
    await page.waitForSelector('[data-testid="studio-node"]');
    const total = (await drawnEdges(page, ROUTER_EDGES)).length;
    expect(total).toBe(ROUTER_EDGES);
    // Every animation frame, the fewest drawn edges seen (the audit's bug: 0 while paused).
    await page.evaluate(() => {
      const state = window as unknown as { __u3Min: number; __u3Stop: boolean };
      state.__u3Min = Number.POSITIVE_INFINITY;
      state.__u3Stop = false;
      const sample = () => {
        const drawn = [...document.querySelectorAll<SVGPathElement>('[data-testid="studio-edge"]')].filter((edge) => (edge.getAttribute("d") ?? "") !== "").length;
        if (document.querySelector('[data-testid="studio-node"]') !== null) state.__u3Min = Math.min(state.__u3Min, drawn);
        if (!state.__u3Stop) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    const order = ["route", "fast", "final"];
    let cycles = 0;
    let shot = false;
    while (cycles < 50) {
      const runId = await routerRun({ breakpoints: { before: order } });
      await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
      for (const nodeId of order) {
        const until = Date.now() + 30_000;
        for (;;) {
          const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
          if (run.status === "paused" && run.pause?.before?.[0] === nodeId) break;
          if (Date.now() > until) throw new Error(`run ${runId} did not pause before ${nodeId}: ${run.status}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await waitCard(page, nodeId, "paused");
        const edges = await mapEdges(page);
        expect(edges.length, `cycle ${cycles}`).toBe(total);
        expect(edges.every((edge) => edge.drawn), `cycle ${cycles}`).toBe(true);
        // The word comes with the run's view of the pause (read again once the run says it moved).
        await expect.poll(async () => (await mapCards(page))[nodeId]!.word === "Paused before", { timeout: 10_000, message: "the paused card says Paused before" }).toBe(true);
        const card = (await mapCards(page))[nodeId]!;
        expect(card.marks.length === 1 && card.marks[0] === "⏸ before", `cycle ${cycles}: the paused card's mark`).toBe(true);
        const marked = Object.values(await mapCards(page)).filter((other) => other.marks.length > 0).map((other) => other.id);
        expect(marked, `cycle ${cycles}: only the paused node carries the mark`).toEqual([nodeId]);
        if (!shot && nodeId === "final") {
          shot = true;
          await shootState(page, engine, "06-paused-before", () => waitCard(page, nodeId, "paused"), watched.violations);
        }
        await page.locator("body").click({ position: { x: 2, y: 2 } });
        await page.keyboard.press("ControlOrMeta+Enter");
        cycles += 1;
      }
      await waitForRun(dev, runId, "succeeded");
    }
    const min = await page.evaluate(() => {
      const state = window as unknown as { __u3Min: number; __u3Stop: boolean };
      state.__u3Stop = true;
      return state.__u3Min;
    });
    expect(cycles).toBeGreaterThanOrEqual(50);
    expect(min, "the fewest edges drawn in any frame over the cycles").toBe(total);
    await finish(watched);
  }, 600_000);

  it("Fit appears only after a real pan or zoom (drag, one wheel notch, pinch) and fits the map back at a readable scale", async () => {
    const runId = await routerRun();
    await waitForRun(dev, runId, "succeeded");
    const { watched, page } = await openPage();
    await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "final", "done");
    const before = await mapSettled(page);
    const transform = () => page.evaluate(() => document.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform);
    const fitBack = async () => {
      await page.locator('[data-testid="map-fit"]').click();
      await page.waitForSelector('[data-testid="map-fit"][data-moved="false"]');
      await expect.poll(transform).toBe(before);
    };
    const pane = (await page.locator(".react-flow__pane").boundingBox())!;
    // A drag pan.
    await page.mouse.move(pane.x + 40, pane.y + pane.height - 40);
    await page.mouse.down();
    await page.mouse.move(pane.x + 160, pane.y + pane.height - 120, { steps: 6 });
    await page.mouse.up();
    await page.waitForSelector('[data-testid="map-fit"][data-moved="true"]');
    await fitBack();
    expect(await mapZoom(page)).toBeGreaterThanOrEqual(FLOOR);
    // A pinch (a trackpad pinch arrives as Control + wheel): it reaches the floor on its first tick.
    expect(await mapZoom(page)).toBe(1);
    await page.mouse.move(pane.x + pane.width / 2, pane.y + 60);
    await page.keyboard.down("Control");
    for (let tick = 0; tick < 6; tick += 1) await page.mouse.wheel(0, 100);
    await page.keyboard.up("Control");
    // Zoom out goes below the floor (the fit itself never does): six notches of 1.15x from 1.
    await expect.poll(() => mapZoom(page)).toBeLessThan(FLOOR);
    expect(await mapZoom(page)).toBeGreaterThanOrEqual(0.4);
    await page.waitForSelector('[data-testid="map-fit"][data-moved="true"]');
    await fitBack();
    // One wheel notch pans the map: that is a move too (the pointer is over the map, not over its controls).
    await page.mouse.move(pane.x + pane.width / 2, pane.y + 60);
    await page.mouse.wheel(0, 100);
    await page.waitForSelector('[data-testid="map-fit"][data-moved="true"]');
    await fitBack();
    await finish(watched);
  }, 90_000);

  it("at 390 px the map opens readable (never below 0.85) and the page never scrolls sideways", async () => {
    const runId = await routerRun();
    await waitForRun(dev, runId, "succeeded");
    const { watched, page } = await openPage(390, 844);
    await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
    await showMap(page);
    await waitCard(page, "final", "done");
    await page.waitForFunction(() => /scale\(/.test(document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? ""));
    expect(await mapZoom(page)).toBeGreaterThanOrEqual(FLOOR);
    expect(await smallestCardText(page)).toBeGreaterThanOrEqual(11);
    expect(await sidewaysScroll(page), "document.documentElement.scrollWidth - innerWidth").toBeLessThanOrEqual(0);
    // A graph wider than the pane at the floor says it continues: a soft fade on each edge a card runs past.
    await mapSettled(page);
    const past = await cardsPastPane(page);
    const sides = await mapMoreSides(page);
    if (past.length > 0) expect(sides.length, `cards past the pane: ${past.join(", ")}`).toBeGreaterThan(0);
    else expect(sides).toEqual([]);
    await finish(watched);
  }, 90_000);
});
