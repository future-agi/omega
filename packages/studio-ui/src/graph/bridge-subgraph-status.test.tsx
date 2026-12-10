// Live and saved statuses inside a bridged LangGraph subgraph (a "node" with a subgraph), built against the adapter
// contract with synthetic fixtures: studio.subgraph events whose ns segments are `name[k]` (k from LangGraph's task path),
// and the final checkpoint's state.bridge.subgraphStatus ("langgraph-subgraph-status/1") once the run is not followed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphSubgraph } from "@omega/studio-protocol/client";
import { applyRunEvent, runFromView, startingRun, type RunModel } from "../run/run-model.js";
import { applySubgraphFrame, type LiveSubgraphs } from "./live-subgraph.js";
import { checkpoint, gnode, graphDoc, runView, step } from "./map-test-runs.js";
import { subgraphStatus } from "./subgraph-status.js";
import { SubgraphStatusControls } from "./SubgraphStatusControls.js";

const TRUNCATED = "Some subgraph steps were not saved: the run had more than Studio keeps";
const sub = (id: string, nodeCount: number): StudioGraphSubgraph => ({
  workflowId: id, name: id, mode: "workflow", expanded: true, nodeCount, edgeCount: 0, totalNodeCount: nodeCount, entryNodeIds: [], outputNodeId: null
});
/** A LangGraph node `review` wrapping a compiled graph of `draft` and `check`. */
const fanOut = () => graphDoc([
  gnode("review", "node", { subgraph: sub("review", 2) }),
  gnode("review:draft", "node", { localId: "draft", parentId: "review", depth: 1 }),
  gnode("review:check", "node", { localId: "check", parentId: "review", depth: 1 }),
  gnode("final", "node")
], []);
/** `review` wraps `draft`, which itself wraps `write` and `polish`. */
const nested = () => graphDoc([
  gnode("review", "node", { subgraph: sub("review", 1) }),
  gnode("review:draft", "node", { localId: "draft", parentId: "review", depth: 1, subgraph: sub("draft", 2) }),
  gnode("review:draft:write", "node", { localId: "write", parentId: "review:draft", depth: 2 }),
  gnode("review:draft:polish", "node", { localId: "polish", parentId: "review:draft", depth: 2 }),
  gnode("final", "node")
], []);

/** An opaque child run id, as the adapter derives one (runId + ":lg:" + a hash of the raw namespace). */
const childRun = (ns: readonly string[]) => `run_1:lg:${ns.join("|").replace(/[^a-z0-9]/g, "").padEnd(16, "0").slice(0, 16)}`;
function bridge(kind: string, ns: string[], extra: Record<string, unknown> = {}) {
  return { event: "studio.subgraph", data: JSON.stringify({ kind: "studio.subgraph", metadata: { ns, event: {
    kind, workflowRunId: childRun(ns), timestamp: "2026-11-19T10:00:00.000Z",
    metadata: { source: "langgraph-task-status", langgraph: { checkpointNs: ns.join("|"), taskId: `task-${ns.join("-")}` } }, ...extra
  } } }) };
}
const started = (ns: string[], parentNodeId: string, extra: Record<string, unknown> = {}) => bridge("workflow.started", ns, {
  parentWorkflowRunId: "run_1", parentNodeId, itemIndex: Number(/\[(\d+)\]$/.exec(ns.at(-1)!)![1]), ...extra
});
const stepped = (kind: string, ns: string[], nodeId: string, superstep: number) => bridge(kind, ns, { nodeId, nodeKind: "node", superstep });
const rootStarted = (nodeId: string) => ({ event: "", data: JSON.stringify({ kind: "workflow.step.started", nodeId, nodeKind: "node", superstep: 0 }) });
const replay = (frames: readonly { event: string; data: string }[]): LiveSubgraphs => frames.reduce<LiveSubgraphs>(applySubgraphFrame, []);
const following = (): RunModel => applyRunEvent(startingRun("run_1"), { kind: "step.started", nodeId: "review", superstep: 0 });

type SavedRun = { ns: string[]; status: string; steps: { nodeId: string; status: string; superstep: number }[]; index?: number; pauseCheckpointId?: string };
const savedRow = (row: SavedRun) => ({
  group: row.ns.map((part) => part.replace(/\[\d+\]$/, "")).join(":"), checkpointNs: row.ns.join("|"), runId: childRun(row.ns),
  parentNodeId: row.ns.at(-1)!.replace(/\[\d+\]$/, ""), index: row.index ?? Number(/\[(\d+)\]$/.exec(row.ns.at(-1)!)![1]), ...row
});
function savedCheckpoint(runs: unknown[], truncated = false, schema = "langgraph-subgraph-status/1"): StudioCheckpoint {
  return { ...checkpoint(0, [], [], ["review"]), state: { bridge: { subgraphStatus: { schema, truncated, runs } } } } as StudioCheckpoint;
}
/** A run paused (or finished) and opened later: not followed, so the saved rows are read. */
const saved = (cp: StudioCheckpoint, status: "waiting" | "succeeded" = "waiting") =>
  runFromView(runView(status, [step("review", "node", 0, null, { status: status === "waiting" ? "waiting" : "succeeded" })], [cp]));
const controls = (state: ReturnType<typeof subgraphStatus>) => renderToStaticMarkup(createElement(SubgraphStatusControls, { state, onSelect: () => undefined }));

describe("bridged LangGraph subgraph statuses", () => {
  it("UI1 live statuses at a 3-way Send fan-out, tasks finishing in reverse order (k from the ns, not arrival)", () => {
    // The tasks start out of order and finish in reverse: [2] first, then [1]; [0] is still drafting.
    const live = replay([
      rootStarted("review"),
      started(["review[2]"], "review"), started(["review[0]"], "review"), started(["review[1]"], "review"),
      stepped("workflow.step.started", ["review[2]"], "draft", 0), stepped("workflow.step.started", ["review[0]"], "draft", 0),
      stepped("workflow.step.started", ["review[1]"], "draft", 0),
      stepped("workflow.step.finished", ["review[2]"], "draft", 0), stepped("workflow.step.started", ["review[2]"], "check", 1),
      stepped("workflow.step.finished", ["review[1]"], "draft", 0)
    ]);
    const doc = fanOut(), run = following();
    const latest = subgraphStatus(run, doc, "review", {}, undefined, live);
    expect([latest.count, latest.item, latest.live]).toEqual([3, 2, true]);
    expect(latest.statuses).toEqual({ "review:draft": "done", "review:check": "running" });
    expect(subgraphStatus(run, doc, "review", { review: 0 }, undefined, live).statuses).toEqual({ "review:draft": "running", "review:check": "not-run" });
    expect(subgraphStatus(run, doc, "review", { review: 1 }, undefined, live).statuses).toEqual({ "review:draft": "done", "review:check": "not-run" });
  });

  it("UI2 a nested group two levels deep (review[0], draft[1])", () => {
    const live = replay([
      rootStarted("review"),
      started(["review[0]"], "review"), stepped("workflow.step.started", ["review[0]"], "draft", 0),
      started(["review[0]", "draft[0]"], "draft"), started(["review[0]", "draft[1]"], "draft"),
      stepped("workflow.step.started", ["review[0]", "draft[0]"], "write", 0), stepped("workflow.step.finished", ["review[0]", "draft[0]"], "write", 0),
      stepped("workflow.step.started", ["review[0]", "draft[1]"], "write", 0), stepped("workflow.step.finished", ["review[0]", "draft[1]"], "write", 0),
      stepped("workflow.step.started", ["review[0]", "draft[1]"], "polish", 1)
    ]);
    const doc = nested(), run = following();
    const second = subgraphStatus(run, doc, "review:draft", { "review:draft": 1 }, undefined, live);
    expect(second.statuses).toEqual({ "review:draft:write": "done", "review:draft:polish": "running" });
    expect([second.count, second.item]).toEqual([2, 1]);
    expect(subgraphStatus(run, doc, "review:draft", { "review:draft": 0 }, undefined, live).statuses)
      .toEqual({ "review:draft:write": "done", "review:draft:polish": "not-run" });
    // The outer group is a single call: its card reads draft as running, with no picker.
    const outer = subgraphStatus(run, doc, "review", {}, undefined, live);
    expect(outer.statuses).toEqual({ "review:draft": "running" });
    expect(outer.count).toBe(1);
  });

  it("UI3 saved statuses after an interrupt: not following, a waiting row with pauseCheckpointId, and the truncated note", () => {
    const run = saved(savedCheckpoint([savedRow({ ns: ["review[0]"], status: "waiting", pauseCheckpointId: `${childRun(["review[0]"])}@pause`, steps: [
      { nodeId: "draft", status: "succeeded", superstep: 0 }, { nodeId: "check", status: "waiting", superstep: 1 }
    ] })], true));
    const state = subgraphStatus(run, fanOut(), "review");
    expect(state.statuses).toEqual({ "review:draft": "done", "review:check": "waiting" });
    expect(state.live).toBeUndefined();
    expect(state.note).toBe(TRUNCATED);
    const html = controls(state);
    expect(html).toContain(TRUNCATED);
    expect(html).not.toContain("<select");
  });

  it("UI4 a resumed run shows done nodes from the saved rows and live ones for the rest", () => {
    const pause = `${childRun(["review[0]"])}@pause`;
    const paused = saved(savedCheckpoint([savedRow({ ns: ["review[0]"], status: "waiting", pauseCheckpointId: pause, steps: [
      { nodeId: "draft", status: "succeeded", superstep: 0 }, { nodeId: "check", status: "waiting", superstep: 1 }
    ] })]));
    const resumed = applyRunEvent(paused, { kind: "step.started", nodeId: "review", superstep: 1 });
    const live = replay([
      rootStarted("review"),
      started(["review[0]"], "review", { resumedFromCheckpointId: pause }), stepped("workflow.step.started", ["review[0]"], "check", 1)
    ]);
    const state = subgraphStatus(resumed, fanOut(), "review", {}, undefined, live);
    expect(state.statuses).toEqual({ "review:draft": "done", "review:check": "running" });
    expect(state.live).toBe(true);
    expect(state.note).toBeUndefined();
  });

  it("UI5 a single instance shows no picker and three show \"Call 2 of 3\"", () => {
    const one = subgraphStatus(saved(savedCheckpoint([savedRow({ ns: ["review[0]"], status: "succeeded", steps: [{ nodeId: "draft", status: "succeeded", superstep: 0 }] })]), "succeeded"),
      fanOut(), "review");
    expect(one.statuses).toEqual({ "review:draft": "done", "review:check": "not-run" });
    expect(one.count).toBe(1);
    expect(controls(one)).toBe("");
    const three = saved(savedCheckpoint([0, 1, 2].map((k) => savedRow({ ns: [`review[${k}]`], status: "succeeded",
      steps: [{ nodeId: "draft", status: k === 1 ? "failed" : "succeeded", superstep: 0 }] }))), "succeeded");
    const second = subgraphStatus(three, fanOut(), "review", { review: 1 });
    expect([second.count, second.item, second.statuses?.["review:draft"]]).toEqual([3, 1, "failed"]);
    const html = controls(second);
    expect(html).toContain("Call 2 of 3");
    expect(html).toContain("Call 1 of 3");
    expect(html).not.toContain("Item ");
    expect(subgraphStatus(three, fanOut(), "review").item).toBe(2);
  });

  it("UI6 Omega workflow and map statuses keep their shape and words", () => {
    const parent = "loop";
    const doc = graphDoc([
      gnode(parent, "map", { subgraph: { ...sub("child", 1), mode: "map" } }),
      gnode(`${parent}:work`, "tool", { localId: "work", parentId: parent, depth: 1 })
    ], []);
    const childRuns = [0, 1].map((index) => ({ index, workflowId: "child", runId: `c${index}`, traceId: `t${index}`, status: "succeeded",
      checkpoint: { ...checkpoint(0, ["work"], [], []), state: { steps: [step("work", "tool", 0, null)] } } }));
    const run = runFromView(runView("succeeded", [step(parent, "map", 0, null, { childRuns })], []));
    const state = subgraphStatus(run, doc, parent);
    expect(state).toEqual({ statuses: { [`${parent}:work`]: "done" }, count: 2, item: 1, note: undefined,
      steps: { [`${parent}:work`]: expect.objectContaining({ nodeId: "work", status: "succeeded" }) } });
    expect(controls(state)).toContain("Item 2 of 2");
  });

  it("UI7 an unknown schema or a malformed row shows no status and no error", () => {
    const good = savedRow({ ns: ["review[1]"], status: "succeeded", steps: [{ nodeId: "draft", status: "succeeded", superstep: 0 }] });
    const unknown = saved(savedCheckpoint([good], false, "langgraph-subgraph-status/2"), "succeeded");
    expect(() => subgraphStatus(unknown, fanOut(), "review")).not.toThrow();
    expect(subgraphStatus(unknown, fanOut(), "review").statuses).toBeUndefined();
    const malformed = [
      { ...savedRow({ ns: ["review[0]"], status: "succeeded", steps: [] }), steps: [{ nodeId: 7, status: "succeeded", superstep: 0 }] },
      { ...savedRow({ ns: ["review[0]"], status: "succeeded", steps: [] }), status: "exploded" },
      { ...savedRow({ ns: ["review[0]"], status: "succeeded", steps: [] }), ns: "review[0]" },
      null, "row", 42
    ];
    const run = saved(savedCheckpoint([...malformed, good]), "succeeded");
    expect(() => subgraphStatus(run, fanOut(), "review", { review: 0 })).not.toThrow();
    expect(subgraphStatus(run, fanOut(), "review", { review: 0 }).statuses).toBeUndefined();
    // The well-formed row beside them still reads.
    expect(subgraphStatus(run, fanOut(), "review").statuses).toEqual({ "review:draft": "done", "review:check": "not-run" });
    for (const state of [null, [], "x", { bridge: [] }, { bridge: { subgraphStatus: { schema: "langgraph-subgraph-status/1", truncated: "no", runs: [good] } } }]) {
      const odd = saved({ ...checkpoint(0, [], [], []), state } as unknown as StudioCheckpoint, "succeeded");
      expect(() => subgraphStatus(odd, fanOut(), "review")).not.toThrow();
      expect(subgraphStatus(odd, fanOut(), "review").statuses).toBeUndefined();
    }
  });

  it("UI8 on resume, a saved call the resume does not run again shows its saved row", () => {
    const pause = `${childRun(["review[0]"])}@pause`;
    const paused = saved(savedCheckpoint([
      savedRow({ ns: ["review[0]"], status: "waiting", pauseCheckpointId: pause, steps: [{ nodeId: "draft", status: "waiting", superstep: 0 }] }),
      ...[1, 2].map((k) => savedRow({ ns: [`review[${k}]`], status: "succeeded", steps: [
        { nodeId: "draft", status: "succeeded", superstep: 0 }, { nodeId: "check", status: "succeeded", superstep: 1 }
      ] }))
    ]));
    const resumed = applyRunEvent(paused, { kind: "step.started", nodeId: "review", superstep: 1 });
    const live = replay([rootStarted("review"), started(["review[0]"], "review", { resumedFromCheckpointId: pause }),
      stepped("workflow.step.started", ["review[0]"], "draft", 0)]);
    const other = subgraphStatus(resumed, fanOut(), "review", { review: 1 }, undefined, live);
    expect([other.count, other.item]).toEqual([3, 1]);
    expect(other.statuses).toEqual({ "review:draft": "done", "review:check": "done" });
    expect(other.note).toBeUndefined();
    expect(subgraphStatus(resumed, fanOut(), "review", { review: 0 }, undefined, live).statuses).toEqual({ "review:draft": "running", "review:check": "not-run" });
  });

  it("UI9 a step before the bridge node ran shows nothing recorded, not the run's final statuses", () => {
    const cp = savedCheckpoint([savedRow({ ns: ["review[0]"], status: "succeeded", steps: [{ nodeId: "draft", status: "succeeded", superstep: 0 }] })]);
    const run = runFromView(runView("succeeded", [step("first", "node", 0, null), step("review", "node", 1, null)],
      [{ ...checkpoint(0, ["first"], [], ["review"]), id: "cp-0" }, { ...cp, id: "cp-1", superstep: 1 }]));
    const doc = graphDoc([gnode("first", "node"), ...fanOut().nodes], []);
    const before = subgraphStatus(run, doc, "review", {}, 0);
    expect(before.statuses).toBeUndefined();
    expect(before.count).toBe(0);
    expect(subgraphStatus(run, doc, "review").statuses).toEqual({ "review:draft": "done", "review:check": "not-run" });
  });

  it("UI10 once the bridge node is done but the run goes on, its live statuses stay until the bridge saves them", () => {
    const live = replay([rootStarted("review"), started(["review[0]"], "review"),
      stepped("workflow.step.started", ["review[0]"], "draft", 0), stepped("workflow.step.finished", ["review[0]"], "draft", 0),
      stepped("workflow.step.started", ["review[0]"], "check", 1), stepped("workflow.step.finished", ["review[0]"], "check", 1)]);
    const view = runView("running", [step("review", "node", 0, null)], [checkpoint(0, ["review"], [], ["final"])]);
    const run = applyRunEvent(runFromView(view), { kind: "step.started", nodeId: "final", superstep: 1 });
    const state = subgraphStatus(run, fanOut(), "review", {}, undefined, live);
    expect(state.statuses).toEqual({ "review:draft": "done", "review:check": "done" });
    expect(state.note).toBeUndefined();
  });
});

describe("bridged LangGraph subgraph statuses r2", () => {
  const rootStartedAt = (nodeId: string, superstep: number) =>
    ({ event: "", data: JSON.stringify({ kind: "workflow.step.started", nodeId, nodeKind: "node", superstep }) });
  const threeCalls = [
    rootStartedAt("review", 0),
    started(["review[0]"], "review"), started(["review[1]"], "review"), started(["review[2]"], "review"),
    stepped("workflow.step.started", ["review[0]"], "draft", 0), stepped("workflow.step.started", ["review[1]"], "draft", 0),
    stepped("workflow.step.started", ["review[2]"], "draft", 0), stepped("workflow.step.finished", ["review[2]"], "draft", 0)
  ];

  it("a second root step.started for the same node in the same tick keeps all live calls", () => {
    const live = replay([...threeCalls, rootStartedAt("review", 0)]);
    const run = following();
    const state = subgraphStatus(run, fanOut(), "review", { review: 1 }, undefined, live);
    expect([state.count, state.item, state.live]).toEqual([3, 1, true]);
    expect(state.statuses).toEqual({ "review:draft": "running", "review:check": "not-run" });
    expect(controls(state)).toContain("Call 2 of 3");
    expect(subgraphStatus(run, fanOut(), "review", {}, undefined, live).statuses).toEqual({ "review:draft": "done", "review:check": "not-run" });
  });

  it("a new tick (superstep+1) still clears the node's calls", () => {
    const live = replay([...threeCalls, rootStartedAt("review", 1)]);
    expect(live.filter((row) => row.run !== undefined)).toEqual([]);
    const run = applyRunEvent(following(), { kind: "step.started", nodeId: "review", superstep: 1 });
    const state = subgraphStatus(run, fanOut(), "review", {}, undefined, live);
    expect(state.statuses).toBeUndefined();
    expect(state.count).toBe(0);
  });

  it("scrubbing to an earlier execution does not show the final saved rows", () => {
    // review runs at superstep 0 (one call, draft only by then) and again at superstep 2 (the final rows: draft and check).
    const early = { ...checkpoint(0, ["review"], [], ["first"]), id: "cp-0", state: { bridge: { subgraphStatus: {
      schema: "langgraph-subgraph-status/1", truncated: false,
      runs: [savedRow({ ns: ["review[0]"], status: "succeeded", steps: [{ nodeId: "draft", status: "succeeded", superstep: 0 }] })]
    } } } } as StudioCheckpoint;
    const middle = { ...checkpoint(1, ["first"], [], ["review"]), id: "cp-1" };
    const last = { ...savedCheckpoint([savedRow({ ns: ["review[0]"], status: "succeeded", steps: [
      { nodeId: "draft", status: "succeeded", superstep: 0 }, { nodeId: "check", status: "succeeded", superstep: 1 }
    ] })]), id: "cp-2", superstep: 2 };
    const doc = graphDoc([...fanOut().nodes, gnode("first", "node")], []);
    const steps = [step("review", "node", 0, null), step("first", "node", 1, null), step("review", "node", 2, null)];
    const run = runFromView(runView("succeeded", steps, [early, middle, last]));
    expect(subgraphStatus(run, doc, "review").statuses).toEqual({ "review:draft": "done", "review:check": "done" });
    expect(subgraphStatus(run, doc, "review", {}, 0).statuses).toEqual({ "review:draft": "done", "review:check": "not-run" });
    // A checkpoint the bridge saved nothing in shows nothing saved, not the final rows.
    const bare = runFromView(runView("succeeded", steps, [{ ...checkpoint(0, ["review"], [], ["first"]), id: "cp-0" }, middle, last]));
    expect(subgraphStatus(bare, doc, "review", {}, 0).statuses).toBeUndefined();
  });

  it("a saved row of another run is not shown", () => {
    const row = savedRow({ ns: ["review[0]"], status: "succeeded", steps: [{ nodeId: "draft", status: "succeeded", superstep: 0 }] });
    const other = saved(savedCheckpoint([{ ...row, runId: "run_2:lg:0000000000000000" }]), "succeeded");
    expect(subgraphStatus(other, fanOut(), "review").statuses).toBeUndefined();
    const prefixOnly = saved(savedCheckpoint([{ ...row, runId: "run_1x:lg:0000000000000000" }]), "succeeded");
    expect(subgraphStatus(prefixOnly, fanOut(), "review").statuses).toBeUndefined();
    const own = saved(savedCheckpoint([row]), "succeeded");
    expect(subgraphStatus(own, fanOut(), "review").statuses).toEqual({ "review:draft": "done", "review:check": "not-run" });
  });
});
