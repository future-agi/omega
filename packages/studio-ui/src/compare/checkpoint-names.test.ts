import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { checkpointNames } from "./checkpoint-compare.js";

const cp = (id: string, superstep: number, phase: StudioCheckpoint["phase"], completedNodeIds: string[]): StudioCheckpoint => ({
  id, superstep, phase, completedNodeIds, createdAt: "2026-11-16T00:00:00Z", scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [], state: {}
});
const step = (nodeId: string, superstep: number) => ({ nodeId, superstep, kind: "tool", status: "succeeded", startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: null });
const finishedRun = [
  cp("c0", -1, "after_superstep", []), cp("c1", 0, "after_superstep", ["input"]), cp("c2", 1, "after_superstep", ["input", "route"]),
  cp("c3", 2, "after_superstep", ["input", "route", "fast_lane"]), cp("c4", 3, "after_superstep", ["input", "route", "fast_lane", "final"]),
  cp("c5", 3, "finished", ["input", "route", "fast_lane", "final"])
];
const view = { steps: [step("input", 0), step("route", 1), step("fast_lane", 2), step("final", 3)] } as unknown as StudioRunView;

describe("checkpoint names", () => {
  it("gives every checkpoint of a finished run its own name", () => {
    const names = [...checkpointNames(finishedRun, view).values()];
    expect(new Set(names).size).toBe(names.length);
  });

  it("says where each one sits in plain words", () => {
    const names = checkpointNames(finishedRun, view);
    expect(names.get("c0")).toBe("Before the first step");
    expect(names.get("c2")).toBe("Step 2 · after Route");
    expect(names.get("c3")).toBe("Step 3 · after Fast lane");
    expect(names.get("c4")).toBe("Step 4 · after Final");
    expect(names.get("c5")).toBe("Step 4 · finished");
  });

  it("does not print the phase or superstep jargon", () => {
    for (const name of checkpointNames(finishedRun, view).values()) expect(name).not.toMatch(/superstep|after_superstep|after superstep/i);
  });

  it("numbers two checkpoints that would still read alike", () => {
    const twins = [cp("a", 1, "waiting", []), cp("b", 1, "waiting", [])];
    expect([...checkpointNames(twins, undefined).values()]).toEqual(["Step 2 · waiting", "Step 2 · waiting (2)"]);
  });
});
