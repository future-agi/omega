// The map in preview mode (plan-preview.ts): the plan's reused steps, its edited steps and those that run again with new
// settings, and the steps it no longer runs, laid over the turn's map; nothing is drawn as running. On the cards (through
// the canvas model and the card's words, as drawn), a step that runs again says ↻ "Will run" (never "Not run" or Done),
// one the plan no longer reaches says "Won't run", and the edges the new path takes and leaves carry the plan's mark.
import { describe, expect, it } from "vitest";
import type { StudioForkPlan } from "@omega/studio-protocol/client";
import { cardLook } from "../graph/card-look.js";
import { flowEdges, flowNodes, type CanvasOverlay } from "../graph/flow.js";
import { layoutGraph } from "../graph/layout.js";
import { ROUTER } from "../graph/map-test-runs.js";
import { withPlanPreview } from "./plan-preview.js";

const overlay: CanvasOverlay = {
  statuses: { input: "done", route: "done", fast: "done", final: "done" }, taken: new Set(["e1", "e2", "e3"]), selectedNodeId: "route",
  running: new Set(["e2"]), earlierAt: "step 1 of 3", cards: new Map([["route", { preview: "route: fast" }], ["input", { preview: "q" }]]) as unknown as NonNullable<CanvasOverlay["cards"]>
};
const edges = [{ id: "e1", source: "input", target: "route" }, { id: "e2", source: "route", target: "fast" }, { id: "e3", source: "fast", target: "final" }];
const plan = (over: Partial<StudioForkPlan>): StudioForkPlan => ({
  kind: "replay", runId: "r", checkpointId: "c", step: 2, editedNodeIds: [], inheritedNodeIds: ["input"], reroute: { removedEdgeIds: [], addedEdgeIds: [] },
  frontier: ["route"], wasFrontier: ["route"], willRun: ["route", "fast", "final"], nowUnreachable: [], inheritedDecisions: [], droppedDecisions: [],
  drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: [], ...over
});

describe("the map in preview mode", () => {
  it("marks reused, edited and re-set steps and fades what no longer runs; nothing runs", () => {
    const fork = withPlanPreview(overlay, plan({ kind: "fork", editedNodeIds: ["route"], inheritedNodeIds: ["input", "route"], willRun: ["slow", "final"], nowUnreachable: ["fast"] }), edges);
    expect([...fork.edited!]).toEqual(["route"]);
    expect([...fork.inherited!]).toEqual(["input"]);
    expect([...fork.dimmed!]).toEqual(["fast"]);
    expect([...fork.running!]).toEqual([]);
    expect(fork.earlierAt).toBeUndefined();
    // The old path is not lit: only the edge between the two reused steps stays taken; Final runs again (not-run: no output from before).
    expect([...fork.taken]).toEqual(["e1"]);
    expect(fork.statuses).toMatchObject({ input: "done", route: "done", final: "not-run" });
    const settings = withPlanPreview(overlay, plan({ settings: { preset: null, was: null, changedNodeIds: ["route"] } }), edges);
    expect([...settings.edited!]).toEqual(["route"]);
    expect([...settings.inherited!]).toEqual(["input"]);
    // Route runs again with new settings: no output or time from before (its card says Will run, below).
    expect(settings.statuses).toMatchObject({ input: "done", route: "not-run", fast: "not-run" });
    expect(settings.cards?.has("route")).toBe(false);
    expect(settings.cards?.has("input")).toBe(true);
    expect([...settings.taken]).toEqual([]);
    expect([...settings.plan!.willRun]).toEqual(["route", "fast", "final"]);
  });

  it("cards say Will run (↻) and Won't run in words, and the new path's edges are dotted, the old path's struck", () => {
    const done = { statuses: { input: "done", route: "done", fast: "done", final: "done" }, taken: new Set(["input-route", "route-fast", "fast-final"]), selectedNodeId: undefined } as CanvasOverlay;
    const fork = withPlanPreview(done, plan({
      kind: "fork", editedNodeIds: ["route"], inheritedNodeIds: ["input", "route"], willRun: ["slow", "final"], nowUnreachable: ["fast"],
      reroute: { removedEdgeIds: ["route-fast"], addedEdgeIds: ["route-slow"] }
    }), ROUTER.edges);
    const nodes = flowNodes(ROUTER, layoutGraph(ROUTER), fork, () => undefined);
    const look = (id: string) => cardLook(nodes.find((node) => node.id === id)!.data);
    expect(look("final")).toMatchObject({ look: { word: "Will run" }, glyph: "↻", status: "not-run", time: undefined });
    expect(look("slow")).toMatchObject({ look: { word: "Will run" }, glyph: "↻" });
    expect(look("fast").look?.word).toBe("Won't run");
    expect(look("input").look?.word).toBe("Reused");
    expect(look("route").marks).toEqual([{ kind: "edited", text: "◆ Edited" }]);
    expect(nodes.find((node) => node.id === "final")!.ariaLabel).toBe("Final, output node, will run");
    const plans = Object.fromEntries(flowEdges(ROUTER, fork).map((edge) => [edge.id, edge.data?.plan]));
    expect(plans).toMatchObject({ "route-slow": "added", "route-fast": "removed", "input-route": undefined });
    // Outside a preview nothing carries a plan mark.
    expect(flowNodes(ROUTER, layoutGraph(ROUTER), done, () => undefined).every((node) => node.data.plan === undefined)).toBe(true);
  });
});
