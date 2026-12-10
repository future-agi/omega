// Where a breakpoint dot is offered, pure: root steps and steps of open embedded graphs at any depth, before entry and after a
// terminal step, and only breakpoints that can still fire are sent; storage that throws keeps the page working.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlowProvider } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import type { StudioGraphNode } from "@omega/studio-protocol/client";
import { gnode, gedge, graphDoc, runView } from "../graph/map-test-runs.js";
import { StudioNodeCard } from "../graph/NodeCard.js";
import { subgraphView } from "../graph/subgraph-view.js";
import { runFromView } from "../run/run-model.js";
import { nodeTitle } from "../story/step-rows.js";
import { BreakpointsScope } from "./Breakpoints.js";
import { PauseNote } from "./PauseNote.js";
import {
  breakpointRules, loadBreakpoints, pauseWords, saveBreakpoints, sendableBreakpoints, toggleBreakpoint
} from "./breakpoint-rules.js";

type JsonObject = NonNullable<StudioGraphNode["config"]>;

const graph = {
  kind: "workflow", entryNodeIds: ["input"],
  nodes: [{ id: "input", parentId: null }, { id: "route", parentId: null }, { id: "final", parentId: null }, { id: "route.inner", parentId: "route" }],
  edges: [{ source: "input", parentId: null }, { source: "route", parentId: null }, { source: "route.inner", parentId: "route" }]
} as never;

const child = (parent: string, localId: string, depth = 1) =>
  gnode(`${parent}:${localId}`, "tool", { parentId: parent, depth, localId, label: localId });
const subgraph = {
  workflowId: "embedded", name: "Embedded", mode: "workflow", expanded: true, nodeCount: 2, edgeCount: 1,
  totalNodeCount: 3, entryNodeIds: ["route:entry"], outputNodeId: "route:finish"
} as const;
const expanded = graphDoc([
  gnode("route", "workflow", { subgraph }), child("route", "entry"),
  gnode("route:finish", "workflow", { localId: "finish", label: "finish", parentId: "route", depth: 1,
    subgraph: { ...subgraph, name: "Nested", workflowId: "nested", entryNodeIds: ["route:finish:entry"],
      outputNodeId: "route:finish:entry", nodeCount: 1, edgeCount: 0, totalNodeCount: 1 } }), child("route:finish", "entry", 2),
  gnode("items", "map", { subgraph: { ...subgraph, mode: "map", entryNodeIds: ["items:entry"], outputNodeId: "items:entry",
    nodeCount: 1, edgeCount: 0, totalNodeCount: 1 } }), child("items", "entry"), gnode("done", "output")
], [gedge("route:entry", "route:finish", { parentId: "route" }), gedge("route", "items"), gedge("items", "done")]);

describe("breakpoint rules", () => {
  it("offers a before-dot on an entry node and an after-dot on a terminal node", () => {
    const rules = breakpointRules(graph);
    expect(rules.refusal("input", "before")).toBeUndefined();
    expect(rules.refusal("input", "after")).toBeUndefined();
    expect(rules.refusal("final", "after")).toBeUndefined();
    expect(rules.refusal("final", "before")).toBeUndefined();
    expect(rules.onGraph("route.inner")).toBe(false);
  });

  it("excludes the before-dot on a subgraph child entry even when viewing its entry frontier", () => {
    const childGraph = {
      kind: "workflow", entryNodeIds: ["child.entry"],
      nodes: [{ id: "child.entry", parentId: "child" }, { id: "child.final", parentId: "child" }],
      edges: [{ source: "child.entry", target: "child.final", parentId: "child" }]
    } as never;
    const rules = breakpointRules(childGraph);
    expect(rules.onGraph("child.entry")).toBe(false);
    expect(rules.refusal("child.entry", "before")).toBe("Pause points go on root steps and steps of an open embedded workflow or map");
    expect(sendableBreakpoints({ before: ["child.entry"], after: [] }, rules)).toBeUndefined();
  });

  it("sends qualified before and after points only for eligible steps in an embedded workflow", () => {
    const rules = breakpointRules(expanded);
    const ids = ["route:entry", "route:finish", "items:entry", "route:finish:entry", "route:missing"];
    expect(sendableBreakpoints({ before: ids, after: ids }, rules)).toEqual({
      before: ids.slice(0, 4), after: ids.slice(0, 4)
    });
    expect(rules.refusal("route:finish", "after")).toBeUndefined();
    expect(rules.onGraph("route:missing")).toBe(false);
  });

  it("keeps declared child points for a new run and a root toggle after leaving the child", () => {
    const collapsed = { ...expanded, xray: { requested: 0, available: 2 },
      nodes: expanded.nodes.filter(node => node.parentId === null).map(node => ({ ...node,
        subgraph: node.subgraph && { ...node.subgraph, expanded: false } })),
      edges: expanded.edges.filter(edge => edge.parentId === null) };
    const held = { before: ["route:finish", "route:deleted"], after: ["route:entry", "route:finish"] };
    expect(sendableBreakpoints(held, breakpointRules(collapsed))).toBeUndefined();
    const loaded = { ...collapsed, breakpointDeclaration: expanded };
    const rules = breakpointRules(loaded);
    expect(sendableBreakpoints(held, rules)).toEqual({ before: ["route:finish"], after: ["route:entry", "route:finish"] });
    expect(sendableBreakpoints(toggleBreakpoint(held, "done", "before"), rules)).toEqual({
      before: ["route:finish", "done"], after: ["route:entry", "route:finish"]
    });
  });

  it("never offers a child whose qualified id also names a root step", () => {
    // Xray retained the child, then reported the later root instead of emitting a second node with that id.
    const collision = { ...expanded, issues: [{ severity: "error", code: "id_collision", path: "$.nodes[3]",
      message: "Duplicate namespaced id", nodeId: "route:entry", edgeId: null }] } as const;
    const rules = breakpointRules(collision);
    expect(rules.onGraph("route:entry")).toBe(false);
    expect(sendableBreakpoints({ before: ["route:entry", "done"], after: ["route:entry"] }, rules)).toEqual({ before: ["done"], after: [] });
  });

  it("omits an ambiguous pause point even when the map retains the literal root node", () => {
    const id = "route:entry";
    const root = graphDoc([gnode(id, "tool"), gnode("done", "output")], [gedge(id, "done")]);
    const breakpointDeclaration = { ...expanded, issues: [{ severity: "error", code: "id_collision",
      path: "$.nodes[1]", message: "Duplicate namespaced id", nodeId: id, edgeId: null }] } as const;
    expect(sendableBreakpoints({ before: [id, "done"], after: [id] }, breakpointRules({ ...root, breakpointDeclaration })))
      .toEqual({ before: ["done"], after: [] });
  });

  it("says a bridge without its native graph has no pause points, apart from where pause points go", () => {
    const rules = breakpointRules({ ...expanded, kind: "bridge" });
    expect(rules.onGraph("route")).toBe(false);
    expect(rules.refusal("route", "before")).toBe("This agent runs as one step, so it has no pause points");
    expect(breakpointRules(expanded).refusal("route:missing", "after")).toBe("Pause points go on root steps and steps of an open embedded workflow or map");
  });

  it("takes root steps from the declared graph, never only from the view", () => {
    const view = graphDoc([gnode("route", "workflow", { subgraph: { ...subgraph, expanded: false } }), gnode("added", "tool"), gnode("done", "output")],
      [gedge("route", "added"), gedge("added", "done")]);
    const rules = breakpointRules({ ...view, breakpointDeclaration: expanded });
    expect(rules.onGraph("added")).toBe(false);
    expect(sendableBreakpoints({ before: ["added", "done"], after: ["route:entry"] }, rules)).toEqual({ before: ["done"], after: ["route:entry"] });
  });

  it("offers no child of an embedded step whose own id collides", () => {
    const collision = { ...expanded, issues: [{ severity: "error", code: "id_collision", path: "$.nodes[0]",
      message: "Duplicate namespaced id", nodeId: "route", edgeId: null }] } as const;
    const rules = breakpointRules(collision);
    for (const id of ["route", "route:entry", "route:finish"]) expect(rules.onGraph(id)).toBe(false);
    expect(rules.onGraph("items:entry")).toBe(true);
  });

  it("renders pause controls on the cards of an open child graph", () => {
    // The entry view scopes rules to the original document, but draws cards from its focused projection.
    const { graph: focused } = subgraphView(expanded, "route");
    const cards = focused.nodes.map((node) => createElement(StudioNodeCard, {
      key: node.id, id: node.id, data: { node, graph: focused, status: undefined, onXray: () => undefined },
      type: "studio", selected: false, dragging: false, draggable: false, selectable: true, deletable: false,
      isConnectable: false, zIndex: 0, positionAbsoluteX: 0, positionAbsoluteY: 0
    }));
    const html = renderToStaticMarkup(createElement(BreakpointsScope, {
      value: { rules: breakpointRules(expanded), set: { before: [], after: [] }, toggle: () => undefined, sendable: () => undefined },
      children: createElement(ReactFlowProvider, { children: cards })
    }));
    expect(html).toContain('aria-label="Pause before entry"');
    expect(html).toContain('aria-label="Pause after entry"');
    expect(html).toContain('aria-label="Pause before finish"');
    expect(html).toContain('aria-label="Pause after finish"');
  });

  it("names the qualified child in the paused run bar", () => {
    const run = runFromView(runView("paused", [], [], { pause: { kind: "breakpoint", checkpointId: "parent",
      before: ["route:entry"], after: [], nextNodeIds: ["route:entry"], reason: "Paused before route:entry." } }));
    expect(renderToStaticMarkup(createElement(PauseNote, { run }))).toContain("Paused before route:entry");
  });

  it("names a paused child step by its embedded parent and its own name while the map is collapsed", () => {
    const collapsed = { ...expanded, nodes: expanded.nodes.filter(node => node.parentId === null), breakpointDeclaration: expanded };
    expect(nodeTitle(collapsed, "route:finish")).toBe("Route › finish");
    expect(nodeTitle(collapsed, "items:entry")).toBe("Items › entry");
    expect(nodeTitle(expanded, "route:entry")).toBe("entry");
    expect(nodeTitle(collapsed, "route:gone")).toBe("Route gone");
  });

  it("send only breakpoints that can fire, and nothing when none is left", () => {
    const rules = breakpointRules(graph);
    const set = toggleBreakpoint({ before: ["input"], after: ["route.inner", "removed"] }, "final", "after");
    expect(sendableBreakpoints(set, rules)).toEqual({ before: ["input"], after: ["final"] });
    const entryOnly = toggleBreakpoint(set, "final", "after");
    expect(sendableBreakpoints(entryOnly, rules)).toEqual({ before: ["input"], after: [] });
    expect(sendableBreakpoints(toggleBreakpoint(entryOnly, "input", "before"), rules)).toBeUndefined();
  });

  it("keep breakpoints per entry, and survive storage that throws", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
    saveBreakpoints(storage, "router", { before: ["final"], after: [] });
    expect(loadBreakpoints(storage, "router")).toEqual({ before: ["final"], after: [] });
    expect(loadBreakpoints(storage, "other")).toEqual({ before: [], after: [] });
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(loadBreakpoints(broken, "router")).toEqual({ before: [], after: [] });
    expect(() => saveBreakpoints(broken, "router", { before: [], after: [] })).not.toThrow();
  });

  it("say where a run paused", () => {
    expect(pauseWords({ before: ["final"], after: [] })).toBe("Paused before final");
    expect(pauseWords({ before: [], after: ["route"] })).toBe("Paused after route");
    expect(pauseWords(undefined)).toBeUndefined();
  });
});

/** route (workflow) > route:finish (workflow) > route:finish:entry, and route:finish:batch (map) > route:finish:batch:item. */
const deepSubgraph = (id: string, mode: "workflow" | "map", entry: string) => ({
  ...subgraph, mode, workflowId: id, name: id, entryNodeIds: [entry], outputNodeId: entry, nodeCount: 1, edgeCount: 0, totalNodeCount: 1
});
function deepGraph(options: { readonly finishConfig?: JsonObject; readonly rootConfig?: JsonObject; readonly batchExpanded?: boolean } = {}) {
  return graphDoc([
    gnode("route", "workflow", { subgraph, ...(options.rootConfig ? { config: options.rootConfig } : {}) }), child("route", "entry"),
    gnode("route:finish", "workflow", { localId: "finish", label: "finish", parentId: "route", depth: 1,
      subgraph: deepSubgraph("nested", "workflow", "route:finish:entry"), ...(options.finishConfig ? { config: options.finishConfig } : {}) }),
    child("route:finish", "entry", 2),
    gnode("route:finish:batch", "map", { localId: "batch", label: "batch", parentId: "route:finish", depth: 2,
      subgraph: { ...deepSubgraph("batch", "map", "route:finish:batch:item"), expanded: options.batchExpanded ?? true } }),
    ...(options.batchExpanded === false ? [] : [child("route:finish:batch", "item", 3)]),
    gnode("done", "output")
  ], [gedge("route", "done")]);
}

describe("breakpoint rules at any nesting depth", () => {
  const deepIds = ["route:finish:entry", "route:finish:batch", "route:finish:batch:item"];

  it("offers before and after points on steps of an open grandchild workflow and of a map inside it", () => {
    const rules = breakpointRules(deepGraph());
    for (const id of deepIds) {
      expect(rules.onGraph(id)).toBe(true);
      expect(rules.refusal(id, "before")).toBeUndefined();
      expect(rules.refusal(id, "after")).toBeUndefined();
    }
    expect(sendableBreakpoints({ before: [...deepIds, "route:finish:gone"], after: deepIds }, rules)).toEqual({ before: deepIds, after: deepIds });
  });

  it("offers nothing below a nested child that is not open", () => {
    const rules = breakpointRules(deepGraph({ batchExpanded: false }));
    expect(rules.onGraph("route:finish:batch")).toBe(true);
    expect(rules.onGraph("route:finish:batch:item")).toBe(false);
  });

  it("offers nothing inside a stateless child at any level, which keeps no checkpoint to pause at", () => {
    const middle = breakpointRules(deepGraph({ finishConfig: { persistence: "stateless" } }));
    expect(middle.onGraph("route:finish")).toBe(true);
    for (const id of deepIds) expect(middle.onGraph(id)).toBe(false);
    expect(middle.onGraph("route:entry")).toBe(true);
    const root = breakpointRules(deepGraph({ rootConfig: { persistence: "stateless" } }));
    expect(root.onGraph("route")).toBe(true);
    for (const id of ["route:entry", "route:finish", ...deepIds]) expect(root.onGraph(id)).toBe(false);
  });

  it("says a step inside a stateless child keeps no checkpoint, not that it is outside an open graph", () => {
    const STATELESS = "A workflow or map this step sits inside keeps no saved points (stateless), so it has no pause points";
    const WHERE = "Pause points go on root steps and steps of an open embedded workflow or map";
    const middle = breakpointRules(deepGraph({ finishConfig: { persistence: "stateless" } }));
    for (const id of deepIds) for (const side of ["before", "after"] as const) expect(middle.refusal(id, side)).toBe(STATELESS);
    // The stateless step itself is still a root-graph step that pauses; a step that is not drawn keeps the general reason.
    expect(middle.refusal("route:finish", "before")).toBeUndefined();
    expect(middle.refusal("route:finish:gone", "before")).toBe(WHERE);
    const root = breakpointRules(deepGraph({ rootConfig: { persistence: "stateless" } }));
    for (const id of ["route:entry", "route:finish", ...deepIds]) expect(root.refusal(id, "after")).toBe(STATELESS);
    expect(sendableBreakpoints({ before: deepIds, after: [] }, middle)).toBeUndefined();
    // A closed (not open) child keeps the general reason below it.
    expect(breakpointRules(deepGraph({ batchExpanded: false })).refusal("route:finish:batch:item", "before")).toBe(WHERE);
  });

  it("reads a stateless setting only from the step's own config", () => {
    const inherited = Object.create({ persistence: "stateless" }) as JsonObject;
    expect(breakpointRules(deepGraph({ finishConfig: inherited })).onGraph("route:finish:entry")).toBe(true);
  });

  it("offers nothing below a nested step whose own id collides", () => {
    const doc = deepGraph();
    const rules = breakpointRules({ ...doc, issues: [{ severity: "error", code: "id_collision", path: "$.nodes[0].config.workflow.nodes[1]",
      message: "Duplicate namespaced id", nodeId: "route:finish", edgeId: null }] } as typeof doc);
    for (const id of ["route:finish", ...deepIds]) expect(rules.onGraph(id)).toBe(false);
    expect(rules.onGraph("route:entry")).toBe(true);
  });

  it("renders pause controls on the cards of an open grandchild graph", () => {
    const doc = deepGraph();
    const { graph: focused } = subgraphView(doc, "route:finish");
    const cards = focused.nodes.map((node) => createElement(StudioNodeCard, {
      key: node.id, id: node.id, data: { node, graph: focused, status: undefined, onXray: () => undefined },
      type: "studio", selected: false, dragging: false, draggable: false, selectable: true, deletable: false,
      isConnectable: false, zIndex: 0, positionAbsoluteX: 0, positionAbsoluteY: 0
    }));
    const html = renderToStaticMarkup(createElement(BreakpointsScope, {
      value: { rules: breakpointRules(doc), set: { before: [], after: [] }, toggle: () => undefined, sendable: () => undefined },
      children: createElement(ReactFlowProvider, { children: cards })
    }));
    expect(html).toContain('aria-label="Pause before entry"');
    expect(html).toContain('aria-label="Pause after batch"');
  });

  it("offers nothing that a step below a closed nested workflow could also name", () => {
    // Root `a` is open. Its node `b:c` draws as `a:b:c`; its workflow step `b` is closed, and b's own child `c` would also be
    // `a:b:c` to core. Xray draws nothing below `b`, so it reports no collision; the dot is withheld rather than refused later.
    const open = { ...subgraph, workflowId: "a", name: "A", entryNodeIds: ["a:b:c"], outputNodeId: "a:b" };
    const closed = { ...subgraph, workflowId: "b", name: "B", expanded: false, entryNodeIds: [], outputNodeId: "a:b:c" };
    const doc = graphDoc([
      gnode("a", "workflow", { subgraph: open }),
      gnode("a:b:c", "tool", { parentId: "a", depth: 1, localId: "b:c", label: "b:c" }),
      gnode("a:b", "workflow", { parentId: "a", depth: 1, localId: "b", label: "b", subgraph: closed }),
      gnode("done", "output")
    ], [gedge("a", "done")]);
    const rules = breakpointRules(doc);
    expect(rules.onGraph("a:b:c")).toBe(false);
    expect(rules.onGraph("a:b")).toBe(true);
    expect(rules.onGraph("a")).toBe(true);
    // A stateless closed step keeps no checkpoint, so core never reaches below it and nothing is withheld for it.
    const stateless = graphDoc([
      gnode("a", "workflow", { subgraph: open }),
      gnode("a:b:c", "tool", { parentId: "a", depth: 1, localId: "b:c", label: "b:c" }),
      gnode("a:b", "workflow", { parentId: "a", depth: 1, localId: "b", label: "b", subgraph: closed, config: { persistence: "stateless" } as JsonObject }),
      gnode("done", "output")
    ], [gedge("a", "done")]);
    expect(breakpointRules(stateless).onGraph("a:b:c")).toBe(true);
  });

  it("offers nothing that a step hidden by an id collision could also name", () => {
    // Root `p:q` collides with `p`'s child `q`, so xray draws neither `q` nor its child `z`. Core still reaches
    // `p:q:z` through `q`, so the literal `q:z` of `p`'s graph is ambiguous there and never offered.
    const doc = graphDoc([
      gnode("p:q", "input"), gnode("p", "workflow", { subgraph: deepSubgraph("p-graph", "workflow", "p:q:z") }),
      child("p", "q:z"), gnode("done", "output")
    ], [gedge("p", "done")]);
    const rules = breakpointRules({ ...doc, issues: [{ severity: "error", code: "id_collision", path: "$.nodes[1].config.workflow.nodes[0]",
      message: "Duplicate namespaced id", nodeId: "p:q", edgeId: null }] } as typeof doc);
    expect(rules.onGraph("p:q:z")).toBe(false);
    expect(rules.onGraph("p")).toBe(true);
    expect(rules.onGraph("done")).toBe(true);
  });
});
