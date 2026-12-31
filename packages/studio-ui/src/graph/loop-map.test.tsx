// Loops on the map in a run (STUDIO-10X §6.5, lane S2-GRAPH): the path taken stays drawn through a loop's reset (core
// clears the body's marks and matched edges when it goes round), a step that ran twice reads ×2 with the sum of its two
// times (Aggregated) or lists both runs with their passes (Expanded), a running step in the loop says its pass, only
// the loop edge runs into the writer on pass 2, and the toggle is one control. The declared graph before any run
// shows the loop's pill with its ceiling.

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { cardLook } from "./card-look.js";
import { edgeClass, roundedPath } from "./EdgeLine.js";
import { flowEdges, flowNodes } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { mapMoment } from "./map-moment.js";
import { mapOverlay } from "./map-overlay.js";
import { hasRepeats, MapModeToggle } from "./MapModeToggle.js";
import { NodeCardBody } from "./NodeCardBody.js";
import { expandedHeight, nodeRunsByNode, RUN_ROW_HEIGHT, runningPass } from "./node-runs.js";
import { kindWord } from "./node-words.js";
import type { RunModel } from "../run/run-model.js";
import { gedge, gnode, graphDoc, step } from "./map-test-runs.js";
import { approvedAtPass2, DRAFT_REVIEW, LOOP_EDGE, LOOP_TOTALS, writingPass2 } from "./loop-test-runs.js";

const none: { step: number | undefined; nodeId: string | undefined } = { step: undefined, nodeId: undefined };
const nodesOf = (mode: "aggregated" | "expanded", selection = none, run: RunModel | undefined = approvedAtPass2()) => {
  const overlay = mapOverlay({ run, graph: DRAFT_REVIEW, selection, totals: LOOP_TOTALS });
  return Object.fromEntries(flowNodes(DRAFT_REVIEW, layoutGraph(DRAFT_REVIEW), overlay, () => undefined, mode).map((node) => [node.id, node.data]));
};
const html = (data: Parameters<typeof cardLook>[0]) => renderToStaticMarkup(<NodeCardBody card={cardLook(data)} />);

describe("the map's loops in a run", () => {
  it("before any run: the loop edge is a back edge with its pill and ceiling, and nothing says ×N", () => {
    const overlay = mapOverlay({ run: undefined, graph: DRAFT_REVIEW, selection: none });
    const layout = layoutGraph(DRAFT_REVIEW);
    const edges = Object.fromEntries(flowEdges(DRAFT_REVIEW, overlay, layout).map((edge) => [edge.id, edge.data!]));
    expect(edges[LOOP_EDGE]!.route?.kind).toBe("side");
    expect(edges[LOOP_EDGE]!.text?.short).toBe("needs work · max 3");
    expect(edges["approved-publish"]!.text?.short).toBe("approved");
    expect(edges["approved-editor"]!.fallback).toBe(true);
    expect(edgeClass(edges[LOOP_EDGE])).toBe("edge-line back");
    expect(hasRepeats(overlay.repeats)).toBe(false);
    const declared = mapOverlay({ run: undefined, graph: DRAFT_REVIEW, selection: none });
    for (const node of flowNodes(DRAFT_REVIEW, layout, declared, () => undefined, "expanded")) expect(html(node.data)).not.toContain("×");
  });

  it("after the loop went round once: every edge of the path taken, the loop edge included, through the reset", () => {
    const moment = mapMoment(approvedAtPass2(), DRAFT_REVIEW, none);
    expect([...moment.taken].sort()).toEqual(["approved-publish", "brief-write", "publish-final", "review-verdict", "verdict-approved", LOOP_EDGE, "write-review"].sort());
    expect(moment.taken.has("approved-editor")).toBe(false);
  });

  it("at the step where the loop went round, the body's steps read as they ran (Done), not Not run, and nothing is dimmed back", () => {
    // Strip step 4 (index 3) is the checkpoint right after the loop-back: core has cleared write, review and verdict.
    const moment = mapMoment(approvedAtPass2(), DRAFT_REVIEW, { step: 3, nodeId: undefined });
    expect(moment.statuses).toMatchObject({ brief: "done", write: "done", review: "done", verdict: "done" });
    expect(moment.taken.has("write-review")).toBe(true);
    expect(moment.taken.has(LOOP_EDGE)).toBe(true);
    expect([...moment.dimmed].sort()).toEqual(["approved", "final", "publish"]);
    expect(moment.records.get("write")?.occurrence).toBe(1);
  });

  it("Aggregated: a step that ran twice says ×2, its time is the sum of its two runs, its line 2 is its latest output", () => {
    const write = nodesOf("aggregated").write!;
    expect(write.facts?.runs?.count).toBe(2);
    const markup = html(write);
    expect(markup).toContain("×2");
    expect(markup).toContain('title="Ran 2 times"');
    expect(markup).toContain("2.1 s");
    expect(markup).toContain("Draft v2");
    expect(markup).not.toContain("data-testid=\"node-runs\"");
    // A step that ran once has no ×.
    expect(html(nodesOf("aggregated").publish!)).not.toContain("×");
  });

  it("Expanded: the card lists each run in order with its pass, its output and its own time", () => {
    const write = nodesOf("expanded").write!;
    expect(write.expanded).toBe(true);
    const look = cardLook(write);
    expect(look.runs?.map((run) => [run.label, run.line?.short, run.time])).toEqual([
      ["Pass 1 of 2", "Draft v1: We now open on weekends.", "1.2 s"],
      ["Pass 2 of 2", "Draft v2: Open Saturdays and Sundays, 10 to 4.", "0.9 s"]
    ]);
    expect(html(write)).toContain('data-testid="node-runs"');
    // A step that ran once is not expanded.
    expect(nodesOf("expanded").publish!.expanded).toBeUndefined();
    // Its slot holds both rows; scrubbing to pass 1 keeps the slot (counted over the whole turn).
    expect(expandedHeight(76, 2)).toBe(76 + 2 * RUN_ROW_HEIGHT + 8);
    expect(mapOverlay({ run: approvedAtPass2(), graph: DRAFT_REVIEW, selection: { step: 1, nodeId: undefined } }).repeats?.get("write")).toBe(2);
    expect(nodesOf("expanded", { step: 1, nodeId: undefined }).write!.facts?.runs).toBeUndefined();
  });

  it("counts the passes that ran, not the most the loop may take, and names no number of them while the turn goes on", () => {
    const labels = (run: RunModel, step?: number) => mapOverlay({ run, graph: DRAFT_REVIEW, selection: { step, nodeId: undefined } }).cards?.get("write")?.runs?.runs.map((item) => item.label);
    expect(labels(approvedAtPass2())).toEqual(["Pass 1 of 2", "Pass 2 of 2"]);
    expect(labels({ ...approvedAtPass2(), status: "running" })).toEqual(["Pass 1", "Pass 2"]);
    // A loop inside a loop: its passes begin anew with each round of the outer one.
    const steps = [1, 2, 1, 2].map((pass, index) => ({ ...step("write", "agent", index + 1, "Draft"), loopPasses: [{ edgeId: "outer", pass: index < 2 ? 1 : 2, maxPasses: 9 }, { edgeId: LOOP_EDGE, pass, maxPasses: 900 }] }));
    const runs = nodeRunsByNode(steps as never, DRAFT_REVIEW, new Set(), undefined, new Map([["write", 4]])).get("write")!;
    expect(runs.runs.map((item) => item.label)).toEqual(["Pass 1", "Pass 2", "Pass 1", "Pass 2"]);
  });

  it("while the writer runs its second pass: the card says pass 2 and the most it may take, and only the loop edge runs into it", () => {
    const run = writingPass2();
    const overlay = mapOverlay({ run, graph: DRAFT_REVIEW, selection: none });
    expect([...(overlay.running ?? [])]).toEqual([LOOP_EDGE]);
    expect(overlay.cards?.get("write")?.pass).toBe("pass 2 · max 3");
    expect(html({ node: DRAFT_REVIEW.nodes[1]!, graph: DRAFT_REVIEW, status: "running", facts: overlay.cards!.get("write")! })).toContain("pass 2 · max 3");
    expect(runningPass({ edgeId: LOOP_EDGE, maxPasses: 3 }, { ...run.checkpoints[0]!, state: {} })).toBeUndefined();
  });

  it("while the writer runs its second pass and the page has only the stream (no view yet, or a view read before the verdict), " +
    "the loop edge is still the one running: the checkpoints say the verdict finished last", () => {
    const run = writingPass2();
    const streamOnly = { ...run, view: undefined };
    expect([...(mapOverlay({ run: streamOnly, graph: DRAFT_REVIEW, selection: none }).running ?? [])]).toEqual([LOOP_EDGE]);
    const stale = { ...run, view: { ...run.view!, steps: run.view!.steps.filter((record) => record.nodeId !== "verdict") } };
    expect([...(mapOverlay({ run: stale, graph: DRAFT_REVIEW, selection: none }).running ?? [])]).toEqual([LOOP_EDGE]);
  });

  it("the toggle is one control (one Tab stop) with two choices, and the back edge is drawn in straight rounded pieces", () => {
    const markup = renderToStaticMarkup(<MapModeToggle mode="aggregated" setMode={() => undefined} />);
    expect(markup.match(/tabindex="0"/g)?.length).toBe(1);
    expect(markup).toContain("Aggregated");
    expect(markup).toContain("Expanded");
    expect(markup).toContain('aria-checked="true" tabindex="0" data-mode="aggregated"');
    expect(roundedPath([{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: -40 }, { x: 0, y: -40 }])).toMatch(/^M 0 0 L 10 0 Q 20 0 20 -10 L 20 -30 Q 20 -40 10 -40 L 0 -40$/);
  });

  it("another framework's words: a generic step reads Step, an observed edge is dotted", () => {
    expect(kindWord("node")).toBe("Step");
    const doc = graphDoc([gnode("a", "node"), gnode("b", "node")], [gedge("a", "b", { observed: true })]);
    const edge = flowEdges(doc, mapOverlay({ run: undefined, graph: doc, selection: none }))[0]!;
    expect(edge.data?.observed).toBe(true);
    expect(edgeClass(edge.data)).toBe("edge-line observed");
  });
});
