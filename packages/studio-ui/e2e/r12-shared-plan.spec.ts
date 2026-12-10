// Lane STUDIO-R12 (fix round 2): a previewed plan on a line shared by parallel edges, in a real browser. S2-EDIT marks
// a previewed plan per edge (data-plan on the path: added dotted, removed struck); S2-GRAPH-B draws parallel edges
// between one pair of steps as one line that only the first declared edge strokes; the integration fix f9e2944b1 makes
// the drawn path carry the plan of the whole line. Unit proof: src/graph/plan-shared-line.test.ts. Here, in Chromium,
// Firefox and WebKit against the BUILT `omega dev`, scripted tools only (keyless), at 1440 in light and dark:
//   the graph: Check reaches Refund three ways (d when ok is true, e when ok is "maybe", f when ok is "later"), and
//   Close when ok is false. A turn runs with ok true, so it takes d, the edge that strokes the line. Then Edit output
//   and continue on Check, previewed on the map (nothing runs until Fork):
//   A. ok "maybe": the plan adds e (a path with no stroke of its own) and drops d: the drawn line reads added (dotted);
//      d's pill reads removed, e's added, f's nothing;
//   B. ok false: the plan takes no edge of the line: the drawn line reads removed (struck); Close's edge reads added.
// Records and shots go to STUDIO_R12_EVIDENCE (<engine>-shared-plan.json, <engine>-shared-plan-*.png).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import type { L5Workspace } from "./l5-support.js";
import { layoutSettled, loopWorkspace } from "./s2-graph.js";
import { clickStepRow } from "./u2-support.js";
import { drawnEdges, go, startRun, waitCard, waitForRun } from "./u3-map.js";

const ENTRY = "r12-shared-plan";
const EDGES = 7;
const OUT = process.env.STUDIO_R12_EVIDENCE
  ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.omega/program/STUDIO-R12/e2e");
const ENTRIES = `import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowEdge } from "@omega/core";
import { houseModel } from "./house-model.ts";
export const app = createOmega({ providers: [houseModel()], trace: new InMemoryTraceSink() });
const pretend = (name, result) => tool({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true, idempotent: true }, execute: async () => result });
const when = (ok) => ({ path: "output.content.ok", equals: ok });
export const sharedPlan = defineWorkflow({
  id: "${ENTRY}", name: "Three ways to Refund, or Close",
  steps: [inputStep("in", { label: "Ticket" }), toolStep("check", pretend("check", { ok: true }), { label: "Check" }),
    toolStep("refund", pretend("refund", { done: true }), { label: "Refund" }), toolStep("close", pretend("close", { done: true }), { label: "Close" }),
    outputStep("out", { label: "End" })],
  edges: [workflowEdge("in", "check"),
    workflowEdge("check", "refund", { id: "d", kind: "branch", label: "ok", condition: when(true) }),
    workflowEdge("check", "refund", { id: "e", kind: "branch", label: "maybe", condition: when("maybe") }),
    workflowEdge("check", "refund", { id: "f", kind: "branch", label: "later", condition: when("later") }),
    workflowEdge("check", "close", { id: "c", kind: "branch", label: "not ok", condition: when(false) }),
    workflowEdge("refund", "out"), workflowEdge("close", "out")]
});
`;

/** One edge as the page draws it: its path's plan word, stroke and dashes, and its pill's plan word and strike. */
interface EdgeSeen { readonly plan: string | null; readonly stroke: string; readonly dash: number[]; readonly pill: string | null; readonly struck: boolean }

function edgesSeen(page: Page): Promise<Record<string, EdgeSeen>> {
  return page.evaluate(() => Object.fromEntries(["d", "e", "f", "c"].map((id) => {
    const line = document.querySelector<SVGPathElement>(`[data-testid="studio-edge"][data-edge-id="${id}"]`);
    const pill = document.querySelector<HTMLElement>(`[data-testid="edge-label"][data-pill-edge="${id}"]`);
    const style = line === null ? null : getComputedStyle(line);
    return [id, {
      plan: line?.dataset.plan ?? null, stroke: style?.stroke ?? "missing",
      dash: (style?.strokeDasharray.match(/[\d.]+/g) ?? []).map(Number),
      pill: pill === null ? "missing" : pill.dataset.plan ?? null,
      struck: pill !== null && getComputedStyle(pill).textDecorationLine.includes("line-through")
    }];
  })));
}

const CASES = [
  { name: "A", ok: "maybe", says: "adds e, not the line's first edge, and drops d, its first: the drawn line reads added",
    plans: { d: "added", e: null, f: null, c: null }, pills: { d: "removed", e: "added", f: null, c: null }, dash: [2, 4] },
  { name: "B", ok: false, says: "takes no edge of the line: the drawn line reads removed, and Close's edge added",
    plans: { d: "removed", e: null, f: null, c: "added" }, pills: { d: "removed", e: null, f: null, c: "added" }, dash: [8, 4] }
] as const;

describe.each(e2eEngines())("STUDIO-R12: a previewed plan on a line shared by parallel edges in %s (built omega dev; scripted tools)", (engine: EngineName) => {
  let ws: L5Workspace;
  let dev: DevServer;
  let browser: Browser;
  let runId: string;
  const out: Record<string, unknown> = {};

  beforeAll(async () => {
    ws = await loopWorkspace(`r12-shared-${engine}`);
    writeFileSync(path.join(ws.project, "entries", "r12-shared.ts"), ENTRIES);
    const manifestPath = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: unknown[] };
    manifest.entries.push({ id: ENTRY, kind: "workflow", module: "./entries/r12-shared.ts", export: "sharedPlan", label: ENTRY });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    runId = await startRun(dev, "/studio/v1/runs", { entry: ENTRY, input: {} });
    const run = await waitForRun(dev, runId, "succeeded", 60_000);
    const ran = run.steps.map((step: { nodeId: string }) => step.nodeId);
    expect([ran.includes("refund"), ran.includes("close")], "the turn took Refund (ok is true), not Close").toEqual([true, false]);
  }, 180_000);

  afterAll(async () => {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(path.join(OUT, `${engine}-shared-plan.json`), `${JSON.stringify(out, null, 2)}\n`);
    await browser?.close();
    killAllDevServers();
  });

  async function openRun(): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    await go(page, `#/e/${ENTRY}?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "out", "done", 30_000);
    await drawnEdges(page, EDGES);
    await layoutSettled(page);
    return { watched, page };
  }

  for (const item of CASES) {
    it(`${item.name}. Edit output and continue on Check with ok ${JSON.stringify(item.ok)} ${item.says}; light and dark`, async () => {
      const { watched, page } = await openRun();
      const before = await edgesSeen(page);
      out[`${item.name}-before`] = before;
      expect(Object.values(before).map((edge) => edge.plan), "no plan before a preview").toEqual([null, null, null, null]);
      expect(["d", "e", "f"].map((id) => before[id]!.stroke === "none"), "d strokes the line; e and f keep a path with none").toEqual([false, true, true]);

      await clickStepRow(page, runId, "check");
      await page.locator('[data-testid="node-fork-edit"]').click();
      await page.getByRole("button", { name: "View as JSON" }).click();
      await page.waitForSelector('[data-testid="fork-editor"][data-state="ready"]');
      const output = JSON.parse(await page.locator(".cm-content").innerText()) as { content: unknown };
      const content = typeof output.content === "string" ? JSON.stringify({ ...JSON.parse(output.content), ok: item.ok })
        : { ...(output.content as Record<string, unknown>), ok: item.ok };
      await page.locator(".cm-content").click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Backspace");
      await page.keyboard.insertText(JSON.stringify({ ...output, content }, null, 2));
      await page.locator('[data-testid="fork-preview"]').click();
      await page.locator('[data-testid="fork-preview-lines"][data-state="ready"] .fork-line').first().waitFor();
      await expect.poll(async () => (await edgesSeen(page)).d!.plan, { timeout: 10_000 }).toBe(item.plans.d);

      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(150);
        const seen = await edgesSeen(page);
        out[`${item.name}-${theme}`] = seen;
        mkdirSync(OUT, { recursive: true });
        await page.screenshot({ path: path.join(OUT, `${engine}-shared-plan-${item.name}-1440-${theme}.png`), caret: "initial" });
        const ids = ["d", "e", "f", "c"] as const;
        expect(Object.fromEntries(ids.map((id) => [id, seen[id]!.plan])), `${theme}: each path's plan word`).toEqual(item.plans);
        expect(Object.fromEntries(ids.map((id) => [id, seen[id]!.pill])), `${theme}: each pill keeps its own edge's word`).toEqual(item.pills);
        expect([seen.d!.stroke !== "none", seen.d!.dash], `${theme}: the drawn line is stroked, ${item.plans.d}'s dashes`).toEqual([true, item.dash]);
        expect([seen.e!.stroke, seen.f!.stroke], `${theme}: e and f still draw nothing of their own`).toEqual(["none", "none"]);
        expect(seen.d!.struck, `${theme}: d's pill is struck (its edge is dropped)`).toBe(true);
      }
      await page.emulateMedia({ colorScheme: "light" });
      // A preview runs nothing: the entry still has its one turn.
      expect((await dev.api("/studio/v1/runs")).runs, "runs after the preview").toHaveLength(1);
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.elsewhere, "requests that left the machine").toEqual([]);
      expect(watched.violations.filter((line) => !(engine === "webkit" && line.trim() === "style-src-elem inline")), "CSP violations").toEqual([]);
      await watched.context.close();
    }, 150_000);
  }
});
