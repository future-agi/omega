import { describe, expect, it } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { compareRuns } from "./run-compare.js";

type Step = StudioRunView["steps"][number];
const step = (nodeId: string, superstep: number, output?: unknown, input: unknown = null): Step => ({
  nodeId, superstep, kind: "tool", status: "succeeded", startedAt: "2026-11-16T00:00:00Z",
  endedAt: "2026-11-16T00:00:01Z", input, ...(output === undefined ? {} : { output })
}) as Step;
const fork: StudioRunLineage = {
  relation: "fork", parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 2,
  rootRunId: "parent", editedNodeIds: ["route"], inheritedNodeIds: ["input"], reason: null,
  createdAt: "2026-11-16T00:00:02Z"
};
const view = (steps: readonly Step[], lineage?: StudioRunLineage): StudioRunView => ({
  id: lineage === undefined ? "parent" : "child", steps, checkpoints: [], threadId: "thread", status: "succeeded",
  ...(lineage === undefined ? {} : { lineage })
}) as unknown as StudioRunView;

describe("compareRuns", () => {
  it("compares a fork's edited route and labels an inherited step kept", () => {
    const parent = view([step("input", 0, { question: "Hello" }), step("route", 1, { next: "left", score: 1 })]);
    const child = view([step("input", 0, { question: "Hello" }), step("route", 1, { next: "right", score: 1 })], fork);
    const rows = compareRuns(parent, child);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ nodeId: "input", occurrence: 1, kind: "unchanged", kept: true, changedKeys: [] });
    expect(rows[1]).toMatchObject({ nodeId: "route", occurrence: 1, kind: "changed", kept: false,
      before: { next: "left", score: 1 }, after: { next: "right", score: 1 }, changedKeys: ["next"] });
    expect(parent.steps[1]!.output).toEqual({ next: "left", score: 1 });
  });

  it("lists steps only in this run and only in the run it came from", () => {
    const rows = compareRuns(view([step("left", 2, "old")]), view([step("right", 2, "new")], fork));
    expect(rows.map(({ nodeId, kind, occurrence }) => ({ nodeId, kind, occurrence }))).toEqual([
      { nodeId: "right", kind: "only-child", occurrence: 1 },
      { nodeId: "left", kind: "only-parent", occurrence: 1 }
    ]);
    expect(rows.every((row) => !row.kept)).toBe(true);
  });

  it("matches repeated occurrences by node rather than superstep or array position", () => {
    const parent = view([step("route", 0, "a"), step("other", 1, 0), step("route", 2, "b"), step("route", 3, "c")]);
    const child = view([step("other", 0, 0), step("route", 5, "a"), step("route", 6, "edited")], fork);
    expect(compareRuns(parent, child).map(({ nodeId, occurrence, kind }) => [nodeId, occurrence, kind])).toEqual([
      ["other", 1, "unchanged"], ["route", 1, "unchanged"], ["route", 2, "changed"], ["route", 3, "only-parent"]
    ]);
  });

  it("does not mark a later own occurrence of an inherited node kept", () => {
    const steps = [step("input", 0, "same"), step("input", 3, "same")];
    expect(compareRuns(view(steps), view(steps, fork)).map((row) => row.kept)).toEqual([true, false]);
  });

  it("treats reordered object keys as unchanged but detects array order and nested changes", () => {
    const parent = view([step("route", 1, { a: 1, b: { x: 2, y: 3 }, list: [1, 2] })]);
    const reordered = view([step("route", 1, { list: [1, 2], b: { y: 3, x: 2 }, a: 1 })], fork);
    expect(compareRuns(parent, reordered)[0]!.kind).toBe("unchanged");
    const changed = view([step("route", 1, { a: 1, b: { x: 9, y: 3 }, list: [2, 1] })], fork);
    expect(compareRuns(parent, changed)[0]!.changedKeys).toEqual(["b", "list"]);
  });

  it("marks added and removed top-level keys including escaped and prototype-like keys", () => {
    const before = { removed: 1, 'quote"key': 1, ["__proto__"]: 1, constructor: 1 };
    const after = { added: 2, 'quote"key': 2, ["__proto__"]: 2, constructor: 2 };
    expect(compareRuns(view([step("route", 1, before)]), view([step("route", 1, after)], fork))[0]!.changedKeys)
      .toEqual(["removed", 'quote"key', "__proto__", "constructor", "added"]);
  });

  it("keeps missing output distinct from null and compares scalar outputs", () => {
    const parent = view([step("missing", 0), step("scalar", 1, false), step("same", 2)]);
    const child = view([step("missing", 0, null), step("scalar", 1, true), step("same", 2)], fork);
    expect(compareRuns(parent, child).map((row) => row.kind)).toEqual(["changed", "changed", "unchanged"]);
  });

  it("does not use inherited output fields on a step record", () => {
    const childStep = Object.assign(Object.create({ output: "not an output" }), step("route", 0)) as Step;
    expect(compareRuns(view([step("route", 0)]), view([childStep], fork))[0]!.kind).toBe("unchanged");
  });

  it("labels replay inheritance kept but not steps in a copy or a whole-run replay", () => {
    const steps = [step("input", 0, 1)];
    for (const relation of ["fork", "replay"] as const) {
      expect(compareRuns(view(steps), view(steps, { ...fork, relation }))[0]!.kept).toBe(true);
    }
    for (const relation of ["copy", "replay"] as const) {
      expect(compareRuns(view(steps), view(steps, { ...fork, relation, parentStep: null }))[0]!.kept).toBe(false);
    }
  });

  it("handles empty runs and arbitrary node identifiers without collisions", () => {
    expect(compareRuns(view([]), view([], fork))).toEqual([]);
    const steps = [step("__proto__", 0, 1), step("constructor", 1, 2), step("route:1", 2, 3), step("route", 3, 4)];
    expect(compareRuns(view(steps), view(steps, fork)).map((row) => row.kind))
      .toEqual(["unchanged", "unchanged", "unchanged", "unchanged"]);
  });

  it("reads a step as changed when its input was edited even though its output came out the same", () => {
    const parent = view([step("input", 0, { ok: true }, { question: "Hello" }), step("route", 1, "same", "same")]);
    const child = view([step("input", 0, { ok: true }, { question: "Hello, edited" }), step("route", 1, "same", "same")], { ...fork, parentStep: 0, editedNodeIds: [] });
    const rows = compareRuns(parent, child);
    expect(rows[0]).toMatchObject({ nodeId: "input", kind: "changed", inputChanged: true, beforeInput: { question: "Hello" }, afterInput: { question: "Hello, edited" } });
    expect(rows[1]).toMatchObject({ nodeId: "route", kind: "unchanged", inputChanged: false });
  });
});
