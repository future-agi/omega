// A previewed plan (§6.5 preview mode, S2-EDIT) on edges that share one line (parallel edges, S2-GRAPH-B). Only the
// line's first edge draws a stroke (the others keep a path with none), so the line must carry the plan in the look of
// all its edges, as it carries taken and running: a line the new path still takes, through any of its edges, reads
// "added"; a line it no longer takes through any edge reads "removed". Each pill keeps its own edge's plan word.

import { describe, expect, it } from "vitest";
import type { StudioGraphEdge } from "@omega/studio-protocol/client";
import { edgeClass, edgePlan } from "./EdgeLine.js";
import { flowEdges, type CanvasOverlay, type CanvasPlan } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";

const steps = () => ["n0", "n1", "n6", "n9"].map((id, index) => gnode(id, index === 0 ? "input" : index === 3 ? "output" : "tool"));
/** n0 -> n1; n1 -> n6 three times (d, e, f, each with its condition); n6 -> n9; a lone n1 -> n9. */
const doc = graphDoc(steps(), [
  gedge("n0", "n1"),
  gedge("n1", "n6", { id: "d", kind: "conditional", label: "route = refund" } as Partial<StudioGraphEdge>),
  gedge("n1", "n6", { id: "e", kind: "conditional", label: "route = replace" } as Partial<StudioGraphEdge>),
  gedge("n1", "n6", { id: "f", kind: "conditional", label: "route = repair" } as Partial<StudioGraphEdge>),
  gedge("n6", "n9"), gedge("n1", "n9", { id: "lone" })
]);
const plan = (added: string[], removed: string[]): CanvasPlan => ({
  willRun: new Set(["n6", "n9"]), wontRun: new Set(), addedEdges: new Set(added), removedEdges: new Set(removed)
});
const edgesWith = (canvasPlan: CanvasPlan) => {
  const overlay: CanvasOverlay = { statuses: undefined, taken: new Set(["n0-n1"]), selectedNodeId: undefined, plan: canvasPlan };
  return Object.fromEntries(flowEdges(doc, overlay, layoutGraph(doc)).map((edge) => [edge.id, edge.data!]));
};

describe("a previewed plan on a line shared by parallel edges", () => {
  it("the new path takes the line through its second edge while its first is dropped: the drawn line reads added", () => {
    const edges = edgesWith(plan(["e"], ["d"]));
    expect([edges.d!.line?.drawn, edges.e!.line?.drawn], "d draws the line, e keeps a path with no stroke").toEqual([true, false]);
    expect(edges.d!.line?.plan, "the line's look, from all its edges").toBe("added");
    expect(edgePlan(edges.d), "the drawn path's plan word").toBe("added");
    expect(edgePlan(edges.e), "a path that draws nothing carries no plan look").toBeUndefined();
    expect(edgeClass(edges.e)).toBe("edge-line shared");
    expect([edges.d!.plan, edges.e!.plan, edges.f!.plan], "each pill keeps its own edge's word").toEqual(["removed", "added", undefined]);
  });

  it("the new path no longer takes the line through any edge: the drawn line reads removed", () => {
    const edges = edgesWith(plan(["lone"], ["e"]));
    expect(edges.d!.line?.plan).toBe("removed");
    expect(edgePlan(edges.d)).toBe("removed");
    expect(edgePlan(edges.e)).toBeUndefined();
  });

  it("a line no edge of which the plan changes, and an edge alone, keep their own plan look", () => {
    const edges = edgesWith(plan(["lone"], []));
    expect(edges.d!.line?.plan).toBeUndefined();
    expect(edgePlan(edges.d)).toBeUndefined();
    expect(edges.lone!.line, "an edge alone has no shared line").toBeUndefined();
    expect(edgePlan(edges.lone)).toBe("added");
  });
});
