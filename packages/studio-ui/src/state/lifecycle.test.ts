// The step headline and the lifecycle view (values left out), on checkpoints shaped like a real run's.
import { describe, expect, it } from "vitest";
import { STUDIO_CANCELLED_STEP_ERROR, type StudioCheckpoint } from "@omega/studio-protocol/client";
import { stepHeadline, stepLifecycle } from "./lifecycle.js";

const checkpoint = (phase: StudioCheckpoint["phase"], completed: string[], scheduled: string[], next: string[], steps: unknown[]): StudioCheckpoint => ({
  id: `c${completed.length}${phase}`, phase, superstep: completed.length, createdAt: "2026-10-13T00:00:00.000Z", completedNodeIds: completed,
  scheduledNodeIds: scheduled, matchedEdgeIds: [], nextNodeIds: next, state: { steps } as never
});

describe("a step as people read it", () => {
  it("says what finished and what is next, or where a run stopped", () => {
    const steps = [checkpoint("after_superstep", ["input"], ["input"], ["route"], []), checkpoint("after_superstep", ["input", "route"], ["route"], ["fast"], [])];
    expect(stepHeadline(steps, 1)).toBe("After step 2 · finished: route · next: fast");
    const failed = [steps[0]!, checkpoint("failed", ["input"], ["charge"], [], [])];
    expect(stepHeadline(failed, 1)).toBe("After step 2 · stopped: charge");
  });

  it("keeps only each step's node, outcome, attempts and time", () => {
    const record = (nodeId: string, status: string, extra: Record<string, unknown> = {}) => ({
      nodeId, kind: "tool", status, superstep: 0, startedAt: "2026-10-13T00:00:00.000Z", endedAt: "2026-10-13T00:00:01.500Z",
      input: { secret: "value" }, output: { big: "value" }, ...extra
    });
    const view = stepLifecycle(checkpoint("failed", ["input"], ["charge"], [], [record("input", "succeeded"), record("charge", "failed", { attempts: 2, error: "no" })]));
    expect(view.steps).toEqual([
      { nodeId: "input", status: "done", attempts: undefined, durationMs: 1500, error: undefined },
      { nodeId: "charge", status: "failed", attempts: 2, durationMs: 1500, error: "no" }
    ]);
    expect(JSON.stringify(view)).not.toContain("value");
  });

  it("calls the step a cancel stopped Cancelled, and a step that failed for its own reason Failed", () => {
    const record = (nodeId: string, error: string) => ({ nodeId, kind: "agent", status: "failed", superstep: 1, startedAt: "", endedAt: "", input: {}, error });
    const view = stepLifecycle(checkpoint("failed", ["input"], ["check", "draft"], [], [
      record("check", "the checker found a problem"), record("draft", STUDIO_CANCELLED_STEP_ERROR)
    ]));
    expect(view.steps.map((row) => [row.nodeId, row.status])).toEqual([["check", "failed"], ["draft", "cancelled"]]);
  });
});
