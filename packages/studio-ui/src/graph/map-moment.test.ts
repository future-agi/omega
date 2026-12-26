// The moment the map draws (STUDIO-10X §6.5, G11): the newest point by default, an earlier one only when the strip
// selects an earlier step (so the map and the strip always name the same step), later steps dimmed and a parallel
// peer never; statuses always the shown run's (W7). nodeMomentStep is the step a page selects to show a node's moment.
import { describe, expect, it } from "vitest";
import { applyRunEvent, type RunModel } from "../run/run-model.js";
import { shownRun } from "../run/shown-run.js";
import { mapMoment, nodeMomentStep, stepsNotKept } from "./map-moment.js";
import { flowEdges } from "./flow.js";
import { mapOverlay } from "./map-overlay.js";
import { checkpoint, PAIR, pairDone, ROUTER, routerDone, runView, step } from "./map-test-runs.js";
import { runFromView } from "../run/run-model.js";

const none = { step: undefined, nodeId: undefined };
const FAST_ROUTE = JSON.stringify({ route: "fast" });

describe("the map's moment", () => {
  it("draws the declared graph when no run is shown", () => {
    const moment = mapMoment(undefined, ROUTER, none);
    expect(moment.statuses).toBeUndefined();
    expect(moment.taken.size).toBe(0);
    expect(moment.dimmed.size).toBe(0);
  });

  it("at the newest point: the shown run's own statuses, every edge it took, nothing dimmed", () => {
    const run = routerDone();
    const moment = mapMoment(run, ROUTER, none);
    expect(moment.statuses).toBe(run.nodes);
    expect([...moment.taken].sort()).toEqual(["fast-final", "input-route", "route-fast"]);
    expect(moment.dimmed.size).toBe(0);
    expect(moment.earlierAt).toBeUndefined();
  });

  it("selecting the last step is the newest point (nothing is later)", () => {
    expect(mapMoment(routerDone(), ROUTER, { step: 3, nodeId: undefined }).earlierAt).toBeUndefined();
  });

  it("an earlier step dims what ran only later back to Not run, with the edges taken by then; the note names it as the strip does", () => {
    const moment = mapMoment(routerDone(), ROUTER, { step: 1, nodeId: undefined });
    expect(moment.statuses).toEqual({ input: "done", route: "done" });
    expect([...moment.taken].sort()).toEqual(["input-route", "route-fast"]);
    expect([...moment.dimmed].sort()).toEqual(["fast", "final"]);
    expect(moment.dimmed.has("slow")).toBe(false);
    expect([...moment.records.keys()]).toEqual(["input", "route"]);
    expect(moment.earlierAt).toEqual({ step: 1, count: 4 });
    expect(mapOverlay({ run: routerDone(), graph: ROUTER, selection: { step: 1, nodeId: undefined } }).earlierAt).toBe("step 2 of 4");
  });

  it("at an earlier step the edge the run had taken stays drawn as taken, though the step it leads to ran only later", () => {
    const overlay = mapOverlay({ run: routerDone(), graph: ROUTER, selection: { step: 1, nodeId: undefined } });
    const edges = Object.fromEntries(flowEdges(ROUTER, overlay).map((edge) => [edge.id, edge.data!]));
    expect(edges["route-fast"]).toMatchObject({ taken: true, dimmed: false });
    expect(edges["route-slow"]).toMatchObject({ taken: false, dimmed: false });
    expect(edges["fast-final"]).toMatchObject({ taken: false, dimmed: true });
    expect(edges["slow-final"]).toMatchObject({ taken: false, dimmed: true });
  });

  it("a selected node never moves the moment on its own: the map and the strip stay at the same step", () => {
    const run = routerDone();
    for (const nodeId of ["input", "route", "fast", "final", "slow"]) {
      const moment = mapMoment(run, ROUTER, { step: undefined, nodeId });
      expect(moment.earlierAt, nodeId).toBeUndefined();
      expect(moment.dimmed.size, nodeId).toBe(0);
    }
    const overlay = mapOverlay({ run, graph: ROUTER, selection: { step: undefined, nodeId: "route" } });
    expect(overlay.selectedNodeId).toBe("route");
    expect(overlay.earlierAt).toBeUndefined();
  });

  it("nodeMomentStep: the strip step where a node ran, for a page that selects it; none for the newest point or a turn that goes", () => {
    const run = routerDone();
    expect(nodeMomentStep(run, ROUTER, "route")).toBe(1);
    expect(nodeMomentStep(run, ROUTER, "input")).toBe(0);
    expect(nodeMomentStep(run, ROUTER, "final")).toBeUndefined();
    expect(nodeMomentStep(run, ROUTER, "slow")).toBeUndefined();
    expect(nodeMomentStep(undefined, ROUTER, "route")).toBeUndefined();
    const live = applyRunEvent(runFromView(runView("running", [step("input", "input", 0, { question: "q" })], [checkpoint(0, ["input"], ["input-route"], ["route"])])),
      { kind: "step.started", nodeId: "route" });
    expect(nodeMomentStep(live, ROUTER, "input")).toBeUndefined();
  });

  it("a step that ran side by side with the selected one is never dimmed (same superstep)", () => {
    const moment = mapMoment(pairDone(), PAIR, { step: nodeMomentStep(pairDone(), PAIR, "refund"), nodeId: "refund" });
    expect(moment.dimmed.has("discount")).toBe(false);
    expect(moment.statuses).toMatchObject({ refund: "done", discount: "done" });
    expect([...moment.dimmed].sort()).toEqual(["final", "settle"]);
  });

  it("while the turn still goes, selecting a finished node dims nothing: the step under way stays as the conversation shows it", () => {
    const base = runFromView(runView("running", [step("input", "input", 0, { question: "q" }), step("route", "agent", 1, { content: FAST_ROUTE })], [
      checkpoint(0, ["input"], ["input-route"], ["route"]), checkpoint(1, ["input", "route"], ["input-route", "route-fast"], ["fast"])
    ]));
    const live = applyRunEvent(base, { kind: "step.started", nodeId: "fast" });
    const moment = mapMoment(live, ROUTER, { step: undefined, nodeId: "input" });
    expect(moment.earlierAt).toBeUndefined();
    expect(moment.dimmed.size).toBe(0);
    expect(moment.statuses).toMatchObject({ route: "done", fast: "running" });
    const waiting = shownRun(live, undefined, [{ runId: "run_1", kind: "tool", status: "pending", nodeId: "fast" }]);
    expect(mapMoment(waiting, ROUTER, { step: undefined, nodeId: "route" }).statuses).toMatchObject({ fast: "waiting" });
    // The strip's own step is an explicit choice of moment, in any state.
    expect(mapMoment(live, ROUTER, { step: 0, nodeId: undefined }).earlierAt).toEqual({ step: 0, count: 2 });
  });

  it("a node running now has its taken incoming edge as the running edge", () => {
    const base = runFromView(runView("running", [step("input", "input", 0, { question: "q" })], [checkpoint(0, ["input"], ["input-route"], ["route"])]));
    const live: RunModel = applyRunEvent(base, { kind: "step.started", nodeId: "route" });
    const moment = mapMoment(live, ROUTER, none);
    expect(moment.statuses).toMatchObject({ input: "done", route: "running" });
    expect([...moment.running]).toEqual(["input-route"]);
  });

  it("a step waiting on a person reads Waiting for you on the map, as the shown-run rule says (never Running)", () => {
    const base = runFromView(runView("running", [step("input", "input", 0, { question: "q" })], [checkpoint(0, ["input"], ["input-route"], ["route"])]));
    const live = applyRunEvent(base, { kind: "step.started", nodeId: "route" });
    const shown = shownRun(live, undefined, [{ runId: "run_1", kind: "tool", status: "pending", nodeId: "route" }]);
    const overlay = mapOverlay({ run: shown, graph: ROUTER, selection: none });
    expect(shown?.status).toBe("waiting");
    expect(overlay.statuses?.route).toBe("waiting");
    expect(overlay.running?.size).toBe(0);
  });
});

describe("a turn that kept none of the graph's own steps (a bridged framework's one step)", () => {
  const BRIDGED = { ...ROUTER, kind: "bridge" };
  const oneStep = (status: "succeeded" | "failed" | "running", nodeId = "agent") => runFromView(runView(status, [step(nodeId, "agent", 0, {})], [checkpoint(0, [nodeId], [], [])]));

  it.each(["succeeded", "failed"] as const)("draws the declared graph for one that %s: no card says Not run", (status) => {
    expect(stepsNotKept(oneStep(status), BRIDGED)).toBe(true);
    const overlay = mapOverlay({ run: oneStep(status), graph: BRIDGED, selection: none });
    expect(overlay.statuses).toBeUndefined();
    expect(overlay.runId).toBeDefined();
  });

  it("keeps the statuses while it runs, when a step is the graph's own, and when no step was kept at all", () => {
    expect(mapMoment(oneStep("running"), BRIDGED, none).statuses).toBeDefined();
    expect(mapMoment(oneStep("succeeded", "route"), BRIDGED, none).statuses).toEqual({ route: "done" });
    expect(mapMoment(runFromView(runView("cancelled", [], [])), BRIDGED, none).statuses).toEqual({});
  });

  it.each([
    ["four steps", ["was-input", "was-route", "was-fast", "was-final"]],
    ["one step", ["was-input"]]
  ])("keeps the statuses of an Omega workflow's run that kept %s, all renamed since", (_name, ids) => {
    const run = runFromView(runView("failed", ids.map((id, index) => step(id, "agent", index, {})), [checkpoint(0, ids, [], [])]));
    expect(stepsNotKept(run, ROUTER)).toBe(false);
    expect(mapMoment(run, ROUTER, none).statuses).toBeDefined();
  });
});
