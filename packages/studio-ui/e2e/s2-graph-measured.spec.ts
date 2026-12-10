// Lane S2-GRAPH, fix round 3: the map reserves room from what is drawn (STUDIO-10X §6.5), in Chromium, Firefox and
// WebKit against the BUILT `omega dev`, at 1280 and 390, light and dark. The graphs are the round-3 verdict's overlap
// cases, which Omega core accepts (defineWorkflow validates them as the dev server loads them):
//   A. "Triage with an early exit" (route = spam skips a row down Draft reply's column into Reply, beside tone = ok) and
//      "Two reviewers" (a pass and a fail from each reviewer into Publish and Hold), before a run: every condition pill
//      is on no card and no other pill, no line runs through a card or under another edge's pill, and every pill inside
//      the pane is wholly on top;
//   B. "A failed step in a loop": after a run whose check fails with a 160-character error, the failed card shows two
//      lines of it and Show all; the rows below it start below it (it covers nothing), the appeal loop goes round it, and
//      nothing overlaps; Show all opens the whole error, the card grows and the rows below move down, still with nothing
//      overlapping; Show less puts every card back where it was.
// Overlaps are read from boxes and drawn paths (mapOverlaps), so a card or pill past the pane's edge is checked too; the
// shots pan the map to the failed card. Evidence goes to the lane's .omega/program/S2-GRAPH/shots (measured-*).

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import type { L5Workspace } from "./l5-support.js";
import { cardPlaces, evidence, layoutSettled, loopWorkspace, mapOverlaps, type MapOverlaps } from "./s2-graph.js";
import { drawnEdges, go, panIntoView, showMap, startRun, waitCard, waitForRun } from "./u3-map.js";

const ENTRIES = `import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowEdge, workflowLoopEdge } from "@omega/core";
import { houseModel } from "./house-model.ts";
export const app = createOmega({ providers: [houseModel()], trace: new InMemoryTraceSink() });
const pretend = (name, content = { ok: true, route: "escalate", found: "yes", tone: "ok" }) => tool({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true, idempotent: true }, execute: async () => content });
const failing = (name) => tool({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true, idempotent: true }, execute: async () => { throw new Error("The refund policy service answered 503 Service Unavailable after three retries, so order A-1001 could not be checked against policy 2026-10 for region EU-West"); } });
const on = (label, path, equals) => ({ kind: "branch", label, condition: { path, equals } });
export const triageSkip = defineWorkflow({
  id: "measured-triage-skip", name: "Triage with an early exit",
  steps: [inputStep("in", { label: "Ticket" }), toolStep("triage", pretend("triage"), { label: "Triage" }), toolStep("lookup", pretend("lookup_order"), { label: "Look up order" }), toolStep("draft", pretend("draft_reply"), { label: "Draft reply" }), outputStep("reply", { label: "Reply" })],
  edges: [workflowEdge("in", "triage"), workflowEdge("triage", "lookup"), workflowEdge("triage", "draft"), workflowEdge("triage", "reply", on("route = spam", "output.content.route", "spam")),
    workflowEdge("draft", "reply", on("tone = ok", "output.content.tone", "ok")), workflowEdge("lookup", "reply", on("found = yes", "output.content.found", "yes"))]
});
export const twoReviewers = defineWorkflow({
  id: "measured-two-reviewers", name: "Two reviewers",
  steps: [inputStep("in", { label: "Brief" }), toolStep("write", pretend("write"), { label: "Write" }), toolStep("legal", pretend("legal"), { label: "Legal review" }), toolStep("brand", pretend("brand"), { label: "Brand review" }), toolStep("publish", pretend("publish"), { label: "Publish" }), toolStep("hold", pretend("hold"), { label: "Hold" }), outputStep("out", { label: "Result" })],
  edges: [workflowEdge("in", "write"), workflowEdge("write", "legal"), workflowEdge("write", "brand"), workflowEdge("legal", "publish", on("legal = ok", "output.content.ok", true)), workflowEdge("brand", "publish", on("brand = ok", "output.content.ok", true)),
    workflowEdge("legal", "hold", { kind: "fallback", label: "legal = no" }), workflowEdge("brand", "hold", { kind: "fallback", label: "brand = no" }), workflowEdge("publish", "out"), workflowEdge("hold", "out")]
});
export const failedLong = defineWorkflow({
  id: "measured-failed-long", name: "A failed step in a loop",
  steps: [inputStep("in", { label: "Order" }), toolStep("plan", pretend("plan"), { label: "Plan the check" }), toolStep("check", failing("check_policy"), { label: "Check the order against the refund policy for this region" }), toolStep("notify", pretend("notify"), { label: "Tell the customer we are still checking" }),
    toolStep("refund", pretend("refund"), { label: "Refund" }), toolStep("deny", pretend("deny"), { label: "Deny" }), toolStep("wait", pretend("wait"), { label: "Wait" }), outputStep("out", { label: "Result" })],
  edges: [workflowEdge("in", "plan"), workflowEdge("plan", "check"), workflowEdge("plan", "notify"), workflowEdge("check", "refund", on("policy = allows refund", "output.content.route", "allow")), workflowEdge("check", "deny", { kind: "fallback", label: "policy = denies" }),
    workflowEdge("notify", "wait", on("channel = email", "output.content.route", "email")), workflowEdge("notify", "out", { kind: "fallback", label: "channel = none" }),
    workflowLoopEdge("deny", "plan", { id: "appeal", label: "customer appeals", until: { path: "output.content.ok", equals: true }, maxPasses: 2 }),
    workflowEdge("refund", "out"), workflowEdge("deny", "out", { kind: "fallback" }), workflowEdge("wait", "out")]
});
const named = (id, label) => toolStep(id, pretend(id), { label });
export const borderline = defineWorkflow({
  id: "measured-borderline", name: "Names on the edge of one line",
  steps: [inputStep("in", { label: "Order" }), named("a", "Check the refund policy"), named("b", "Check the refund policy now"), named("c", "Look up the customer's order"),
    named("d", "Tell the customer it is done"), named("e", "Write the reply in their tone"), named("f", "Send it"), outputStep("out", { label: "Result" })],
  edges: [workflowEdge("in", "a"), workflowEdge("in", "b"), workflowEdge("a", "c"), workflowEdge("b", "d", on("found = yes", "output.content.found", "yes")),
    workflowEdge("c", "e"), workflowEdge("d", "e"), workflowEdge("e", "f"), workflowEdge("f", "out")]
});
`;

const GRAPHS = [
  { entry: "measured-triage-skip", exportName: "triageSkip", edges: 6, pills: ["found = yes", "route = spam", "tone = ok"] },
  { entry: "measured-two-reviewers", exportName: "twoReviewers", edges: 9, pills: ["brand = no", "brand = ok", "legal = no", "legal = ok"] },
  { entry: "measured-failed-long", exportName: "failedLong", edges: 11, pills: ["channel = email", "channel = none", "customer appeals · max 2", "policy = allows refund", "policy = denies"] },
  { entry: "measured-borderline", exportName: "borderline", edges: 8, pills: ["found = yes"] }
] as const;
const SIZES = [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const;
const THEMES = ["light", "dark"] as const;

/** Nothing overlaps: every list empty, and every pill inside the pane wholly on top. */
function expectClean(seen: MapOverlaps, what: string): void {
  expect({ cardOnCard: seen.cardOnCard, pillOnCard: seen.pillOnCard, pillOnPill: seen.pillOnPill, lineThroughCard: seen.lineThroughCard, lineUnderPill: seen.lineUnderPill, coveredInPane: seen.coveredInPane }, what)
    .toEqual({ cardOnCard: [], pillOnCard: [], pillOnPill: [], lineThroughCard: [], lineUnderPill: [], coveredInPane: [] });
}

/** Each card's box on screen, by id. */
const cardBoxes = async (page: Page) => Object.fromEntries((await cardPlaces(page)).screen.map((card) => [card.id, card]));

describe.each(e2eEngines())("S2-GRAPH the map reserves room from what is drawn, in %s (built omega dev)", (engine: EngineName) => {
  let ws: L5Workspace;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await loopWorkspace(`s2-graph-measured-${engine}`);
    writeFileSync(path.join(ws.project, "entries", "measured-graphs.ts"), ENTRIES);
    const manifestPath = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: unknown[] };
    for (const graph of GRAPHS) manifest.entries.push({ id: graph.entry, kind: "workflow", module: "./entries/measured-graphs.ts", export: graph.exportName, label: graph.entry });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  async function open(size: { width: number; height: number }, hash: string, edges: number, settle?: (page: Page) => Promise<void>): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: size });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    await go(page, hash);
    await showMap(page);
    if (settle !== undefined) await settle(page);
    await drawnEdges(page, edges, 30_000);
    await layoutSettled(page);
    return { watched, page };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.errors, "page errors").toEqual([]);
    expect(watched.elsewhere, "requests that left the machine").toEqual([]);
    expect(watched.violations.filter((item) => !(engine === "webkit" && item.trim() === "style-src-elem inline")), "CSP violations").toEqual([]);
    await watched.context.close();
  }

  /** Reads the overlaps and shoots the page in both themes; returns the light reading. */
  async function record(page: Page, name: string): Promise<MapOverlaps> {
    const out: Record<string, MapOverlaps> = {};
    for (const theme of THEMES) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(150);
      out[theme] = await mapOverlaps(page);
      await page.screenshot({ path: evidence(`measured-${engine}-${name}-${theme}.png`), caret: "initial" });
    }
    writeFileSync(evidence(`measured-${engine}-${name}.json`), JSON.stringify(out, null, 2));
    expectClean(out.dark!, `${name}, dark`);
    return out.light!;
  }

  it("C. names on the edge of one line: every card where it was before the run, after a run that only adds status lines", async () => {
    const { watched, page } = await open(SIZES[0], "#/e/measured-borderline", 8);
    const declared = await cardPlaces(page);
    await page.screenshot({ path: evidence(`measured-${engine}-borderline-before-1280-light.png`), caret: "initial" });
    const runId = await startRun(dev, "/studio/v1/runs", { entry: "measured-borderline", input: { order: "A-1001" } });
    await waitForRun(dev, runId, "succeeded", 60_000);
    await go(page, `#/e/measured-borderline?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "out", "done", 30_000);
    await layoutSettled(page);
    const after = await cardPlaces(page);
    await page.screenshot({ path: evidence(`measured-${engine}-borderline-after-1280-light.png`), caret: "initial" });
    writeFileSync(evidence(`measured-${engine}-borderline.json`), JSON.stringify({ declared, after }, null, 2));
    // Each card's name wraps the same way before and after (the icon column is kept), so its height and place hold.
    const heights = (places: typeof declared) => Object.fromEntries(places.screen.map((card) => [card.id, Math.round(card.height * 10) / 10]));
    expect(after.flow, "every card where it was").toEqual(declared.flow);
    const [before, ran] = [heights(declared), heights(after)];
    for (const id of Object.keys(before)) expect(ran[id]! - before[id]!, `${id} grew only by its status line`).toBeLessThanOrEqual(20 * 0.85 + 2);
    expectClean(await mapOverlaps(page), "borderline after a run");
    await finish(watched);
  }, 180_000);

  for (const size of SIZES) {
    it(`A. the verdict's two pill-on-pill graphs before a run at ${size.width}: every pill clear, no line through a card or under a pill`, async () => {
      for (const graph of GRAPHS.slice(0, 2)) {
        const { watched, page } = await open(size, `#/e/${graph.entry}`, graph.edges);
        const seen = await record(page, `${graph.entry}-before-${size.width}`);
        expect(same(seen.pills.map((pill) => pill.text).sort(), [...graph.pills]), "the condition pills drawn").toBe(true);
        expectClean(seen, `${graph.entry} at ${size.width}`);
        // At 1280 the whole graph is in the pane, so every pill was also read as on top (elementFromPoint).
        if (size.width === 1280) expect(seen.pills.filter((pill) => !pill.inPane).map((pill) => pill.edge), "every pill inside the pane").toEqual([]);
        await finish(watched);
      }
    }, 180_000);

    it(`B. a failed step with a long error at ${size.width}: its row grows, the rows below move down, Show all and Show less`, async () => {
      const runId = await startRun(dev, "/studio/v1/runs", { entry: "measured-failed-long", input: { order: "A-1001" } });
      await waitForRun(dev, runId, "failed", 60_000);
      const { watched, page } = await open(size, `#/e/measured-failed-long?run=${encodeURIComponent(runId)}`, 11, (p) => waitCard(p, "check", "failed", 30_000));
      const check = page.locator('[data-testid="studio-node"][data-node-id="check"]');
      await panIntoView(page, check);
      await page.waitForTimeout(250);
      const rest = await record(page, `failed-long-after-${size.width}`);
      expect(same(rest.pills.map((pill) => pill.text).sort(), [...GRAPHS[2].pills]), "the condition pills drawn").toBe(true);
      expectClean(rest, `failed-long at ${size.width}`);
      // Two lines of the error and Show all, a target at least 24 × 24 on screen at the map's scale (calm rule 10); every
      // card in a later row starts below the failed card.
      await expect.poll(async () => (await check.locator('[data-testid="node-error-more"]').textContent()) === "Show all", { message: "the failed card offers Show all" }).toBe(true);
      const target = await check.locator('[data-testid="node-error-more"]').boundingBox();
      expect(target !== null && target.width >= 24 && target.height >= 24, `Show all is ${target?.width} x ${target?.height} on screen`).toBe(true);
      const closed = await cardBoxes(page);
      const failed = closed.check!;
      const below = Object.values(closed).filter((card) => card.id !== "check" && card.y > failed.y + 1);
      expect(below.length, "rows below the failed card").toBeGreaterThan(0);
      expect(below.filter((card) => card.y < failed.y + failed.height), "cards the failed card covers").toEqual([]);
      const flowClosed = (await cardPlaces(page)).flow;
      // Show all: the whole error, the card grows, the rows below move down, nothing overlaps.
      const layoutClosed = await page.locator('[data-testid="canvas"]').getAttribute("data-layout");
      await check.locator('[data-testid="node-error-more"]').click();
      await expect.poll(() => page.locator('[data-testid="canvas"]').getAttribute("data-layout"), { timeout: 10_000 }).not.toBe(layoutClosed);
      await layoutSettled(page);
      await panIntoView(page, check);
      await page.waitForTimeout(250);
      expect(await check.locator('[data-testid="node-error-more"]').getAttribute("aria-expanded")).toBe("true");
      expect((await check.locator('[data-testid="node-error-line"]').textContent() ?? "").includes("for region EU-West"), "the opened error shows its end").toBe(true);
      const opened = await cardBoxes(page);
      expect(opened.check!.height, "the failed card grew").toBeGreaterThan(failed.height + 10);
      expect(Object.values(opened).filter((card) => card.id !== "check" && card.y > opened.check!.y + 1 && card.y < opened.check!.y + opened.check!.height),
        "cards the opened card covers").toEqual([]);
      expectClean(await record(page, `failed-long-opened-${size.width}`), `failed-long opened at ${size.width}`);
      // Show less: every card back where it was.
      await check.locator('[data-testid="node-error-more"]').click();
      await expect.poll(() => page.locator('[data-testid="canvas"]').getAttribute("data-layout"), { timeout: 10_000 }).toBe(layoutClosed);
      await layoutSettled(page);
      expect((await cardPlaces(page)).flow, "Show less puts every card back").toEqual(flowClosed);
      await finish(watched);
    }, 180_000);
  }
});
