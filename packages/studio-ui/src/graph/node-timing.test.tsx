import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlowProvider, type NodeProps } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import type { StudioForkPlan, StudioRunView } from "@omega/studio-protocol/client";
import { withPlanPreview } from "../fork/plan-preview.js";
import { runFromView, startingRun, type RunModel } from "../run/run-model.js";
import { flowNodes, type StudioFlowNode } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { mapOverlay } from "./map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc } from "./map-test-runs.js";
import { StudioNodeCard } from "./NodeCard.js";

type Step = StudioRunView["steps"][number];
const at = (seconds: number) => new Date(Date.UTC(2026, 10, 16) + seconds * 1000).toISOString();
const graph = graphDoc([gnode("work", "tool"), gnode("later", "output")], [gedge("work", "later")]);
const record = (superstep = 0, extra: Partial<Step> = {}): Step => ({
  nodeId: "work", kind: "tool", status: "succeeded", superstep, startedAt: at(superstep * 10), endedAt: at(superstep * 10 + 1), input: null, ...extra
});
function recorded(steps: readonly Step[], extra: Partial<StudioRunView> = {}): RunModel {
  const view: StudioRunView = {
    id: "timing-run", workflowId: "workflow", traceId: "trace", status: "succeeded", createdAt: at(0), updatedAt: at(40),
    startedAt: at(0), endedAt: at(40), output: null, supersteps: 3, steps: [...steps], checkpoints: [], threadId: null, entryId: null, ...extra
  };
  return runFromView(view);
}
function nodes(run: RunModel | undefined, step?: number) {
  return flowNodes(graph, layoutGraph(graph), mapOverlay({ run, graph, selection: { step, nodeId: undefined } }), () => undefined);
}
const timing = (run: RunModel | undefined, id = "work", step?: number) => nodes(run, step).find((node) => node.id === id)!.data.timing;
function props(node: StudioFlowNode): NodeProps<StudioFlowNode> {
  return {
    id: node.id, data: node.data, type: "studio", selected: false, dragging: false, draggable: false, selectable: true, deletable: false,
    isConnectable: false, zIndex: 0, positionAbsoluteX: 0, positionAbsoluteY: 0
  };
}
const markup = (node: StudioFlowNode) => renderToStaticMarkup(<ReactFlowProvider>{StudioNodeCard(props(node))}</ReactFlowProvider>);

describe("per-node timing in the shown run", () => {
  it("shows a done node's recorded elapsed time and one execution without server totals", () => {
    expect(timing(recorded([record()]))).toBe("1 run · 1.0 s elapsed");
  });

  it("sums repeated executions, not the wall-clock gap between them", () => {
    expect(timing(recorded([record(), record(1, { endedAt: at(12.5) })]))).toBe("2 runs · 3.5 s total elapsed");
  });

  it("reuses the map's duration format for minute-long executions", () => {
    expect(timing(recorded([record(0, { endedAt: at(125) })]))).toBe("1 run · 2 min 5 s elapsed");
  });

  it("counts a recorded execution only once when its live frame is also present", () => {
    const run = recorded([record()]);
    expect(timing({ ...run, executions: [{ nodeId: "work", superstep: 0, status: "done" }] })).toBe("1 run · 1.0 s elapsed");
  });

  it("keeps a running execution's count but never invents a start timestamp", () => {
    const run: RunModel = { ...startingRun("live"), status: "running", nodes: { work: "running" }, executions: [{ nodeId: "work", superstep: 0, status: "running" }] };
    expect(timing(run)).toBe("Running · 1 run · time unavailable");
  });

  it("does not reuse a previous pass's duration for the running pass", () => {
    const run: RunModel = { ...recorded([record()]), status: "running", nodes: { work: "running" }, executions: [
      { nodeId: "work", superstep: 0, status: "done" }, { nodeId: "work", superstep: 1, status: "running" }
    ] };
    expect(timing(run)).toBe("Running · 2 runs · time unavailable");
  });

  it("does not present a partial sum when a completed live execution has no record yet", () => {
    const run: RunModel = { ...recorded([record()]), executions: [
      { nodeId: "work", superstep: 0, status: "done" }, { nodeId: "work", superstep: 1, status: "done" }
    ] };
    expect(timing(run)).toBe("2 runs · time unavailable");
  });

  it("counts a wait and its resumed execution once, as the story does", () => {
    expect(timing(recorded([record(0, { status: "waiting" }), record(1)]))).toBe("1 run · 1.0 s elapsed");
  });

  it("does not count a cut-short live attempt again after its node starts anew", () => {
    const run: RunModel = { ...startingRun("continued"), status: "running", nodes: { work: "running" }, executions: [
      { nodeId: "work", superstep: 0, status: "interrupted" }, { nodeId: "work", superstep: 1, status: "running" }
    ] };
    expect(timing(run)).toBe("Running · 1 run · time unavailable");
  });

  it("never-run and skipped nodes have zero executions, not zero elapsed time", () => {
    expect(timing(recorded([record()]), "later")).toBe("Not run · 0 runs");
    expect(timing(recorded([record(0, { status: "skipped" })]))).toBe("Not run · 0 runs");
  });

  it("shows no timing without a run", () => {
    expect(timing(undefined)).toBeUndefined();
    expect(nodes(undefined)[0]!.ariaLabel).not.toMatch(/elapsed|runs|time unavailable/);
    expect(markup(nodes(undefined)[0]!)).not.toMatch(/elapsed|0 runs|time unavailable/);
  });

  it("only counts the executions present at the selected earlier moment", () => {
    const run = recorded([record(), record(1), record(2, { nodeId: "later", kind: "output" })], { checkpoints: [
      checkpoint(0, ["work"], [], ["work"]), checkpoint(1, ["work"], ["work-later"], ["later"]), checkpoint(2, ["work", "later"], ["work-later"], [])
    ] });
    expect(timing(run, "work", 0)).toBe("1 run · 1.0 s elapsed");
    expect(timing(run, "later", 0)).toBe("Not run by the step shown · 0 runs");
    expect(timing(run, "work")).toBe("2 runs · 2.0 s total elapsed");
  });

  it.each([
    { startedAt: "invalid" }, { endedAt: "invalid" }, { startedAt: at(2), endedAt: at(1) }
  ])("keeps timing unknown for invalid or inverted timestamps: %j", (extra) => {
    expect(timing(recorded([record(0, extra)]))).toBe("1 run · time unavailable");
  });

  it("preserves a genuine zero-duration execution", () => {
    expect(timing(recorded([record(0, { endedAt: at(0) })]))).toBe("1 run · 0.0 s elapsed");
  });

  it("exposes the same timing to hover and keyboard focus without adding visible controls", () => {
    const node = nodes(recorded([record()]))[0]!;
    expect(node.ariaLabel).toBe("Work, tool node, done");
    expect(node.domAttributes?.["aria-description"]).toBe("1 run · 1.0 s elapsed");
    const html = markup(node);
    expect(html).toContain('title="1 run · 1.0 s elapsed"');
    const withoutTiming = markup({ ...node, data: { ...node.data, timing: undefined } });
    expect(html.replace(/ title="1 run · 1.0 s elapsed"/, "")).toBe(withoutTiming);
  });

  it("does not borrow time from the parent run for an inherited node", () => {
    const lineage: NonNullable<StudioRunView["lineage"]> = {
      relation: "fork", parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 1, rootRunId: "parent",
      editedNodeIds: [], inheritedNodeIds: ["work"], reason: null, createdAt: at(30)
    };
    expect(timing(recorded([record()], { lineage }))).toBe("Reused from an earlier run · 0 runs here");
    expect(timing(recorded([record(), record(1)], { lineage }))).toBe("1 run · 1.0 s elapsed");
    expect(timing(recorded([record()], { lineage: { ...lineage, relation: "copy" } }))).toBe("1 run · 1.0 s elapsed");
  });

  it("does not invent a zero count when a running node has no execution metadata yet", () => {
    expect(timing({ ...startingRun("pending-replay"), status: "running", nodes: { work: "running" } })).toBe("Running · run count unavailable · time unavailable");
  });

  it("keeps existing lineage title text alongside the timing", () => {
    const node = nodes(recorded([record()]))[0]!;
    expect(markup({ ...node, data: { ...node.data, edited: true } })).toMatch(/title="Edited in this version\n1 run · 1\.0 s elapsed"/);
  });

  it("shows Running and its count on hover and focus without a duration", () => {
    const run: RunModel = { ...startingRun("live-description"), status: "running", nodes: { work: "running" }, executions: [
      { nodeId: "work", superstep: 0, status: "running" }
    ] };
    const node = nodes(run)[0]!;
    expect(node.data.timing).toBe("Running · 1 run · time unavailable");
    expect(node.domAttributes?.["aria-description"]).toBe(node.data.timing);
    expect(markup(node)).toContain('title="Running · 1 run · time unavailable"');
    expect(node.data.timing).not.toMatch(/elapsed|running for|\d+(?:\.\d+)? (?:s|min)/i);
  });

  it.each(["fork", "replay"] as const)("excludes every parent loop execution through the %s checkpoint", (relation) => {
    const lineage: NonNullable<StudioRunView["lineage"]> = {
      relation, parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 3, rootRunId: "parent",
      editedNodeIds: [], inheritedNodeIds: ["work"], reason: null, createdAt: at(30)
    };
    const history = [record(), record(2)];
    expect(timing(recorded(history, { lineage }))).toBe("Reused from an earlier run · 0 runs here");
    expect(timing(recorded([...history, record(3)], { lineage }))).toBe("1 run · 1.0 s elapsed");
    expect(timing(recorded([record(3)], { lineage }))).toBe("1 run · 1.0 s elapsed");
    expect(timing(recorded(history, { lineage: { ...lineage, editedNodeIds: ["work"], inheritedNodeIds: [] } })))
      .toBe("Reused from an earlier run · 0 runs here");
  });

  it("keeps all executions for copies and full reruns without a parent checkpoint", () => {
    const lineage: NonNullable<StudioRunView["lineage"]> = {
      relation: "copy", parentRunId: "parent", parentCheckpointId: null, parentStep: null, rootRunId: "parent",
      editedNodeIds: [], inheritedNodeIds: [], reason: null, createdAt: at(30)
    };
    expect(timing(recorded([record(), record(1)], { lineage }))).toBe("2 runs · 2.0 s total elapsed");
    expect(timing(recorded([record(), record(1)], { lineage: { ...lineage, relation: "replay" } }))).toBe("2 runs · 2.0 s total elapsed");
  });

  it.each(["fork", "replay"] as const)("hides previous-run timing throughout a %s plan preview", (kind) => {
    const run = recorded([record(), record(1, { nodeId: "later", kind: "output" })]);
    const overlay = mapOverlay({ run, graph, selection: { step: undefined, nodeId: undefined } });
    const plan: StudioForkPlan = {
      kind, runId: "parent", checkpointId: "checkpoint", step: 1, editedNodeIds: [], inheritedNodeIds: ["later"],
      reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["work"], wasFrontier: ["work"], willRun: ["work"], nowUnreachable: [],
      inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: []
    };
    expect(overlay.timings?.get("work")).toBe("1 run · 1.0 s elapsed");
    expect(overlay.timings?.get("later")).toBe("1 run · 1.0 s elapsed");
    const preview = flowNodes(graph, layoutGraph(graph), withPlanPreview(overlay, plan, graph.edges), () => undefined);
    const willRun = preview.find((node) => node.id === "work")!;
    expect(willRun.data.plan).toBe("will-run");
    expect(markup(willRun)).toContain("Will run");
    for (const node of preview) {
      expect(node.data.timing).toBeUndefined();
      expect(node.domAttributes?.["aria-description"]).toBeUndefined();
      expect(markup(node)).not.toMatch(/elapsed|\d+ runs?/);
    }
  });

  it("counts stream-only executions at an earlier moment, excluding later and unknown supersteps", () => {
    const run: RunModel = {
      ...startingRun("stream-only"), status: "succeeded", nodes: { work: "done", later: "done" },
      checkpoints: [checkpoint(0, ["work"], [], ["work"]), checkpoint(1, ["work"], ["work-later"], ["later"]), checkpoint(2, ["work", "later"], ["work-later"], [])],
      executions: [
        { nodeId: "work", superstep: 0, status: "done" }, { nodeId: "work", superstep: 1, status: "done" },
        { nodeId: "work", superstep: undefined, status: "done" }, { nodeId: "later", superstep: 2, status: "done" }
      ]
    };
    expect(timing(run, "work", 0)).toBe("1 run · time unavailable");
    expect(timing(run, "work", 1)).toBe("2 runs · time unavailable");
    expect(timing(run, "later", 0)).toBe("Not run by the step shown · 0 runs");
  });

  it("deduplicates live and recorded executions after applying an earlier moment cutoff", () => {
    const run: RunModel = { ...recorded([record()], { checkpoints: [
      checkpoint(0, ["work"], [], ["work"]), checkpoint(1, ["work"], ["work-later"], ["later"]), checkpoint(2, ["work", "later"], ["work-later"], [])
    ] }), executions: [
      { nodeId: "work", superstep: 0, status: "done" }, { nodeId: "work", superstep: 1, status: "done" }, { nodeId: "work", superstep: 2, status: "done" }
    ] };
    expect(timing(run, "work", 0)).toBe("1 run · 1.0 s elapsed");
    expect(timing(run, "work", 1)).toBe("2 runs · time unavailable");
  });
});
