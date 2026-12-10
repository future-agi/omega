import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { STUDIO_CANCELLED_STEP_ERROR, type StudioGraphDocument, type StudioRunView } from "@omega/studio-protocol/client";
import { runFromView } from "../run/run-model.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { flowNodes } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { checkpoint, gnode, graphDoc, runView, step } from "./map-test-runs.js";
import { subgraphView } from "./subgraph-view.js";
import { subgraphStatus } from "./subgraph-status.js";
import { SubgraphStatusControls } from "./SubgraphStatusControls.js";

type ChildRun = NonNullable<StudioRunView["steps"][number]["childRuns"]>[number];
const LIVE_NOTE = "Waiting for child step events.";
const parentId = "parent:with:colons";
function graph(kind: "workflow" | "map" = "workflow"): StudioGraphDocument {
  const parent = gnode(parentId, kind, { subgraph: {
    workflowId: "child", name: "Child", mode: kind, expanded: true, nodeCount: 3, edgeCount: 0,
    totalNodeCount: 3, entryNodeIds: [`${parentId}:in`], outputNodeId: null
  } });
  return graphDoc([
    parent,
    gnode(`${parentId}:in`, "input", { localId: "in", parentId, depth: 1 }),
    gnode(`${parentId}:work:local`, "tool", { localId: "work:local", parentId, depth: 1 }),
    gnode(`${parentId}:unvisited`, "output", { localId: "unvisited", parentId, depth: 1 }),
    gnode("sibling", "tool")
  ], []);
}
function child(status: "failed" | "waiting", index = 0, records?: unknown[]): ChildRun {
  const cp = checkpoint(1, ["in"], [], ["work:local"], status);
  return {
    index, workflowId: "child", runId: `child-${index}`, traceId: `trace-${index}`, status,
    checkpoint: { ...cp, state: { steps: records ?? [
      step("in", "input", 0, null), step("work:local", "tool", 1, null, { status })
    ] } } as unknown as NonNullable<ChildRun["checkpoint"]>
  };
}
function model(children: readonly ChildRun[], kind: "workflow" | "map" = "workflow") {
  return runFromView(runView("failed", [step(parentId, kind, 0, null, { status: "failed", childRuns: children })], []));
}

describe("opened subgraph recorded statuses", () => {
  it("a finished workflow step projects recorded Done and Failed into the focused cards", () => {
    const doc = graph();
    const run = model([child("failed")]);
    const before = JSON.stringify({ doc, run });
    const state = subgraphStatus(run, doc, parentId);
    expect(state.statuses).toEqual({ [`${parentId}:in`]: "done", [`${parentId}:work:local`]: "failed", [`${parentId}:unvisited`]: "not-run" });
    expect(state.note).toBeUndefined();
    const focused = subgraphView(doc, parentId).graph;
    const nodes = flowNodes(focused, layoutGraph(focused), { statuses: state.statuses, taken: new Set(), selectedNodeId: undefined }, vi.fn());
    expect(nodes.map((node) => NODE_STATUS_LOOK[node.data.status!].word)).toEqual(["Done", "Failed", "Not run"]);
    expect(state.statuses).not.toHaveProperty("sibling");
    expect(JSON.stringify({ doc, run })).toBe(before);
  });

  it("a map defaults to its latest child and selecting an item changes only its statuses", () => {
    const doc = graph("map");
    const run = model([child("waiting", 0), child("failed", 1)], "map");
    const latest = subgraphStatus(run, doc, parentId);
    expect([latest.item, latest.count, latest.statuses?.[`${parentId}:work:local`]]).toEqual([1, 2, "failed"]);
    const first = subgraphStatus(run, doc, parentId, { [parentId]: 0 });
    expect([first.item, first.count, first.statuses?.[`${parentId}:work:local`]]).toEqual([0, 2, "waiting"]);
    expect(NODE_STATUS_LOOK[first.statuses![`${parentId}:work:local`]!].word).toBe("Waiting for you");
    for (const item of [-1, 9, Number.NaN, 0.5]) expect(subgraphStatus(run, doc, parentId, { [parentId]: item }).item).toBe(1);
  });

  it("a running parent step suppresses stale child statuses and gives the calm line", () => {
    const previous = model([child("waiting", 0), child("failed", 1)], "map");
    const state = subgraphStatus({ ...previous, status: "running", nodes: { [parentId]: "running" } }, graph("map"), parentId);
    expect(state.statuses).toBeUndefined();
    expect(state.note).toBe(LIVE_NOTE);
    expect(state.count).toBe(0);
  });

  it("a different running parent step does not hide a finished child", () => {
    const previous = model([child("failed")]);
    const state = subgraphStatus({ ...previous, status: "running", nodes: { ...previous.nodes, sibling: "running" } }, graph(), parentId);
    expect(state.statuses?.[`${parentId}:work:local`]).toBe("failed");
    expect(state.note).toBeUndefined();
  });

  it("an earlier moment does not borrow child runs recorded after that moment", () => {
    const run = runFromView(runView("failed", [step(parentId, "workflow", 1, null, { status: "failed", childRuns: [child("failed")] })], [
      checkpoint(0, [], [], [parentId]), checkpoint(1, [], [], [])
    ]));
    expect(subgraphStatus(run, graph(), parentId, {}, 0).statuses).toBeUndefined();
    expect(subgraphStatus(run, graph(), parentId).statuses?.[`${parentId}:work:local`]).toBe("failed");
  });

  it("the latest non-skipped child step wins when a node ran more than once", () => {
    const run = model([child("failed", 0, [
      step("work:local", "tool", 0, null, { status: "failed" }),
      step("work:local", "tool", 1, null),
      step("work:local", "tool", 2, null, { status: "skipped" })
    ])]);
    expect(subgraphStatus(run, graph(), parentId).statuses?.[`${parentId}:work:local`]).toBe("done");
  });

  it("nested focus follows parentId and localId, retaining the ancestor map selection", () => {
    const outer = graph("map");
    const innerId = `${parentId}:inner:local`;
    const inner = gnode(innerId, "workflow", { localId: "inner:local", parentId, depth: 1, subgraph: {
      ...outer.nodes[0]!.subgraph!, mode: "workflow", entryNodeIds: [`${innerId}:work:local`]
    } });
    const doc = { ...outer, nodes: [...outer.nodes, inner, gnode(`${innerId}:work:local`, "tool", { localId: "work:local", parentId: innerId, depth: 2 })] };
    const run = model([
      child("waiting", 0, [step("inner:local", "workflow", 0, null, { status: "waiting", childRuns: [child("waiting")] })]),
      child("failed", 1, [step("inner:local", "workflow", 0, null, { status: "failed", childRuns: [child("failed")] })])
    ], "map");
    expect(subgraphStatus(run, doc, innerId).statuses).toEqual({ [`${innerId}:work:local`]: "failed" });
    expect(subgraphStatus(run, doc, innerId, { [parentId]: 0 }).statuses).toEqual({ [`${innerId}:work:local`]: "waiting" });
  });

  it("opening an inner workflow in a succeeded outer child uses nested compact statuses", () => {
    const outer = graph();
    const innerId = `${parentId}:inner:local`;
    const inner = gnode(innerId, "workflow", { localId: "inner:local", parentId, depth: 1, subgraph: {
      ...outer.nodes[0]!.subgraph!, mode: "workflow", entryNodeIds: [`${innerId}:work:local`]
    } });
    const doc = { ...outer, nodes: [...outer.nodes, inner,
      gnode(`${innerId}:work:local`, "tool", { localId: "work:local", parentId: innerId, depth: 2 }),
      gnode(`${innerId}:unvisited`, "output", { localId: "unvisited", parentId: innerId, depth: 2 })
    ] };
    const succeeded: ChildRun = {
      workflowId: "outer", runId: "outer-run", traceId: "outer-trace", status: "succeeded",
      steps: [{ nodeId: "inner:local", status: "succeeded", childRuns: [{
        workflowId: "inner", runId: "inner-run", traceId: "inner-trace", status: "succeeded",
        steps: [{ nodeId: "work:local", status: "succeeded" }, { nodeId: "unvisited", status: "skipped" }]
      }] }]
    };
    // Both successful children have no checkpoint; only the compact recursive evidence is available.
    const run = runFromView(runView("succeeded", [step(parentId, "workflow", 0, null, { childRuns: [succeeded] })], []));
    expect(subgraphStatus(run, doc, parentId).statuses?.[innerId]).toBe("done");
    const state = subgraphStatus(run, doc, innerId);
    expect(state.statuses).toEqual({ [`${innerId}:work:local`]: "done", [`${innerId}:unvisited`]: "not-run" });
    expect(state.note).toBeUndefined();
  });

  it("a succeeded child without a checkpoint uses compact steps and leaves conditional nodes Not run", () => {
    const succeeded = {
      workflowId: "child", runId: "succeeded-child", traceId: "succeeded-trace", status: "succeeded" as const,
      steps: [{ nodeId: "in", status: "succeeded" as const }, { nodeId: "work:local", status: "succeeded" as const },
        { nodeId: "unvisited", status: "skipped" as const }]
    };
    const run = runFromView(runView("succeeded", [step(parentId, "workflow", 0, null, { childRuns: [succeeded] })], []));
    const state = subgraphStatus(run, graph(), parentId);
    expect(state.statuses).toEqual({ [`${parentId}:in`]: "done", [`${parentId}:work:local`]: "done", [`${parentId}:unvisited`]: "not-run" });
    expect(state.note).toBeUndefined();
  });

  it.each(["checkpoint", "compact"])("a failed child's waiting nodes settle to Cancelled with %s evidence", (evidence) => {
    const records = [step("in", "input", 0, null), step("work:local", "approval", 1, null, { status: "waiting" })];
    const failed: ChildRun = evidence === "checkpoint" ? child("failed", 0, records) : {
      workflowId: "child", runId: "failed-child", traceId: "failed-trace", status: "failed",
      steps: [{ nodeId: "in", status: "succeeded" }, { nodeId: "work:local", status: "waiting" }]
    };
    const state = subgraphStatus(model([failed]), graph(), parentId);
    expect(state.statuses?.[`${parentId}:in`]).toBe("done");
    expect(state.statuses?.[`${parentId}:work:local`]).toBe("cancelled");
    expect(NODE_STATUS_LOOK[state.statuses![`${parentId}:work:local`]!].word).toBe("Stopped");
  });

  it("an inherited child status does not cancel its recorded waiting nodes", () => {
    const { status: _status, ...record } = child("waiting");
    const inherited = Object.assign(Object.create({ status: "failed" }), record) as ChildRun;
    expect(subgraphStatus(model([inherited]), graph(), parentId).statuses?.[`${parentId}:work:local`]).toBe("waiting");
  });

  it("a checkpoint keeps nested and cancellation evidence when compact steps are also present", () => {
    const failed = {
      ...child("failed", 0, [step("work:local", "tool", 0, null, { status: "failed", error: STUDIO_CANCELLED_STEP_ERROR })]),
      steps: [{ nodeId: "work:local", status: "failed" as const }]
    };
    expect(subgraphStatus(model([failed]), graph(), parentId).statuses?.[`${parentId}:work:local`]).toBe("cancelled");
  });

  it("missing successful-child evidence is not invented from its overall success", () => {
    // Older successful child records have neither a checkpoint nor compact step evidence.
    const succeeded: ChildRun = { workflowId: "child", runId: "succeeded-child", traceId: "succeeded-trace", status: "succeeded" };
    const run = runFromView(runView("succeeded", [step(parentId, "workflow", 0, null, { childRuns: [succeeded] })], []));
    const state = subgraphStatus(run, graph(), parentId);
    expect(state.statuses).toBeUndefined();
    expect(state.note).toBe("This child run has no saved step statuses.");
  });

  it("missing, inherited, or unknown step statuses never become Done or Failed", () => {
    const inherited = Object.assign(Object.create({ status: "failed" }), { nodeId: "work:local" });
    for (const record of [inherited, { nodeId: "work:local" }, { nodeId: "work:local", status: "unknown" }, null]) {
      const state = subgraphStatus(model([child("failed", 0, [record])]), graph(), parentId);
      expect(state.statuses?.[`${parentId}:work:local`]).toBe("not-run");
    }
  });

  it("no run or invalid focus stays a declared graph without statuses", () => {
    expect(subgraphStatus(undefined, graph(), parentId).statuses).toBeUndefined();
    expect(subgraphStatus(model([child("failed")]), graph(), "missing").statuses).toBeUndefined();
    expect(subgraphStatus(model([child("failed")]), graph(), undefined).statuses).toBeUndefined();
  });

  it("renderToStaticMarkup renders the item picker and running calm line in their respective states", () => {
    const doc = graph("map");
    const run = model([child("waiting", 0), child("failed", 1)], "map");
    const state = subgraphStatus(run, doc, parentId);
    const markup = renderToStaticMarkup(createElement(SubgraphStatusControls, { state, onSelect: vi.fn() }));
    expect(markup).toContain('aria-label="Subgraph item"');
    expect(markup).toContain('value="0">Item 1 of 2</option>');
    expect(markup).toMatch(/value="1"[^>]*selected=""[^>]*>Item 2 of 2<\/option>/);
    expect(markup).not.toContain(LIVE_NOTE);
    const running = subgraphStatus({ ...run, status: "running", nodes: { [parentId]: "running" } }, doc, parentId);
    const liveMarkup = renderToStaticMarkup(createElement(SubgraphStatusControls, { state: running, onSelect: vi.fn() }));
    expect(liveMarkup).toContain(LIVE_NOTE);
    expect(liveMarkup).toContain('role="status"');
    expect(liveMarkup).not.toContain("<select");
  });
});
