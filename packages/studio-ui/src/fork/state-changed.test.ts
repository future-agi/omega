// The "State changed" lines of a forked run: the parent's checkpoint compared with the new run's checkpoint at that step.
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioRunLineage } from "@omega/studio-protocol/client";
import { stateChanges, valueWords } from "./StateChanged.js";

const cp = (id: string, superstep: number, state: StudioCheckpoint["state"]): StudioCheckpoint => ({
  id, superstep, phase: "after_superstep", createdAt: "2026-11-24T00:00:00Z", completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: ["out"],
  matchedEdgeIds: [], state
});
const lineage = (editedNodeIds: string[]): StudioRunLineage => ({
  relation: "fork", parentRunId: "run-1", parentCheckpointId: "p1", parentStep: 2, rootRunId: "run-1",
  editedNodeIds, inheritedNodeIds: [], reason: null, createdAt: "2026-11-24T00:00:00Z"
});
const parent = { checkpoints: [cp("p0", 0, {}), cp("p1", 1, { nodes: { fast: { content: "old", id: "x" } }, state: { log: ["seed"], title: "Draft" } })] };

describe("which later step read an edited key", () => {
  const step = (nodeId: string, superstep: number, input: unknown) => ({ nodeId, kind: "tool", status: "succeeded", superstep, startedAt: "", endedAt: "", input }) as never;
  const edited = { checkpoints: [cp("c1", 1, { nodes: { fast: { content: "new", id: "x" } }, state: { log: ["seed", "more"], title: "Draft" } })] };
  it("names the later step whose recorded input holds the edited key with its new value", () => {
    const child = { ...edited, lineage: lineage(["fast"]), steps: [step("fast", 1, {}), step("out", 2, { content: "new" }), step("late", 3, { log: ["seed", "more"] })] };
    expect(stateChanges(child, parent)).toEqual([
      { key: "fast.content", value: "new", readBy: ["out"] }, { key: "log", value: ["seed", "more"], readBy: ["late"] }]);
  });
  it("makes no claim when no recorded input shows the key, shows it with another value, or the step ran before the edit", () => {
    const child = { ...edited, lineage: lineage(["fast"]), steps: [step("early", 0, { content: "new" }), step("out", 2, { content: "old" }), step("other", 3, "text"), step("none", 3, null)] };
    expect(stateChanges(child, parent)).toEqual([{ key: "fast.content", value: "new" }, { key: "log", value: ["seed", "more"] }]);
  });
});

describe("what a state edit changed", () => {
  it("names each changed key of an edited node's output and each changed channel, with its new value", () => {
    const child = { lineage: lineage(["fast"]), checkpoints: [cp("c1", 1, { nodes: { fast: { content: "new", id: "x" } }, state: { log: ["seed", "more"], title: "Draft" } })] };
    expect(stateChanges(child, parent)).toEqual([{ key: "fast.content", value: "new" }, { key: "log", value: ["seed", "more"] }]);
  });
  it("says nothing for a replay, a run without its parent read, or an unchanged edit", () => {
    const same = { checkpoints: [cp("c1", 1, parent.checkpoints[1]!.state)] };
    expect(stateChanges({ ...same, lineage: { ...lineage([]), relation: "replay" } }, parent)).toEqual([]);
    expect(stateChanges({ ...same, lineage: lineage(["fast"]) }, undefined)).toEqual([]);
    expect(stateChanges({ ...same, lineage: lineage(["fast"]) }, parent)).toEqual([]);
  });
  it("shortens a long value and names a removed key", () => {
    expect(valueWords("a".repeat(300))).toHaveLength(120);
    expect(valueWords(undefined)).toBe("(removed)");
  });
});
