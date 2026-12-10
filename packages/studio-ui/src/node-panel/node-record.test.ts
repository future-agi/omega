// What a node did in a run: its record as of a step, its declared attempts, and the state around a failure,
// on the shapes a real checkout run (a tool step retried once, then failed) records.
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphNode, StudioRunView } from "@omega/studio-protocol/client";
import { attemptLine, declaredAttempts, failureState, nodeRecord } from "./node-record.js";

const node = (config: Record<string, unknown> | null): StudioGraphNode => ({
  id: "charge", localId: "charge", parentId: null, depth: 0, kind: "tool", label: null, description: null, config: config as never, fingerprint: "x", subgraph: null
});
const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number): StudioCheckpoint => ({
  id, phase, superstep, createdAt: "2026-10-13T00:00:00.000Z", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { at: id }
});
const step = (nodeId: string, superstep: number, extra: Record<string, unknown> = {}) => ({
  nodeId, kind: "tool", status: "succeeded", superstep, startedAt: "2026-10-13T00:00:00.000Z", endedAt: "2026-10-13T00:00:00.002Z", input: {}, ...extra
});

describe("a node's record in a run", () => {
  it("is its newest step up to the selected step", () => {
    const view = { steps: [step("a", 0), step("a", 2, { output: 2 })] } as unknown as StudioRunView;
    expect(nodeRecord(view, "a", undefined)?.superstep).toBe(2);
    expect(nodeRecord(view, "a", cp("c1", "after_superstep", 1))?.superstep).toBe(0);
    expect(nodeRecord(view, "b", undefined)).toBeUndefined();
  });

  it("reads declared attempts as the runner does, and says which attempt failed", () => {
    expect(declaredAttempts(node({ tool: "charge_card", retry: { maxAttempts: 2 } }))).toBe(2);
    expect(declaredAttempts(node({ maxAttempts: 40 }))).toBe(10);
    expect(declaredAttempts(node(null))).toBe(1);
    const failed = step("charge", 1, { status: "failed", attempts: 2, error: "Card declined" }) as never;
    expect(attemptLine(failed, node({ retry: { maxAttempts: 2 } }))).toBe("Attempt 2 of 2");
    expect(attemptLine(failed, node(null))).toBe("Attempt 2");
  });

  it("finds the state around a failure: the failed checkpoint, else the last one before it", () => {
    const failed = step("charge", 1, { status: "failed" }) as never;
    expect(failureState([cp("c0", "after_superstep", 0), cp("c1", "failed", 1)], failed)?.id).toBe("c1");
    expect(failureState([cp("c0", "after_superstep", 0)], failed)?.id).toBe("c0");
    expect(failureState([], failed)).toBeUndefined();
  });
});
