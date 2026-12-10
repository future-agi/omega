// The run model, fed the frame sequences a real omega dev sends (recorded from the built CLI on the fixture's
// `router` entry: a full run, and a cancel during `route`). No model or server is involved.
import { describe, expect, it } from "vitest";
import { STUDIO_CANCELLED_STEP_ERROR, STUDIO_WORKER_EXIT_PREFIX, type StudioCheckpoint, type StudioRunView } from "@omega/studio-protocol/client";
import { parseRunFrame } from "../stream/frames.js";
import { applyRunEvent, followedRun, runFromView, startingRun, statusesAtCheckpoint, stepCheckpoints, type RunModel } from "./run-model.js";

const checkpoint = (id: string, phase: StudioCheckpoint["phase"], completed: string[], matched: string[], next: string[]): StudioCheckpoint => ({
  id, phase, superstep: completed.length, createdAt: "2026-10-13T00:00:00.000Z", completedNodeIds: completed, scheduledNodeIds: next,
  matchedEdgeIds: matched, nextNodeIds: next, state: {}
});
const frame = (kind: string, data: Record<string, unknown> = {}) => parseRunFrame({ event: kind, data: JSON.stringify({ kind, ...data }) });
const feed = (model: RunModel, frames: ReturnType<typeof frame>[]) => frames.reduce(applyRunEvent, model);
/** A `workflow.step.failed` frame as omega dev sends it: the node, and its step record with the runner's error. */
const failed = (nodeId: string, error: string) => frame("workflow.step.failed", { nodeId, error, step: { nodeId, status: "failed", error } });

describe("the run model", () => {
  it("shows a node Running only from its step.started frame and Done from its step.finished frame", () => {
    let model = feed(startingRun("run-1"), [frame("workflow.started"), frame("workflow.step.started", { nodeId: "input" })]);
    expect(model.status).toBe("running");
    expect(model.nodes).toEqual({ input: "running" });
    model = feed(model, [
      frame("workflow.step.finished", { nodeId: "input", step: { status: "succeeded" } }),
      frame("workflow.checkpointed", { checkpoint: checkpoint("c1", "after_superstep", ["input"], ["input-route"], ["route"]) }),
      frame("workflow.step.started", { nodeId: "route" })
    ]);
    expect(model.nodes).toEqual({ input: "done", route: "running" });
    expect(model.nodes.fast).toBeUndefined();
    model = feed(model, [frame("workflow.step.finished", { nodeId: "route", step: { status: "succeeded" } }), frame("studio.end", { status: "succeeded" })]);
    expect(model).toMatchObject({ status: "succeeded", nodes: { input: "done", route: "done" } });
    expect(model.checkpoints.map((item) => item.id)).toEqual(["c1"]);
  });

  it("settles a cancel during route as Cancelled, never Failed (the runner reports the aborted attempt as failed)", () => {
    const model = feed(startingRun("run-2"), [
      frame("workflow.step.started", { nodeId: "input" }), frame("workflow.step.finished", { nodeId: "input", step: { status: "succeeded" } }),
      frame("workflow.step.started", { nodeId: "route" }), frame("studio.replayed"), failed("route", STUDIO_CANCELLED_STEP_ERROR),
      frame("workflow.failed"), frame("studio.end", { status: "cancelled" })
    ]);
    expect(model).toMatchObject({ status: "cancelled", replayed: true, nodes: { input: "done", route: "cancelled" } });
  });

  it("makes only the step the cancel stopped Cancelled: a node that failed for its own reason stays Failed", () => {
    // Two nodes in one step: `check` fails on its own, then the cancel stops `draft` (recorded from Studio's runner).
    const live = feed(startingRun("run-5"), [
      frame("workflow.step.started", { nodeId: "check" }), frame("workflow.step.started", { nodeId: "draft" }),
      failed("check", "the checker found a problem"), failed("draft", STUDIO_CANCELLED_STEP_ERROR),
      frame("workflow.failed"), frame("studio.end", { status: "cancelled" })
    ]);
    expect(live.nodes).toEqual({ check: "failed", draft: "cancelled" });
    // The story's executions (one per node and superstep) say the same once the run ends: never Failed made Cancelled.
    expect(live.executions?.map((item) => [item.nodeId, item.status])).toEqual([["check", "failed"], ["draft", "cancelled"]]);
    // A node that failed earlier, and one the run's end finds still running.
    const earlier = feed(startingRun("run-6"), [
      frame("workflow.step.started", { nodeId: "lookup" }), failed("lookup", "lookup timed out"),
      frame("workflow.step.started", { nodeId: "fallback" }), frame("studio.end", { status: "cancelled" })
    ]);
    expect(earlier.nodes).toEqual({ lookup: "failed", fallback: "cancelled" });
    expect(earlier.executions?.map((item) => [item.nodeId, item.status])).toEqual([["lookup", "failed"], ["fallback", "cancelled"]]);
    // The same run read whole from the server.
    const step = (nodeId: string, status: string, error?: string) => ({ nodeId, kind: "agent", status, superstep: 1, startedAt: "", endedAt: "", input: {}, ...(error === undefined ? {} : { error }) });
    const view = {
      id: "run-5", workflowId: "parallel", traceId: "t", createdAt: "", updatedAt: "", startedAt: "", endedAt: "", output: null, supersteps: 2,
      threadId: null, entryId: "parallel", status: "cancelled",
      steps: [step("input", "succeeded"), step("check", "failed", "the checker found a problem"), step("draft", "failed", STUDIO_CANCELLED_STEP_ERROR)],
      checkpoints: [checkpoint("c1", "after_superstep", ["input"], ["input-check", "input-draft"], ["check", "draft"]), checkpoint("c2", "failed", ["input"], [], [])]
    };
    expect(runFromView(view as unknown as StudioRunView).nodes).toEqual({ input: "done", check: "failed", draft: "cancelled" });
  });

  it("shows the step omega dev's stop cut off Interrupted, never Failed, live and read whole, and Done once Continue ran it again", () => {
    // Recorded on the Support sample: SIGTERM to omega dev while Draft reply runs; core fails it with the worker's exit.
    const exit = `Workflow run was aborted: ${STUDIO_WORKER_EXIT_PREFIX}4811) stopped with omega dev; the run is interrupted and Continue finishes it from its last saved point.`;
    const live = feed(startingRun("run-7"), [
      frame("workflow.step.started", { nodeId: "lookup" }), frame("workflow.step.finished", { nodeId: "lookup", step: { status: "succeeded" } }),
      frame("workflow.step.started", { nodeId: "draft" }), failed("draft", exit), frame("studio.end", { status: "interrupted" })
    ]);
    expect(live.nodes).toEqual({ lookup: "done", draft: "interrupted" });
    expect(live.executions?.map((item) => [item.nodeId, item.status])).toEqual([["lookup", "done"], ["draft", "interrupted"]]);
    const step = (nodeId: string, status: string, error?: string) => ({ nodeId, kind: "agent", status, superstep: 1, startedAt: "", endedAt: "", input: {}, ...(error === undefined ? {} : { error }) });
    const base = { id: "run-7", workflowId: "support", traceId: "t", createdAt: "", updatedAt: "", startedAt: "", endedAt: "", output: null, supersteps: 2,
      threadId: null, entryId: "support", checkpoints: [] };
    const stopped = { ...base, status: "interrupted", steps: [step("lookup", "succeeded"), step("draft", "failed", exit)] };
    expect(runFromView(stopped as unknown as StudioRunView).nodes).toEqual({ lookup: "done", draft: "interrupted" });
    // Continue ran Draft reply again and the turn finished: the node is Done, and a step's own failure stays Failed.
    const continued = { ...base, status: "succeeded", steps: [...stopped.steps, step("draft", "succeeded")] };
    expect(runFromView(continued as unknown as StudioRunView).nodes).toEqual({ lookup: "done", draft: "done" });
    const own = { ...base, status: "failed", steps: [step("lookup", "succeeded"), step("draft", "failed", "The CRM did not answer.")] };
    expect(runFromView(own as unknown as StudioRunView).nodes).toEqual({ lookup: "done", draft: "failed" });
  });

  it("marks what was running Interrupted or Paused when the run stops that way, and ignores unknown frames", () => {
    const running = feed(startingRun("run-3"), [frame("workflow.step.started", { nodeId: "route" }), frame("something.new", { nodeId: "route" })]);
    expect(feed(running, [frame("studio.end", { status: "interrupted" })]).nodes).toEqual({ route: "interrupted" });
    expect(feed(running, [frame("studio.end", { status: "paused" })]).nodes).toEqual({ route: "paused" });
    expect(parseRunFrame({ event: "x", data: "not json" })).toEqual({ kind: "ignored" });
  });

  it("keeps each execution the stream told of, in order, once (a replayed frame changes nothing), and settles them with the run", () => {
    const frames = [
      frame("workflow.step.started", { nodeId: "input", superstep: 0 }), frame("workflow.step.finished", { nodeId: "input", superstep: 0, step: { status: "succeeded" } }),
      frame("workflow.step.started", { nodeId: "review", superstep: 1 }), frame("workflow.step.waiting", { nodeId: "review", superstep: 1 }),
      frame("workflow.step.started", { nodeId: "review", superstep: 2 })
    ];
    const model = feed(startingRun("run-5"), [...frames, ...frames]);
    expect(model.executions).toEqual([
      { nodeId: "input", superstep: 0, status: "done" }, { nodeId: "review", superstep: 1, status: "waiting" }, { nodeId: "review", superstep: 2, status: "running" }
    ]);
    expect(feed(model, [frame("studio.end", { status: "cancelled" })]).executions!.map((item) => item.status)).toEqual(["done", "waiting", "cancelled"]);
    // A run read whole has no executions of its own (the view is its record); one about to be followed starts with none.
    expect(runFromView({ id: "r", status: "succeeded", steps: [], checkpoints: [] } as unknown as StudioRunView).executions).toBeUndefined();
    expect(followedRun({ id: "r", status: "running", steps: [], checkpoints: [] } as unknown as StudioRunView).executions).toEqual([]);
  });

  it("derives statuses from a stored run: steps, then what an interrupted or cancelled run left open", () => {
    const base = {
      id: "run-4", workflowId: "router", traceId: "t", createdAt: "", updatedAt: "", startedAt: "", endedAt: null, output: null, supersteps: 1,
      threadId: null, entryId: "router"
    };
    const steps = [{ nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: "", endedAt: "", input: {} }];
    const interrupted = { ...base, status: "interrupted", steps, checkpoints: [checkpoint("c1", "after_superstep", ["input"], ["input-route"], ["route"])] };
    expect(runFromView(interrupted as unknown as StudioRunView).nodes).toEqual({ input: "done", route: "interrupted" });
    const cancelledSteps = [...steps, { ...steps[0]!, nodeId: "route", kind: "agent", status: "failed", error: STUDIO_CANCELLED_STEP_ERROR }];
    const cancelled = { ...interrupted, status: "cancelled", steps: cancelledSteps };
    expect(runFromView(cancelled as unknown as StudioRunView).nodes).toEqual({ input: "done", route: "cancelled" });
    // A step still recorded as waiting for a person, in a run that ended, waits for no one (the story's row says the same).
    const waitingSteps = [...steps, { ...steps[0]!, nodeId: "route", kind: "approval", status: "waiting" }];
    for (const [status, word] of [["cancelled", "cancelled"], ["failed", "cancelled"], ["interrupted", "interrupted"], ["waiting", "waiting"]] as const) {
      expect(runFromView({ ...interrupted, status, steps: waitingSteps } as unknown as StudioRunView).nodes.route, status).toBe(word);
    }
  });

  it("gives one dot per step (not the finished copy) and an earlier step's statuses", () => {
    const checkpoints = [
      checkpoint("c1", "after_superstep", ["input"], ["input-route"], ["route"]),
      checkpoint("c2", "after_superstep", ["input", "route"], ["input-route", "route-fast"], ["fast"]),
      checkpoint("c3", "finished", ["input", "route"], ["input-route", "route-fast"], [])
    ];
    expect(stepCheckpoints({ checkpoints }).map((item) => item.id)).toEqual(["c1", "c2"]);
    expect(statusesAtCheckpoint(checkpoints[0]!)).toEqual({ input: "done" });
  });
});
