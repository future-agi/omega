import { describe, expect, it, vi } from "vitest";
import type { AgentWorkflow, AgentWorkflowEdge } from "./workflow.js";
import { groupIncomingEdges, groupOutgoingEdges } from "./workflow-scheduling.js";
import { findWorkflowCycle } from "./workflow-loop-graph.js";
import { validateAgentWorkflow } from "./workflow-validation.js";

function edge(id: string, source: string, target: string): AgentWorkflowEdge {
  return Object.freeze({ id, source, target });
}

function graph(ids: readonly string[], edges: readonly AgentWorkflowEdge[]): AgentWorkflow {
  return Object.freeze({
    id: "graph", name: "graph", entryNodeIds: Object.freeze([ids[0]!]),
    nodes: Object.freeze(ids.map((id, index) => Object.freeze({
      id, kind: index === 0 ? "input" as const : "output" as const
    }))),
    edges: Object.freeze(edges)
  });
}

function star(width: number, direction: "incoming" | "outgoing"): AgentWorkflow {
  const leaves = Array.from({ length: width }, (_, i) => `leaf-${i}`);
  return graph(["hub", ...leaves], leaves.map((leaf, i) =>
    direction === "incoming" ? edge(`e${i}`, leaf, "hub") : edge(`e${i}`, "hub", leaf)));
}

/** Only arrays stored as map values during this synchronous call are buckets, not caller arrays.
 * Counts both recopy and ordinary traversal: old spreads add w*(w-1)/2, traversal is linear.
 * Assertions run after restoration so Vitest's own collections cannot affect the counters.
 */
function measureBuckets<T>(run: () => T): { result: T; elements: number } {
  const buckets = new WeakSet<object>();
  const originalSet = Map.prototype.set;
  const originalIterator = Array.prototype[Symbol.iterator];
  let elements = 0;
  const setSpy = vi.spyOn(Map.prototype, "set").mockImplementation(function (key, value) {
    if (Array.isArray(value)) buckets.add(value);
    return originalSet.call(this, key, value);
  });
  const iteratorSpy = vi.spyOn(Array.prototype, Symbol.iterator).mockImplementation(function* () {
    const counted = buckets.has(this);
    const iterator = originalIterator.call(this);
    for (let item = iterator.next(); !item.done; item = iterator.next()) {
      if (counted) elements += 1;
      yield item.value;
    }
  });
  try {
    const result = run();
    return { result, elements };
  } finally {
    iteratorSpy.mockRestore();
    setSpy.mockRestore();
  }
}

function measureSearch(nodeIds: readonly string[], edges: readonly AgentWorkflowEdge[]) {
  let scans = 0;
  let mapOperations = 0;
  const originalIndexOf = Array.prototype.indexOf;
  const originalGet = Map.prototype.get;
  const originalSet = Map.prototype.set;
  const originalHas = Map.prototype.has;
  const originalDelete = Map.prototype.delete;
  const indexSpy = vi.spyOn(Array.prototype, "indexOf").mockImplementation(function (value, from) {
    scans += this.length;
    return originalIndexOf.call(this, value, from);
  });
  const getSpy = vi.spyOn(Map.prototype, "get").mockImplementation(function (key) {
    mapOperations += 1;
    return originalGet.call(this, key);
  });
  const setSpy = vi.spyOn(Map.prototype, "set").mockImplementation(function (key, value) {
    mapOperations += 1;
    return originalSet.call(this, key, value);
  });
  const hasSpy = vi.spyOn(Map.prototype, "has").mockImplementation(function (key) {
    mapOperations += 1;
    return originalHas.call(this, key);
  });
  const deleteSpy = vi.spyOn(Map.prototype, "delete").mockImplementation(function (key) {
    mapOperations += 1;
    return originalDelete.call(this, key);
  });
  try {
    const result = findWorkflowCycle(nodeIds, edges);
    return { result, scans, mapOperations };
  } finally {
    deleteSpy.mockRestore();
    hasSpy.mockRestore();
    setSpy.mockRestore();
    getSpy.mockRestore();
    indexSpy.mockRestore();
  }
}

function measureShifts<T>(run: () => T) {
  let shifts = 0;
  const original = Array.prototype.shift;
  // A raw wrapper avoids counting (or recursively invoking) the mock library's own shift calls.
  Array.prototype.shift = function () {
    shifts += 1;
    return original.call(this);
  };
  try {
    const result = run();
    return { result, shifts };
  } finally {
    Array.prototype.shift = original;
  }
}

describe("workflow graph builder work", () => {
  for (const direction of ["incoming", "outgoing"] as const) {
    const group = direction === "incoming" ? groupIncomingEdges : groupOutgoingEdges;
    it.each([32, 64, 128])(`scheduling ${direction} buckets do not recopy at width %i`, (width) => {
      const workflow = star(width, direction);
      const { result, elements } = measureBuckets(() => group(workflow));
      expect(result.get("hub")).toHaveLength(width);
      result.get("hub")!.forEach((value, i) => expect(value).toBe(workflow.edges[i]));
      expect(elements).toBeLessThanOrEqual(width);
    });

    it.each([32, 64, 128])(`validation ${direction} bucket iteration stays linear at width %i`, (width) => {
      const workflow = star(width, direction);
      const { result, elements } = measureBuckets(() => validateAgentWorkflow(workflow));
      expect(result.filter((issue) => issue.severity === "error")).toEqual([]);
      // Includes cycle traversal plus both reachability traversals; no helper is exported for testing.
      expect(elements).toBeLessThanOrEqual(4 * width);
    });
  }

  it("preserves interleaved bucket key order, exact edge references, and private ownership", () => {
    const workflow = graph(["a", "b", "x", "y"], [
      edge("ay", "a", "y"), edge("bx", "b", "x"), edge("ax", "a", "x"), edge("by", "b", "y")
    ]);
    const incoming = groupIncomingEdges(workflow);
    const outgoing = groupOutgoingEdges(workflow);
    expect([...incoming.keys()]).toEqual(["y", "x"]);
    expect([...outgoing.keys()]).toEqual(["a", "b"]);
    for (const [buckets, field] of [[incoming, "target"], [outgoing, "source"]] as const) {
      for (const [id, bucket] of buckets) {
        const expected = workflow.edges.filter((value) => value[field] === id);
        expect(bucket).not.toBe(workflow.edges);
        expect(bucket).toHaveLength(expected.length);
        bucket.forEach((value, i) => expect(value).toBe(expected[i]));
      }
    }
    outgoing.get("a")!.pop();
    expect(groupOutgoingEdges(workflow).get("a")).toHaveLength(2);
    expect(workflow.edges).toHaveLength(4);
  });

  it.each([32, 64, 128])("cycle outgoing bucket iteration stays linear at width %i", (width) => {
    const workflow = star(width, "outgoing");
    const { result, elements } = measureBuckets(() => findWorkflowCycle(workflow.nodes.map((node) => node.id), workflow.edges));
    expect(result).toBeUndefined();
    expect(elements).toBeLessThanOrEqual(2 * width);
  });

  it.each([128, 512, 1024])("cycle search avoids active-path scans with linear map work for %i nodes", (size) => {
    const ids = Object.freeze(Array.from({ length: size }, (_, i) => `n${i}`));
    const edges = Object.freeze(ids.slice(1).map((target, i) => edge(`e${i}`, ids[i]!, target)));
    const measured = measureSearch(ids, edges);
    expect(measured.result).toBeUndefined();
    expect(measured.scans).toBe(0);
    expect(measured.mapOperations).toBeGreaterThanOrEqual(size);
    expect(measured.mapOperations).toBeLessThanOrEqual(8 * (ids.length + edges.length));
  });

  it("does not report a cycle through completed branches or disconnected components", () => {
    expect(findWorkflowCycle(Object.freeze(["a", "b", "c", "d", "isolated"]), Object.freeze([
      edge("ab", "a", "b"), edge("bd", "b", "d"), edge("ac", "a", "c"), edge("cd", "c", "d")
    ]))).toBeUndefined();
  });

  it.each([
    { name: "self cycle", ids: ["a"], edges: [edge("aa", "a", "a")], expected: { node: "a", path: ["a", "a"], edgeIds: ["aa"] } },
    { name: "back edge excludes the prefix", ids: ["root", "a", "b"], edges: [edge("ra", "root", "a"), edge("ab", "a", "b"), edge("ba", "b", "a")], expected: { node: "a", path: ["a", "b", "a"], edgeIds: ["ab", "ba"] } },
    { name: "edge order picks the first of multiple cycles", ids: ["root", "a", "b"], edges: [edge("rb", "root", "b"), edge("ra", "root", "a"), edge("aa", "a", "a"), edge("bb", "b", "b")], expected: { node: "b", path: ["b", "b"], edgeIds: ["bb"] } },
    { name: "node order picks the first disconnected cycle", ids: ["b", "a"], edges: [edge("aa", "a", "a"), edge("bb", "b", "b")], expected: { node: "b", path: ["b", "b"], edgeIds: ["bb"] } }
  ])("preserves exact first-cycle diagnostics: $name", ({ ids, edges, expected }) => {
    const workflow = graph(ids, edges);
    expect(findWorkflowCycle(Object.freeze(ids), workflow.edges)).toEqual(expected);
    expect(validateAgentWorkflow(workflow)).toEqual([{
      severity: "error", path: "$.edges", message: `Workflow graph must be acyclic; cycle includes "${expected.node}".`, nodeId: expected.node
    }]);
  });

  it.each([32, 64, 128])("validation reachability avoids queue shifts on width %i diamonds", (width) => {
    const leaves = Array.from({ length: width }, (_, i) => `leaf${i}`);
    const workflow = graph(["start", ...leaves, "end"], leaves.flatMap((leaf, i) => [
      edge(`out${i}`, "start", leaf), edge(`in${i}`, leaf, "end")
    ]));
    const measured = measureShifts(() => validateAgentWorkflow({ ...workflow, outputNodeId: "end" }));
    expect(measured.result).toEqual([]);
    expect(measured.shifts).toBe(0);
  });

  it("preserves exact validation errors then forward/reverse reachability warning order", () => {
    const workflow: AgentWorkflow = Object.freeze({
      id: "warnings", name: "warnings", entryNodeIds: Object.freeze(["start"]), outputNodeId: "out",
      nodes: Object.freeze([
        Object.freeze({ id: "start", kind: "input" as const }),
        Object.freeze({ id: "orphan", kind: "tool" as const }),
        Object.freeze({ id: "dead", kind: "decision" as const }),
        Object.freeze({ id: "out", kind: "output" as const }),
        Object.freeze({ id: "lost", kind: "output" as const }),
        Object.freeze({ id: "sink", kind: "tool" as const })
      ]),
      edges: Object.freeze([edge("sd", "start", "dead"), edge("so", "start", "out"), edge("ds", "dead", "sink"), edge("bad", "missing", "out")])
    });
    expect(validateAgentWorkflow(workflow)).toEqual([
      { severity: "error", path: "$.edges[3].source", message: 'Edge source "missing" does not exist.', edgeId: "bad" },
      { severity: "warning", path: "$.nodes[1]", message: 'Node "orphan" is unreachable from the workflow entry.', nodeId: "orphan" },
      { severity: "warning", path: "$.nodes[4]", message: 'Node "lost" is unreachable from the workflow entry.', nodeId: "lost" },
      { severity: "warning", path: "$.nodes[2]", message: 'Node "dead" cannot reach a workflow output.', nodeId: "dead" },
      { severity: "warning", path: "$.nodes[5]", message: 'Node "sink" cannot reach a workflow output.', nodeId: "sink" },
      { severity: "warning", path: "$.nodes[2]", message: 'Decision node "dead" has no branch or fallback edges.', nodeId: "dead" }
    ]);
  });
});
