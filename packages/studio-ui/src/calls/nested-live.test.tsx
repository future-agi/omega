// Nested live text in a node's Calls: a tool child's or a team member's text shows under its node, labelled by its last
// segment; same-id nodes at different namespaces stay apart; a nested node knows its namespace from the map.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioModelDelta, StudioNodeCalls } from "@omega/studio-protocol/client";
import { runFromView } from "../run/run-model.js";
import { checkpoint, gnode, graphDoc, runView, step } from "../graph/map-test-runs.js";
import { childStep, readSubgraph } from "../graph/subgraph-status.js";
import { CallsTab } from "./CallsTab.js";
import { callsInside } from "./calls-inside.js";
import { liveAfterDelta, nestedAfterDelta, nestedAfterTool, type NestedLive } from "./useNodeCalls.js";

const delta = (text: string, ns?: string[], turn = 0): StudioModelDelta => ({ model: "m", turn, text, ...(ns === undefined ? {} : { ns }) });
const fold = (deltas: readonly StudioModelDelta[], ns: readonly string[]): readonly NestedLive[] => deltas.reduce<readonly NestedLive[]>((all, item) => nestedAfterDelta(all, item, ns), []);
const list: StudioNodeCalls = { runId: "run_1", nodeId: "agent", contentLane: "local", throughSeq: 1, calls: [], streaming: null };

describe("nested live text", () => {
  it("a tool child's and a member's text show under the node, each labelled by its last segment", () => {
    const nested = fold([delta("hel", ["tool:c1"]), delta("lo", ["tool:c1"]), delta("hi", ["member:m1"]), delta("own")], []);
    expect(nested.map((item) => [item.ns.join("/"), item.text])).toEqual([["tool:c1", "hello"], ["member:m1", "hi"]]);
    const html = renderToStaticMarkup(<CallsTab state={{ calls: list, live: null, problem: undefined, nested }} running />);
    expect(html).toContain('data-testid="call-nested-streaming"');
    expect(html).toContain(">tool:c1<");
    expect(html).toContain(">member:m1<");
    expect(html).toContain(">hello<");
    expect(html).not.toContain("own");
  });

  it("a node's own text and the nested text never mix", () => {
    const deltas = [delta("a"), delta("X", ["tool:c1"]), delta("b")];
    expect(deltas.reduce<ReturnType<typeof liveAfterDelta>>((live, item) => liveAfterDelta(live, item, []), null)?.text).toBe("ab");
    expect(fold(deltas, [])[0]?.text).toBe("X");
  });

  it("same-id nodes at different namespaces keep their own nested streams", () => {
    const deltas = [delta("one", ["outer", "tool:c1"]), delta("two", ["other", "tool:c1"]), delta("more", ["outer", "tool:c1"])];
    expect(fold(deltas, ["outer"]).map((item) => [item.ns.join("/"), item.text])).toEqual([["tool:c1", "onemore"]]);
    expect(fold(deltas, ["other"]).map((item) => item.text)).toEqual(["two"]);
    expect(fold(deltas, [])).toHaveLength(2);
  });

  it("a new turn of a child starts its text again, and its finished tool call drops it", () => {
    const nested = fold([delta("old", ["tool:c1"], 0), delta("new", ["tool:c1"], 1), delta("x", ["tool:c2"])], []);
    expect(nested.map((item) => item.text)).toEqual(["new", "x"]);
    expect(nestedAfterTool(nested, "c1").map((item) => item.ns.join("/"))).toEqual(["tool:c2"]);
  });

  it("without nested text the tab shows none", () => {
    expect(renderToStaticMarkup(<CallsTab state={{ calls: list, live: null, problem: undefined }} running />)).not.toContain("call-nested-streaming");
  });

  it("the nested streams pass through a child step's calls", () => {
    const state = { calls: list, live: null, problem: undefined, nested: fold([delta("t", ["tool:c1"])], []) };
    expect(callsInside(state, { localId: "agent", record: undefined }).nested).toHaveLength(1);
  });
});

describe("a nested node's namespace", () => {
  const parentId = "outer";
  const doc = (kind: "workflow" | "map") => graphDoc([
    gnode(parentId, kind, { subgraph: { workflowId: "child", name: "Child", mode: kind, expanded: true, nodeCount: 1, edgeCount: 0, totalNodeCount: 1, entryNodeIds: [`${parentId}:agent`], outputNodeId: null } }),
    gnode(`${parentId}:agent`, "agent", { localId: "agent", parentId, depth: 1 })
  ], []);
  const run = (kind: "workflow" | "map") => {
    const cp = checkpoint(1, ["agent"], [], [], "waiting");
    const children = [0, 1].map((index) => ({
      index, workflowId: "child", runId: `child-${index}`, traceId: `t-${index}`, status: "waiting" as const,
      checkpoint: { ...cp, state: { steps: [step("agent", "agent", 0, null, { status: "waiting" })] } } as never
    }));
    return runFromView(runView("failed", [step(parentId, kind, 0, null, { status: "failed", childRuns: children as never })], []));
  };

  it("a workflow's child step carries the workflow node's segment", () => {
    const read = readSubgraph(run("workflow"), doc("workflow"), parentId);
    expect(childStep(read.status, `${parentId}:agent`, read.ns)?.ns).toEqual(["outer"]);
  });

  it("a map item's child step carries the item's segment", () => {
    const read = readSubgraph(run("map"), doc("map"), parentId, { [parentId]: 1 });
    expect(childStep(read.status, `${parentId}:agent`, read.ns)?.ns).toEqual(["outer[1]"]);
  });
});
