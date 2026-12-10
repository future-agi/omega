// Lane S2-GRAPH, fix rounds 1 and 2: every pill on the map, a loop's and a forward edge's condition alike, is wholly
// visible, in Chromium, Firefox and WebKit against the BUILT `omega dev`, light and dark. Graphs core accepts are added
// to a copy of the samples project: round 1's (a self loop beside a sibling; two loops back to one writer) and round 2's
// (a router whose middle branch loops back, with and without an input and a branch that goes on; a ReAct agent with two
// tools; loop labels in CJK and in long capitals); the real Draft and review sample is read the same way, before and
// after a run. For each pill, read off the DOM as a person sees it: what is on top at a 9 x 3 grid of points inside it
// (the pill itself, everywhere), the cards it overlaps (none), the edges whose drawn path passes inside it (no other
// edge under a loop pill; no loop under a condition pill, whose branch siblings may share its junction), whether its
// words are cut (never, in these graphs), and whether a loop pill's ceiling is whole. Shots at 1440 and 390.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName } from "./harness.js";
import type { L5Workspace } from "./l5-support.js";
import { evidence, layoutSettled, loopWorkspace, pillReport, type PillSeen } from "./s2-graph.js";
import { drawnEdges, go, startRun, waitCard, waitForRun } from "./u3-map.js";

const ENTRIES = `import { decisionStep, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge, workflowLoopEdge } from "@omega/core";
const pretend = (name) => tool({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true, idempotent: true }, execute: async () => ({ ready: true, ok: true, route: "none" }) });
const until = { path: "output.content.ok", equals: true };
const branch = (label, path, equals) => ({ kind: "branch", label, condition: { path, equals } });
export const selfLoop = defineWorkflow({
  id: "pills-self", name: "Self loop beside a sibling",
  steps: [inputStep("in", { label: "Job" }), toolStep("notify", pretend("notify_team"), { label: "Notify the team" }), toolStep("poll", pretend("poll_job"), { label: "Poll the job" }), outputStep("out", { label: "Result" })],
  edges: [workflowEdge("in", "notify"), workflowEdge("in", "poll"),
    workflowLoopEdge("poll", "poll", { id: "again", label: "not ready", until: { path: "output.content.ready", equals: true }, maxPasses: 5 }),
    workflowEdge("poll", "out", { kind: "fallback" }), workflowEdge("notify", "out")]
});
export const twoLoops = defineWorkflow({
  id: "pills-two", name: "Two loops back to one writer",
  steps: [inputStep("in", { label: "Brief" }), toolStep("write", pretend("write_draft"), { label: "Write" }), toolStep("check", pretend("lint_draft"), { label: "Lint" }), toolStep("review", pretend("review_draft"), { label: "Review" }), outputStep("out", { label: "Result" })],
  edges: [workflowEdge("in", "write"), workflowEdge("write", "check"),
    workflowLoopEdge("check", "write", { id: "lint", label: "fails lint", until, maxPasses: 3 }),
    workflowEdge("check", "review", { kind: "fallback" }),
    workflowLoopEdge("review", "write", { id: "rework", label: "needs work", until, maxPasses: 3 }),
    workflowEdge("review", "out", { kind: "fallback" })]
});
export const router = defineWorkflow({
  id: "pills-router", name: "Router with a loop from the middle",
  steps: [inputStep("in", { label: "Ticket" }), decisionStep("route", { label: "Route" }), toolStep("a", pretend("refund"), { label: "Refund" }), toolStep("b", pretend("escalate"), { label: "Escalate" }), toolStep("c", pretend("answer"), { label: "Answer" }), outputStep("out", { label: "Result" })],
  edges: [workflowEdge("in", "route"),
    workflowEdge("route", "a", branch("route = refund", "output.content.route", "refund")),
    workflowEdge("route", "b", branch("route = escalate", "output.content.route", "escalate")),
    workflowEdge("route", "c", { kind: "fallback", label: "route = answer" }),
    workflowLoopEdge("b", "route", { id: "more-info", label: "needs more info", until, maxPasses: 3 }),
    workflowEdge("a", "out"), workflowEdge("b", "out", { kind: "fallback" }), workflowEdge("c", "out")]
});
export const router3 = defineWorkflow({
  id: "pills-router3", name: "Router, middle branch loops, refund goes on",
  steps: [decisionStep("route", { label: "Route" }), toolStep("a", pretend("refund"), { label: "Refund" }), toolStep("b", pretend("escalate"), { label: "Escalate" }), toolStep("c", pretend("answer"), { label: "Answer" }), toolStep("done", pretend("close"), { label: "Close" })],
  edges: [
    workflowEdge("route", "a", branch("route = refund", "output.content.route", "refund")),
    workflowEdge("route", "b", branch("route = escalate", "output.content.route", "escalate")),
    workflowEdge("route", "c", { kind: "fallback", label: "route = answer" }),
    workflowEdge("a", "done", branch("ok = yes", "output.content.ok", true)),
    workflowLoopEdge("b", "route", { id: "again", label: "try again", until, maxPasses: 3 })]
});
export const reactTwo = defineWorkflow({
  id: "pills-react-two", name: "Agent with two tools",
  steps: [inputStep("start", { label: "Question" }), toolStep("agent", pretend("plan_next"), { label: "Agent" }), toolStep("search", pretend("web_search"), { label: "Search" }), toolStep("calc", pretend("calculator"), { label: "Calculate" }), outputStep("end", { label: "Answer" })],
  edges: [workflowEdge("start", "agent"),
    workflowEdge("agent", "search", branch("search", "output.content.route", "search")),
    workflowEdge("agent", "calc", branch("calculate", "output.content.route", "calc")),
    workflowEdge("agent", "end", { kind: "fallback", label: "done" }),
    workflowLoopEdge("calc", "agent", { id: "calc-back", label: "results", until, maxPasses: 8 }),
    workflowEdge("search", "end"), workflowEdge("calc", "end", { kind: "fallback" })]
});
const chain = (id, name, loop) => defineWorkflow({
  id, name,
  steps: [inputStep("in", { label: "Brief" }), toolStep("write", pretend("write_draft"), { label: "Write" }), toolStep("check", pretend("check_draft"), { label: "Check" }), outputStep("out", { label: "Result" })],
  edges: [workflowEdge("in", "write"), workflowEdge("write", "check"), workflowLoopEdge("check", "write", { id: "again", ...loop }), workflowEdge("check", "out", { kind: "fallback" })]
});
export const cjk = chain("pills-cjk", "CJK loop label", { label: "\\u9700\\u8981\\u4fee\\u6539", until, maxPasses: 3 });
export const upperLong = chain("pills-upper-long", "Long capitals loop label", { label: "RETRY ON HTTP 5XX", until, maxPasses: 3 });
`;

/** Each graph: its entry and export, how many edges it draws, its loop pills (edge and text) and its condition pills' texts. */
const CASES = [
  { entry: "pills-self", exportName: "selfLoop", edges: 5, loops: [{ edge: "again", text: "not ready · max 5" }], conditions: [] },
  { entry: "pills-two", exportName: "twoLoops", edges: 6, loops: [{ edge: "lint", text: "fails lint · max 3" }, { edge: "rework", text: "needs work · max 3" }], conditions: [] },
  { entry: "pills-router", exportName: "router", edges: 8, loops: [{ edge: "more-info", text: "needs more info · max 3" }], conditions: ["route = answer", "route = escalate", "route = refund"] },
  { entry: "pills-router3", exportName: "router3", edges: 5, loops: [{ edge: "again", text: "try again · max 3" }], conditions: ["ok = yes", "route = answer", "route = escalate", "route = refund"] },
  { entry: "pills-react-two", exportName: "reactTwo", edges: 7, loops: [{ edge: "calc-back", text: "results · max 8" }], conditions: ["calculate", "done", "search"] },
  { entry: "pills-cjk", exportName: "cjk", edges: 4, loops: [{ edge: "again", text: "需要修改 · max 3" }], conditions: [] },
  { entry: "pills-upper-long", exportName: "upperLong", edges: 4, loops: [{ edge: "again", text: "RETRY ON HTTP 5… · max 3" }], conditions: [] },
  { entry: "draft-review", exportName: undefined, edges: 9, loops: [{ edge: "revise", text: "needs work · max 3" }], conditions: ["approved", "once the loop ends", "still needs work"] }
] as const;

/** Every pill read as a person sees it, and what the checks below expect of it. */
function expectWhole(report: readonly PillSeen[], label: string): void {
  const loopIds = new Set(report.filter((pill) => pill.loop).map((pill) => pill.edge));
  expect(report.map((pill) => ({ edge: pill.edge, onCards: pill.onCards, visible: pill.visible, coveredBy: pill.coveredBy, cut: pill.cut })), `every pill whole (${label})`)
    .toEqual(report.map((pill) => ({ edge: pill.edge, onCards: [], visible: 1, coveredBy: [], cut: false })));
  // No other edge under a loop pill; no loop under a condition pill (a branch's siblings may share its junction).
  expect(report.map((pill) => ({ edge: pill.edge, under: pill.loop ? pill.linesUnder : pill.linesUnder.filter((id) => loopIds.has(id)) })), `lines under pills (${label})`)
    .toEqual(report.map((pill) => ({ edge: pill.edge, under: [] })));
  expect(report.filter((pill) => pill.loop).map((pill) => ({ edge: pill.edge, ceilingWhole: pill.ceilingWhole })), `loop ceilings whole (${label})`)
    .toEqual(report.filter((pill) => pill.loop).map((pill) => ({ edge: pill.edge, ceilingWhole: true })));
}

describe.each(e2eEngines())("S2-GRAPH every pill on the map in %s (built omega dev)", (engine: EngineName) => {
  let ws: L5Workspace;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await loopWorkspace(`s2-graph-pills-${engine}`);
    writeFileSync(path.join(ws.project, "entries", "pill-graphs.ts"), ENTRIES);
    const manifestPath = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: unknown[] };
    for (const graph of CASES) {
      if (graph.exportName !== undefined) manifest.entries.push({ id: graph.entry, kind: "workflow", module: "./entries/pill-graphs.ts", export: graph.exportName, label: graph.entry });
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  async function open(page: Page, hash: string, edges: number): Promise<void> {
    await go(page, hash);
    await page.waitForSelector('[data-testid="studio-node"]');
    await drawnEdges(page, edges, 30_000);
    await layoutSettled(page);
  }

  for (const graph of CASES) {
    it(`${graph.entry} before a run: every pill whole, on no card, under no loop, light and dark`, async () => {
      const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="entries-home"]');
      await open(page, `#/e/${graph.entry}`, graph.edges);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(150);
        const report = await pillReport(page);
        writeFileSync(evidence(`${engine}-pills-${graph.entry}-1440-${theme}.json`), JSON.stringify(report, null, 2));
        await page.screenshot({ path: evidence(`${engine}-pills-${graph.entry}-1440-${theme}.png`), caret: "initial" });
        const byEdge = (a: { edge: string }, b: { edge: string }) => a.edge.localeCompare(b.edge);
        expect(same(report.filter((pill) => pill.loop).map((pill) => ({ edge: pill.edge, text: pill.text })).sort(byEdge), [...graph.loops].sort(byEdge)), "the loop pills drawn").toBe(true);
        expect(same(report.filter((pill) => !pill.loop).map((pill) => pill.text).sort(), [...graph.conditions]), "the condition pills drawn").toBe(true);
        expectWhole(report, theme);
      }
      // Evidence at phone width (the map scrolls inside its pane there; the 1440 checks above are the proof).
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(150);
        await page.screenshot({ path: evidence(`${engine}-pills-${graph.entry}-390-${theme}.png`), caret: "initial" });
      }
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.elsewhere, "requests that left the machine").toEqual([]);
      expect(watched.violations.filter((item) => !(engine === "webkit" && item.trim() === "style-src-elem inline")), "CSP violations").toEqual([]);
      await watched.context.close();
    }, 120_000);
  }

  it("draft-review after a run approved at pass 2: every pill whole, the taken loop pill's ceiling too, light and dark", async () => {
    const runId = await startRun(dev, "/studio/v1/runs", { entry: "draft-review", input: { brief: "Announce Saturday opening hours for Acme" } });
    await waitForRun(dev, runId, "succeeded", 60_000);
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    await open(page, `#/e/draft-review?run=${encodeURIComponent(runId)}`, 9);
    await waitCard(page, "final", "done", 30_000);
    await layoutSettled(page);
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(150);
      const report = await pillReport(page);
      writeFileSync(evidence(`${engine}-pills-draft-review-after-1440-${theme}.json`), JSON.stringify(report, null, 2));
      await page.screenshot({ path: evidence(`${engine}-pills-draft-review-after-1440-${theme}.png`), caret: "initial" });
      expect(report.find((pill) => pill.edge === "revise")?.text === "needs work · max 3", "the loop pill is drawn").toBe(true);
      expectWhole(report, `after a run, ${theme}`);
    }
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 120_000);
});
