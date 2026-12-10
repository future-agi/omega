import { describe, expect, it, vi } from "vitest";
import { applyRunEvent, runFromView, startingRun } from "../run/run-model.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { flowNodes } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { checkpoint, gnode, graphDoc, runView, step } from "./map-test-runs.js";
import { subgraphView } from "./subgraph-view.js";
import { subgraphStatus } from "./subgraph-status.js";
import { applySubgraphFrame, type LiveSubgraphs } from "./live-subgraph.js";

const parentId = "parent:local";
const childId = `${parentId}:work:local`;
function graph(kind: "workflow" | "map" = "workflow") {
  return graphDoc([
    gnode(parentId, kind, { subgraph: {
      workflowId: "child", name: "Child", mode: kind, expanded: true, nodeCount: 2, edgeCount: 0,
      totalNodeCount: 2, entryNodeIds: [childId], outputNodeId: null
    } }),
    gnode(childId, "tool", { parentId, localId: "work:local", depth: 1 }),
    gnode(`${parentId}:next`, "output", { parentId, localId: "next", depth: 1 }),
    gnode("work:local", "tool")
  ], []);
}
const running = () => applyRunEvent(startingRun("parent-run"), { kind: "step.started", nodeId: parentId, superstep: 0 });
function frame(kind: string, ns: string[] = [parentId], runId = "child-run", nodeId = "work:local", superstep = 0, extra: Record<string, unknown> = {}) {
  return { event: "studio.subgraph", data: JSON.stringify({ kind: "studio.subgraph", metadata: {
    ns, event: { kind, workflowRunId: runId, nodeId, superstep, ...extra }
  } }) };
}
function statuses(live: LiveSubgraphs, kind: "workflow" | "map" = "workflow", items = {}) {
  return subgraphStatus(running(), graph(kind), parentId, items, undefined, live);
}

describe("opened subgraph live statuses", () => {
  it("a streamed child step shows Running then Done on the opened child's card before its parent finishes", () => {
    const run = running();
    const doc = graph();
    const focused = subgraphView(doc, parentId).graph;
    let live: LiveSubgraphs = [];
    for (const [event, expected] of [["workflow.step.started", "Running"], ["workflow.step.finished", "Done"]] as const) {
      live = applySubgraphFrame(live, frame(event));
      const state = subgraphStatus(run, doc, parentId, {}, undefined, live);
      const nodes = flowNodes(focused, layoutGraph(focused), { statuses: state.statuses, taken: new Set(), selectedNodeId: undefined }, vi.fn());
      expect(NODE_STATUS_LOOK[nodes.find((node) => node.id === childId)!.data.status!].word).toBe(expected);
      expect(state.note).toBeUndefined();
      expect(state.live).toBe(true);
      expect(state.statuses).not.toHaveProperty("work:local");
      expect(state.statuses?.[`${parentId}:next`]).toBe("not-run");
      expect(run.nodes).toEqual({ [parentId]: "running" });
      expect(run.executions).toHaveLength(1);
    }
  });

  it.each([["workflow.step.failed", "failed"], ["workflow.step.waiting", "waiting"]])("projects %s while a map sibling still runs", (kind, expected) => {
    const live = applySubgraphFrame([], frame(kind!, [`${parentId}[0]`]));
    expect(statuses(live, "map").statuses?.[childId]).toBe(expected);
  });

  it("concurrent map children stay separate and item selection survives updates to another item", () => {
    let live = applySubgraphFrame([], frame("workflow.step.started", [`${parentId}[0]`], "zero"));
    live = applySubgraphFrame(live, frame("workflow.step.finished", [`${parentId}[1]`], "one"));
    expect(statuses(live, "map")).toMatchObject({ item: 1, count: 2, statuses: { [childId]: "done" } });
    expect(statuses(live, "map", { [parentId]: 0 })).toMatchObject({ item: 0, count: 2, statuses: { [childId]: "running" } });
    live = applySubgraphFrame(live, frame("workflow.step.waiting", [`${parentId}[0]`], "zero"));
    expect(statuses(live, "map", { [parentId]: 1 }).statuses?.[childId]).toBe("done");
  });

  it("a nested focus uses local ids and the selected ancestor map item", () => {
    const outer = graph("map");
    const innerId = `${parentId}:inner:local`;
    const doc = { ...outer, nodes: [...outer.nodes,
      gnode(innerId, "workflow", { localId: "inner:local", parentId, depth: 1, subgraph: { ...outer.nodes[0]!.subgraph!, mode: "workflow" } }),
      gnode(`${innerId}:work:local`, "tool", { localId: "work:local", parentId: innerId, depth: 2 })
    ] };
    let live = applySubgraphFrame([], frame("workflow.step.started", [`${parentId}[0]`, "inner:local"], "zero"));
    live = applySubgraphFrame(live, frame("workflow.step.finished", [`${parentId}[1]`, "inner:local"], "one"));
    expect(subgraphStatus(running(), doc, innerId, { [parentId]: 0 }, undefined, live).statuses).toEqual({ [`${innerId}:work:local`]: "running" });
    expect(subgraphStatus(running(), doc, innerId, {}, undefined, live).statuses).toEqual({ [`${innerId}:work:local`]: "done" });
  });

  it("recorded SUB2 statuses take over after the parent finishes and an earlier moment never borrows live statuses", () => {
    const live = applySubgraphFrame([], frame("workflow.step.started"));
    const saved = runFromView(runView("succeeded", [step(parentId, "workflow", 1, null, { childRuns: [{
      workflowId: "child", runId: "saved", traceId: "trace", status: "succeeded", steps: [{ nodeId: "work:local", status: "succeeded" }]
    }] })], [checkpoint(0, [], [], []), checkpoint(1, [parentId], [], [])]));
    expect(subgraphStatus(saved, graph(), parentId, {}, undefined, live).statuses?.[childId]).toBe("done");
    expect(subgraphStatus(saved, graph(), parentId, {}, 0, live).statuses).toBeUndefined();
  });

  it.each([
    ["workflow", "missing"], ["workflow", "older"], ["workflow", "waiting"],
    ["map", "missing"], ["map", "older"], ["map", "waiting"]
  ] as const)("a finished %s keeps final live child statuses before its parallel sibling checkpoints with %s view evidence", (kind, evidence) => {
    const doc = graph(kind);
    const indices = kind === "map" ? [0, 1] : [0];
    const children = (saved: boolean) => indices.map((index) => ({
      ...(kind === "map" ? { index } : {}), workflowId: "child", runId: `child-${index}`, traceId: `trace-${index}`, status: "succeeded",
      steps: [{ nodeId: "work:local", status: saved ? "succeeded" : "failed" }, { nodeId: "next", status: "succeeded" }]
    }));
    const old = evidence === "missing" ? [] : [step(parentId, kind, evidence === "older" ? 0 : 2, null, {
      status: evidence === "waiting" ? "waiting" : "succeeded", childRuns: children(false)
    })];
    const checkpoints = [checkpoint(0, evidence === "older" ? [parentId] : [], [], []), checkpoint(1, [], [], [])];
    let run = applyRunEvent(runFromView(runView("running", old, checkpoints)), { kind: "step.started", nodeId: parentId, superstep: 2 });
    run = applyRunEvent(run, { kind: "step.started", nodeId: "work:local", superstep: 2 });
    let live: LiveSubgraphs = [];
    for (const index of indices) {
      const ns = [kind === "map" ? `${parentId}[${index}]` : parentId];
      live = applySubgraphFrame(live, frame("workflow.step.started", ns, `child-${index}`));
      live = applySubgraphFrame(live, frame("workflow.step.finished", ns, `child-${index}`));
    }
    run = applyRunEvent(run, { kind: "step.finished", nodeId: parentId, superstep: 2, waiting: false });
    expect(run.nodes).toEqual({ [parentId]: "done", "work:local": "running" });
    expect(run.checkpoints).toHaveLength(2); // The parallel sibling has not let the checkpoint/view refresh happen.
    for (const index of indices) {
      const shown = subgraphStatus(run, doc, parentId, { [parentId]: index }, undefined, live);
      expect(shown).toMatchObject({
        statuses: { [childId]: "done", [`${parentId}:next`]: "not-run" }, live: true,
        count: kind === "map" ? 2 : 0, item: index
      });
      expect(shown.note).toBeUndefined();
      expect(NODE_STATUS_LOOK[shown.statuses![childId]!].word).toBe("Done");
    }
    const earlier = subgraphStatus(run, doc, parentId, {}, 0, live);
    expect(earlier.live).not.toBe(true);
    expect(earlier.statuses?.[childId]).toBe(evidence === "older" ? "failed" : undefined);
    // A current successful record, not an older success or a same-superstep wait, hands authority back to SUB2.
    const current = step(parentId, kind, 2, null, { childRuns: children(true) });
    const caughtUp = { ...applyRunEvent(run, { kind: "checkpointed", checkpoint: checkpoint(2, [parentId], [], []) }),
      view: runView("running", [...old, current], [...checkpoints, checkpoint(2, [parentId], [], [])]) };
    const recorded = subgraphStatus(caughtUp, doc, parentId, {}, undefined, live);
    expect(recorded.statuses).toEqual({ [childId]: "done", [`${parentId}:next`]: "done" });
    expect(recorded.live).not.toBe(true);
    // A new execution invalidates the completed namespace, even while the previous view remains visible.
    const next = applyRunEvent(caughtUp, { kind: "step.started", nodeId: parentId, superstep: 3 });
    live = applySubgraphFrame(live, { event: "workflow.step.started", data: JSON.stringify({ kind: "workflow.step.started", nodeId: parentId, superstep: 3 }) });
    expect(subgraphStatus(next, doc, parentId, {}, undefined, live).statuses).toBeUndefined();
    live = applySubgraphFrame(live, frame("workflow.started", [kind === "map" ? `${parentId}[0]` : parentId], "fresh-child"));
    const finishedAgain = applyRunEvent(next, { kind: "step.finished", nodeId: parentId, superstep: 3, waiting: false });
    expect(subgraphStatus(finishedAgain, doc, parentId, {}, undefined, live)).toMatchObject({
      statuses: { [childId]: "not-run", [`${parentId}:next`]: "not-run" }, live: true, count: kind === "map" ? 1 : 0
    });
  });

  it("another child run at the same namespace replaces old statuses instead of merging executions", () => {
    let live = applySubgraphFrame([], frame("workflow.step.finished"));
    live = applySubgraphFrame(live, frame("workflow.started", [parentId], "new-child"));
    live = applySubgraphFrame(live, frame("workflow.step.started", [parentId], "new-child", "next"));
    expect(statuses(live).statuses).toEqual({ [childId]: "not-run", [`${parentId}:next`]: "running" });
  });

  it("a parent's next execution clears only that parent's live children", () => {
    let live = applySubgraphFrame([], frame("workflow.step.finished"));
    live = applySubgraphFrame(live, frame("workflow.step.started", ["other"], "other-child"));
    live = applySubgraphFrame(live, { event: "workflow.step.started", data: JSON.stringify({ kind: "workflow.step.started", nodeId: parentId }) });
    expect(statuses(live).statuses).toBeUndefined();
    expect(live).toHaveLength(1);
  });

  it("replayed frames are idempotent and later supersteps update the same child's node", () => {
    const first = frame("workflow.step.finished");
    let live = applySubgraphFrame([], first);
    expect(applySubgraphFrame(live, first)).toEqual(live);
    live = applySubgraphFrame(live, frame("workflow.step.started", [parentId], "child-run", "work:local", 1));
    expect(statuses(live).statuses?.[childId]).toBe("running");
    expect(live[0]!.run!.executions).toHaveLength(2);
  });

  it.each(["workflow", "map"] as const)("a resumed %s child seeds Done only from its matching checkpoint, not the latest run state or a sibling", (kind) => {
    const ns = [kind === "map" ? `${parentId}[0]` : parentId];
    let live = applySubgraphFrame([], frame("workflow.step.finished", ns));
    live = applySubgraphFrame(live, frame("workflow.checkpointed", ns, "child-run", "", 0, {
      checkpointId: "resume-here", completedNodeIds: ["work:local"]
    }));
    live = applySubgraphFrame(live, frame("workflow.step.finished", ns, "child-run", "next", 1));
    live = applySubgraphFrame(live, frame("workflow.checkpointed", ns, "child-run", "", 1, {
      checkpointId: "later", completedNodeIds: ["work:local", "next"]
    }));
    // A different namespace must not supply the evidence, even if its checkpoint id matches.
    live = applySubgraphFrame(live, frame("workflow.checkpointed", ["sibling"], "sibling-run", "", 0, {
      checkpointId: "resume-here", completedNodeIds: ["next"]
    }));
    live = applySubgraphFrame(live, frame("workflow.started", ns, "retried-child", "", 0, { resumedFromCheckpointId: "resume-here" }));
    expect(statuses(live, kind).statuses).toEqual({ [childId]: "done", [`${parentId}:next`]: "not-run" });
    const resumed = live.find((row) => row.run?.runId === "retried-child")!.run!;
    expect(resumed.executions).toEqual([]); // Inherited work is not a new execution.
    live = applySubgraphFrame(live, frame("workflow.step.started", ns, "retried-child", "next", 1));
    expect(statuses(live, kind).statuses).toEqual({ [childId]: "done", [`${parentId}:next`]: "running" });
    expect(live.find((row) => row.run?.runId === "retried-child")!.run!.executions).toHaveLength(1);
  });

  it.each(["workflow", "map"] as const)("a checkpointed %s child retains inherited Done through parent step.started then resume", (kind) => {
    const ns = [kind === "map" ? `${parentId}[0]` : parentId];
    let live = applySubgraphFrame([], frame("workflow.step.finished", ns));
    live = applySubgraphFrame(live, frame("workflow.checkpointed", ns, "child-run", "", 0, {
      checkpointId: "retry", completedNodeIds: ["work:local"]
    }));
    live = applySubgraphFrame(live, frame("workflow.step.finished", ns, "child-run", "next", 1));
    live = applySubgraphFrame(live, frame("workflow.checkpointed", ["sibling"], "sibling-run", "", 0, {
      checkpointId: "retry", completedNodeIds: ["next"]
    }));
    if (kind === "map") live = applySubgraphFrame(live, frame("workflow.checkpointed", [`${parentId}[9]`], "old-item", "", 0, {
      checkpointId: "retry", completedNodeIds: ["next"]
    }));
    // Core emits this BEFORE the resumed child's workflow.started, not after it.
    live = applySubgraphFrame(live, { event: "workflow.step.started", data: JSON.stringify({ kind: "workflow.step.started", nodeId: parentId }) });
    expect(statuses(live, kind).statuses).toBeUndefined();
    live = applySubgraphFrame(live, frame("workflow.started", ns, "retried-child", "", 0, { resumedFromCheckpointId: "retry" }));
    expect(statuses(live, kind).statuses).toEqual({ [childId]: "done", [`${parentId}:next`]: "not-run" });
    expect(live.find((row) => row.run?.runId === "retried-child")!.run!.executions).toEqual([]);
    live = applySubgraphFrame(live, frame("workflow.step.started", ns, "retried-child", "next", 1));
    const shown = statuses(live, kind);
    expect(shown.statuses).toEqual({ [childId]: "done", [`${parentId}:next`]: "running" });
    expect(NODE_STATUS_LOOK[shown.statuses![childId]!].word).toBe("Done");
    if (kind === "map") expect(shown).toMatchObject({ count: 1, item: 0 }); // Retained checkpoints are not live items.
    expect(live.find((row) => row.run?.runId === "retried-child")!.run!.executions).toHaveLength(1);
    const fresh = applySubgraphFrame(live, frame("workflow.started", ns, "fresh-child"));
    const unknown = applySubgraphFrame(fresh, frame("workflow.started", ns, "later-child", "", 0, { resumedFromCheckpointId: "retry" }));
    expect(statuses(unknown, kind).statuses).toEqual({ [childId]: "not-run", [`${parentId}:next`]: "not-run" });
  });

  it("a nested map retry preserves checkpoint evidence after its enclosing step starts again", () => {
    const innerId = `${parentId}:each`;
    const outer = graph();
    const doc = { ...outer, nodes: [...outer.nodes,
      gnode(innerId, "map", { localId: "each", parentId, depth: 1, subgraph: { ...outer.nodes[0]!.subgraph!, mode: "map" } }),
      gnode(`${innerId}:work:local`, "tool", { localId: "work:local", parentId: innerId, depth: 2 }),
      gnode(`${innerId}:next`, "output", { localId: "next", parentId: innerId, depth: 2 })
    ] };
    const ns = [parentId, "each[0]"];
    let live = applySubgraphFrame([], frame("workflow.step.finished", ns));
    live = applySubgraphFrame(live, frame("workflow.checkpointed", ns, "child-run", "", 0, {
      checkpointId: "nested-retry", completedNodeIds: ["work:local"]
    }));
    live = applySubgraphFrame(live, frame("workflow.step.finished", [parentId, "peer"], "peer-run"));
    const peer = live.at(-1);
    live = applySubgraphFrame(live, frame("workflow.step.started", [parentId], "outer-run", "each", 2));
    expect(subgraphStatus(running(), doc, innerId, {}, undefined, live).statuses).toBeUndefined();
    live = applySubgraphFrame(live, frame("workflow.started", ns, "retried-nested", "", 0, { resumedFromCheckpointId: "nested-retry" }));
    live = applySubgraphFrame(live, frame("workflow.step.started", ns, "retried-nested", "next", 1));
    expect(subgraphStatus(running(), doc, innerId, {}, undefined, live).statuses).toEqual({
      [`${innerId}:work:local`]: "done", [`${innerId}:next`]: "running"
    });
    expect(live).toContain(peer);
  });

  it("a fresh start or an unmatched resume never guesses completed nodes from an older child", () => {
    let old = applySubgraphFrame([], frame("workflow.step.finished"));
    old = applySubgraphFrame(old, frame("workflow.checkpointed", [parentId], "child-run", "", 0, {
      checkpointId: "known", completedNodeIds: ["work:local"]
    }));
    for (const extra of [{}, { resumedFromCheckpointId: "unknown" }]) {
      const live = applySubgraphFrame(old, frame("workflow.started", [parentId], "new-child", "", 0, extra));
      expect(statuses(live).statuses).toEqual({ [childId]: "not-run", [`${parentId}:next`]: "not-run" });
    }
  });

  it.each(["workflow", "map"] as const)("a nested %s step's next pass clears its descendants but keeps siblings and other enclosing items", (kind) => {
    const innerId = `${parentId}:each`;
    const outer = graph();
    const doc = { ...outer, nodes: [...outer.nodes,
      gnode(innerId, kind, { localId: "each", parentId, depth: 1, subgraph: { ...outer.nodes[0]!.subgraph!, mode: kind } }),
      gnode(`${innerId}:work:local`, "tool", { localId: "work:local", parentId: innerId, depth: 2 })
    ] };
    const segments = kind === "map" ? ["each[0]", "each[1]"] : ["each"];
    let live: LiveSubgraphs = [];
    for (const segment of segments) {
      live = applySubgraphFrame(live, frame("workflow.step.finished", [parentId, segment], segment));
      live = applySubgraphFrame(live, frame("workflow.step.finished", [parentId, segment, "deep"], `${segment}-deep`));
    }
    expect(subgraphStatus(running(), doc, innerId, {}, undefined, live).statuses?.[`${innerId}:work:local`]).toBe("done");
    for (const ns of [[parentId, "peer"], [parentId, "each-other"], [`${parentId}[1]`, segments[0]!], ["other", segments[0]!]]) {
      live = applySubgraphFrame(live, frame("workflow.step.finished", ns, JSON.stringify(ns)));
    }
    const siblings = live.slice(-4);
    live = applySubgraphFrame(live, frame("workflow.step.started", [parentId], "outer-child", "each", 2));
    expect(subgraphStatus(running(), doc, innerId, {}, undefined, live).statuses).toBeUndefined();
    expect(live).toHaveLength(5);
    for (const sibling of siblings) expect(live).toContain(sibling);
    expect(live.find((row) => row.run?.runId === "outer-child")!.run!.nodes.each).toBe("running");
    live = applySubgraphFrame(live, frame("workflow.step.started", [parentId, segments[0]!], "new-pass"));
    expect(subgraphStatus(running(), doc, innerId, {}, undefined, live).statuses?.[`${innerId}:work:local`]).toBe("running");
  });

  it("a failed map child settles its waiting node to Cancelled without settling its sibling", () => {
    let live = applySubgraphFrame([], frame("workflow.step.waiting", [`${parentId}[0]`], "zero"));
    live = applySubgraphFrame(live, frame("workflow.step.failed", [`${parentId}[0]`], "zero", "next"));
    live = applySubgraphFrame(live, frame("workflow.step.waiting", [`${parentId}[1]`], "one"));
    live = applySubgraphFrame(live, frame("workflow.failed", [`${parentId}[0]`], "zero"));
    const failed = statuses(live, "map", { [parentId]: 0 });
    expect(failed.statuses).toEqual({ [childId]: "cancelled", [`${parentId}:next`]: "failed" });
    expect(NODE_STATUS_LOOK[failed.statuses![childId]!].word).toBe("Stopped");
    expect(live.find((row) => row.run?.runId === "zero")!.run!.status).toBe("failed");
    expect(statuses(live, "map", { [parentId]: 1 }).statuses?.[childId]).toBe("waiting");
  });

  it.each([0, 1])("Continue keeps recorded successful map item %i selectable while its sibling resumes live", (completedIndex) => {
    const resumedIndex = 1 - completedIndex;
    const children = [0, 1].map((index) => ({
      index, workflowId: "child", runId: `old-${index}`, traceId: `trace-${index}`,
      status: index === completedIndex ? "succeeded" : "waiting",
      steps: [{ nodeId: "work:local", status: index === completedIndex ? "succeeded" : "waiting" }]
    }));
    const run = applyRunEvent(runFromView(runView("running", [
      step(parentId, "map", 0, null, { status: "waiting", childRuns: children })
    ], [])), { kind: "step.started", nodeId: parentId, superstep: 1 });
    let live: LiveSubgraphs = [];
    // Replay includes old item events; the next parent start invalidates both active rows.
    for (const index of [0, 1]) live = applySubgraphFrame(live, frame("workflow.step.finished", [`${parentId}[${index}]`], `old-${index}`));
    live = applySubgraphFrame(live, frame("workflow.checkpointed", [`${parentId}[8]`], "unrelated-old-item", "", 0, {
      checkpointId: "old", completedNodeIds: ["next"]
    }));
    const parentStart = { event: "workflow.step.started", data: JSON.stringify({ kind: "workflow.step.started", nodeId: parentId, superstep: 1 }) };
    live = applySubgraphFrame(live, parentStart);
    const ns = [`${parentId}[${resumedIndex}]`];
    live = applySubgraphFrame(live, frame("workflow.started", ns, "continued", "", 0, { resumedFromCheckpointId: "retry" }));
    live = applySubgraphFrame(live, frame("workflow.step.started", ns, "continued"));
    const before = JSON.stringify({ live, run });
    const saved = subgraphStatus(run, graph("map"), parentId, { [parentId]: completedIndex }, undefined, live);
    expect(saved).toMatchObject({ count: 2, item: completedIndex, statuses: { [childId]: "done" } });
    expect(saved.live).not.toBe(true);
    expect(NODE_STATUS_LOOK[saved.statuses![childId]!].word).toBe("Done");
    expect(subgraphStatus(run, graph("map"), parentId, { [parentId]: resumedIndex }, undefined, live)).toMatchObject({
      count: 2, item: resumedIndex, live: true, statuses: { [childId]: "running" }
    });
    expect(subgraphStatus(run, graph("map"), parentId, {}, undefined, live).item).toBe(1);
    expect(JSON.stringify({ live, run })).toBe(before);
    expect(live.filter((row) => row.run !== undefined)).toHaveLength(1); // No synthetic live runs for recorded items.
    live = applySubgraphFrame(live, frame("workflow.step.finished", ns, "continued"));
    expect(subgraphStatus(run, graph("map"), parentId, { [parentId]: resumedIndex }, undefined, live).statuses?.[childId]).toBe("done");
    // A genuinely new map pass must not reuse either recorded or retained-checkpoint items.
    live = applySubgraphFrame(live, parentStart);
    live = applySubgraphFrame(live, frame("workflow.started", [`${parentId}[0]`], "fresh"));
    expect(subgraphStatus(run, graph("map"), parentId, {}, undefined, live)).toMatchObject({
      count: 1, item: 0, statuses: { [childId]: "not-run" }
    });
  });

  it("a completed nested child skipped by a resumed ancestor uses recorded steps until genuinely restarted", () => {
    const innerId = `${parentId}:inner`;
    const outer = graph();
    const doc = { ...outer, nodes: [...outer.nodes,
      gnode(innerId, "workflow", { localId: "inner", parentId, depth: 1, subgraph: outer.nodes[0]!.subgraph }),
      gnode(`${innerId}:work:local`, "tool", { localId: "work:local", parentId: innerId, depth: 2 })
    ] };
    const run = applyRunEvent(runFromView(runView("running", [step(parentId, "workflow", 0, null, {
      status: "waiting", childRuns: [{ workflowId: "outer", runId: "old-outer", traceId: "outer-trace", status: "waiting",
        steps: [{ nodeId: "inner", status: "succeeded", childRuns: [{
          workflowId: "inner", runId: "old-inner", traceId: "inner-trace", status: "succeeded",
          steps: [{ nodeId: "work:local", status: "succeeded" }]
        }] }, { nodeId: "next", status: "waiting" }]
      }]
    })], [])), { kind: "step.started", nodeId: parentId, superstep: 1 });
    let live = applySubgraphFrame([], frame("workflow.step.finished", [parentId, "inner"], "old-inner"));
    live = applySubgraphFrame(live, frame("workflow.checkpointed", [parentId], "old-outer", "", 0, {
      checkpointId: "outer-retry", completedNodeIds: ["inner"]
    }));
    live = applySubgraphFrame(live, { event: "workflow.step.started", data: JSON.stringify({ kind: "workflow.step.started", nodeId: parentId }) });
    live = applySubgraphFrame(live, frame("workflow.started", [parentId], "continued-outer", "", 0, { resumedFromCheckpointId: "outer-retry" }));
    live = applySubgraphFrame(live, frame("workflow.step.started", [parentId], "continued-outer", "next", 1));
    const saved = subgraphStatus(run, doc, innerId, {}, undefined, live);
    expect(saved.statuses).toEqual({ [`${innerId}:work:local`]: "done" });
    expect(saved.live).not.toBe(true);
    expect(live.filter((row) => row.run !== undefined)).toHaveLength(1);
    // The completed child becomes a fresh execution later: even before its start frame, suppress saved marks.
    live = applySubgraphFrame(live, frame("workflow.step.started", [parentId], "continued-outer", "inner", 2));
    expect(subgraphStatus(run, doc, innerId, {}, undefined, live).statuses).toBeUndefined();
    live = applySubgraphFrame(live, frame("workflow.started", [parentId, "inner"], "fresh-inner"));
    expect(subgraphStatus(run, doc, innerId, {}, undefined, live).statuses).toEqual({ [`${innerId}:work:local`]: "not-run" });
  });

  it("malformed, missing-identity and unrelated frames cannot invent child statuses", () => {
    const live = applySubgraphFrame([], frame("workflow.step.started"));
    for (const data of ["not json", "null", "[]", "{}", JSON.stringify({ kind: "studio.subgraph", metadata: { ns: [parentId], event: { kind: "workflow.step.finished", nodeId: "work:local" } } }),
      JSON.stringify({ kind: "studio.subgraph", metadata: { ns: [3], event: { kind: "workflow.step.finished", workflowRunId: "x", nodeId: "work:local" } } })]) {
      expect(applySubgraphFrame(live, { event: "studio.subgraph", data })).toBe(live);
    }
    expect(applySubgraphFrame(live, frame("workflow.model.stream"))).toBe(live);
  });
});
