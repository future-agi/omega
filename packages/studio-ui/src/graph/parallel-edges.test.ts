// Parallel edges on the map (lane S2-GRAPH-B, STUDIO-10X §6.5): two or more forward edges between one pair of steps are
// drawn as one line with every condition's pill on it, stacked in declared order, so no edge and no condition is lost.
// The shapes are the round-4 verifier's: three edges from One to Six plus an edge that skips Six's row made dagre throw
// ("Not possible to find intersection inside of the rectangle") and Studio's page went blank.

import { describe, expect, it } from "vitest";
import type { StudioGraphEdge } from "@omega/studio-protocol/client";
import { edgeClass } from "./EdgeLine.js";
import { flowEdges } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { expectCleanLoops, forwardPillOf } from "./loop-layout-checks.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";
import { edgeText } from "./model.js";
import type { ForwardRoute } from "./forward-routes.js";
import { pillStacks } from "./parallel-edges.js";

const steps = () => ["n0", "n1", "n6", "n9", "n11"].map((id, index) => gnode(id, index === 0 ? "input" : index === 4 ? "output" : "tool"));
/** The verifier's v4-parallel: n0 -> n1; n1 -> n6 three times (d, e, f); n6 -> n9; n1 -> n9 (skips Six's row); n9 -> n11. */
const v4Parallel = (labels: ReadonlyArray<Partial<StudioGraphEdge>> = [{}, {}, {}]) => graphDoc(steps(), [
  gedge("n0", "n1"), gedge("n1", "n6", { id: "d", ...labels[0] }), gedge("n1", "n6", { id: "e", ...labels[1] }), gedge("n1", "n6", { id: "f", ...labels[2] }),
  gedge("n6", "n9"), gedge("n1", "n9"), gedge("n9", "n11")
]);
const LABELLED = [{ kind: "conditional", label: "route = refund" }, { kind: "branch", label: "route = escalate to a senior agent" }, {}] as const;
const overlay = (taken: string[] = []) => ({ statuses: undefined, taken: new Set(taken), selectedNodeId: undefined });

describe("parallel edges between one pair of steps", () => {
  it("lay out without throwing, three unlabelled edges from One to Six drawn as one line", () => {
    const doc = v4Parallel();
    const layout = layoutGraph(doc);
    expectCleanLoops(doc, layout);
    const [d, e, f] = ["d", "e", "f"].map((id) => layout.forward.get(id)!);
    expect(e!.points).toEqual(d!.points);
    expect(f!.points).toEqual(d!.points);
    for (const route of [d, e, f]) expect(route!.line).toEqual({ lead: "d", members: ["d", "e", "f"] });
    expect(layout.forward.get("n1-n9")!.line, "an edge alone has no shared line").toBeUndefined();
    // Only the first draws the line; the others keep their own path (and their own taken state) with no stroke.
    const edges = Object.fromEntries(flowEdges(doc, overlay(), layout).map((edge) => [edge.id, edge.data!]));
    expect([edges.d!.line?.drawn, edges.e!.line?.drawn, edges.f!.line?.drawn]).toEqual([true, false, false]);
    expect(edgeClass(edges.e)).toContain("shared");
    expect(edgeClass(edges.d)).not.toContain("shared");
  });

  it("keep every condition: each labelled edge has its own pill on the shared line, stacked, none on another", () => {
    const doc = v4Parallel(LABELLED);
    const layout = layoutGraph(doc);
    expectCleanLoops(doc, layout);
    const d = layout.forward.get("d")!;
    const e = layout.forward.get("e")!;
    expect(layout.forward.get("f")!.pill, "an edge with no condition has no pill").toBeUndefined();
    expect(d.pill!.x).toBe(e.pill!.x);
    expect(e.pill!.y, "declared order, top to bottom").toBeGreaterThan(d.pill!.y);
    const top = forwardPillOf(d.pill!, edgeText(doc.edges[1]!)!.short);
    const below = forwardPillOf(e.pill!, edgeText(doc.edges[2]!)!.short);
    expect(below.y - (top.y + top.height), "a gap between the two pills").toBeGreaterThanOrEqual(6);
  });

  it("two parallel edges (which dagre drew) are merged the same way, and the same graph lays out the same", () => {
    const doc = graphDoc(steps(), [gedge("n0", "n1"), gedge("n1", "n6", { id: "a", label: "ok" }), gedge("n1", "n6", { id: "b", label: "found = no" }),
      gedge("n6", "n9"), gedge("n1", "n9", { label: "status = open" }), gedge("n9", "n11")]);
    const layout = layoutGraph(doc);
    expectCleanLoops(doc, layout);
    expect(layout.forward.get("b")!.points).toEqual(layout.forward.get("a")!.points);
    expect(layoutGraph(JSON.parse(JSON.stringify(doc)) as typeof doc)).toEqual(layout);
  });

  it("the line is drawn taken when any of its edges was taken; each path and pill keeps its own state", () => {
    const doc = v4Parallel(LABELLED);
    const layout = layoutGraph(doc);
    const edges = Object.fromEntries(flowEdges(doc, overlay(["n0-n1", "e"]), layout).map((edge) => [edge.id, edge.data!]));
    expect([edges.d!.taken, edges.e!.taken, edges.f!.taken], "each edge's own state").toEqual([false, true, false]);
    expect(edges.d!.line, "the line's look").toMatchObject({ drawn: true, taken: true });
    expect(edgeClass(edges.d)).toContain("taken");
    expect(edgeClass(edges.f)).toContain("shared");
  });

  it("two loops back between one pair of steps are not merged (each has its own lane) beside a merged forward pair", () => {
    const loop = (id: string, label: string) => gedge("n9", "n1", { id, label, loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } });
    const doc = graphDoc(steps(), [gedge("n0", "n1"), gedge("n1", "n6", { id: "d" }), gedge("n1", "n6", { id: "e", label: "retry" }), gedge("n6", "n9"),
      gedge("n1", "n9"), gedge("n9", "n11"), loop("back1", "needs work"), loop("back2", "try again")]);
    const layout = layoutGraph(doc);
    expectCleanLoops(doc, layout, true);
    expect(layout.routes.get("back1")!.points).not.toEqual(layout.routes.get("back2")!.points);
  });

  // S2-GRAPH-B's narrow regression (STUDIO-R12 carry): with four or more labelled edges between two steps, a declared
  // loop crossing beside their stack ran across in the room under its upper pills and was drawn under the fourth pill.
  // The shape, minimised from the property generator: Input to Done four times (a tall stack in the middle row), and
  // Draft -> Check with a loop back from Check to Draft beside it.
  it("a declared loop crossing beside a stack of four or more pills goes round the whole stack, under none of its pills", () => {
    const loopBack = gedge("n3", "n2", { id: "back", label: "try again", loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } });
    const stack = ["route = escalate to a senior agent", "tone = ok", "policy = denies", "需要修改"]
      .map((label, index) => gedge("n0", "n4", { id: `p${index}`, localId: `p${index}`, kind: "conditional", label }));
    const doc = graphDoc([gnode("n0", "input"), gnode("n2", "agent"), gnode("n3", "tool"), gnode("n4", "output")], [
      gedge("n0", "n2"), gedge("n2", "n3", { kind: "conditional", label: "policy = denies" }), loopBack,
      gedge("n0", "n3", { kind: "conditional", label: "route = escalate to a senior agent" }), ...stack,
      gedge("n2", "n4", { kind: "conditional", label: "RETRY ON HTTP 5XX" })
    ]);
    const layout = layoutGraph(doc);
    expectCleanLoops(doc, layout, true);
    const loop = layout.routes.get("back")!;
    const pills = stack.map((edge) => forwardPillOf(layout.forward.get(edge.id)!.pill!, edgeText(edge)!.short));
    const crossing = pills.filter((pill) => loop.points.some((point, index) => {
      const next = loop.points[index + 1];
      if (next === undefined) return false;
      const [x1, x2] = [Math.min(point.x, next.x), Math.max(point.x, next.x)];
      const [y1, y2] = [Math.min(point.y, next.y), Math.max(point.y, next.y)];
      return x2 >= pill.x && x1 <= pill.x + pill.width && y2 >= pill.y && y1 <= pill.y + pill.height;
    }));
    expect(crossing, "the loop's line under none of the stack's pills").toEqual([]);
  });

  it("hands loop routing each shared line's stack as one box, and a lone edge's pill as its own", () => {
    const route = (id: string, lead: string | undefined, y: number): ForwardRoute => ({ id, source: "a", target: "b", points: [], pill: { x: 100, y },
      ...(lead === undefined ? {} : { line: { lead, members: [] } }) });
    const box = (r: ForwardRoute) => (r.pill === undefined ? undefined : { x: r.pill.x - 20, y: r.pill.y - 11, width: 40, height: 22 });
    expect(pillStacks([route("a", "a", 50), route("b", "a", 78), route("c", "a", 106), route("lone", undefined, 300)], box)).toEqual([
      { x: 80, y: 39, width: 40, height: 78 }, { x: 80, y: 289, width: 40, height: 22 }
    ]);
  });
});
