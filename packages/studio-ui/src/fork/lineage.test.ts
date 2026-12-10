// Where a fork's or replay's steps came from: a record before the lineage's `parentStep` was taken from the parent (and
// edited, for a node edited at the checkpoint's step); every later record is the run's own. The page names the parent
// by its place on the thread, as "a stateless run", or as gone, and says where taken steps' calls and spans are.
import { describe, expect, it } from "vitest";
import type { StudioRunLineage } from "@omega/studio-protocol/client";
import {
  callsLineageWords, footOrigin, nodeOrigins, parentRunOf, parentWords, recordOrigin, traceLineageWords, type ParentRun
} from "./lineage.js";

const lineage = (over: Partial<StudioRunLineage> = {}): StudioRunLineage => ({
  relation: "fork", parentRunId: "run_1", parentCheckpointId: "c1", parentStep: 2, rootRunId: "run_1", editedNodeIds: ["route"],
  inheritedNodeIds: ["input", "route"], reason: null, createdAt: "t", ...over
});
const record = (nodeId: string, superstep: number) => ({ nodeId, superstep });
const RUN_1: ParentRun = { kind: "numbered", runId: "run_1", number: 1 };
// FORK-A: input (step 1) and route (step 2) seeded from run 1, route edited; slow and final executed by the fork.
const forkA = { lineage: lineage(), steps: [record("input", 0), record("route", 1), record("slow", 2), record("final", 3)] } as never;

describe("where a fork's or replay's steps came from", () => {
  it("a record before parentStep is taken (edited when its node was edited at the checkpoint's step); later ones are the run's own", () => {
    expect(recordOrigin(lineage(), record("input", 0))).toBe("inherited");
    expect(recordOrigin(lineage(), record("route", 1))).toBe("edited");
    expect(recordOrigin(lineage(), record("route", 0))).toBe("inherited"); // an earlier step of an edited node was not edited
    expect(recordOrigin(lineage(), record("slow", 2))).toBe("own");
    expect(recordOrigin(lineage({ relation: "replay", editedNodeIds: [], parentStep: 3 }), record("fast", 2))).toBe("inherited");
    expect(recordOrigin(lineage({ relation: "copy", parentStep: null, parentCheckpointId: null }), record("input", 0))).toBe("own");
    expect(recordOrigin(undefined, record("input", 0))).toBe("own");
  });

  it("a node's origins: the steps taken from the parent, and how many the run executed", () => {
    expect(nodeOrigins(forkA, "route")).toEqual({ taken: [{ step: 2, edited: true }], own: 0 });
    expect(nodeOrigins(forkA, "slow")).toEqual({ taken: [], own: 1 });
    expect(nodeOrigins(forkA, "fast")).toEqual({ taken: [], own: 0 });
    // A failed step replayed: the failed attempt at step 3 was taken, the attempt at step 4 is the replay's own.
    const failed = { lineage: lineage({ relation: "replay", editedNodeIds: [], parentStep: 3 }), steps: [record("tool", 2), record("tool", 3)] } as never;
    expect(nodeOrigins(failed, "tool")).toEqual({ taken: [{ step: 3, edited: false }], own: 1 });
  });

  it("names the parent by its place on the thread, as a stateless run, or as gone", () => {
    const threads = { t1: { runs: [{ id: "run_1" }, { id: "run_2" }] } };
    expect(parentRunOf({ threadId: "t1", lineage: lineage() }, threads)).toEqual(RUN_1);
    expect(parentRunOf({ threadId: null, lineage: lineage() }, threads)).toEqual({ kind: "unnumbered", runId: "run_1", stateless: true });
    expect(parentRunOf({ threadId: "t2", lineage: lineage() }, threads)).toEqual({ kind: "unnumbered", runId: "run_1", stateless: false });
    expect(parentRunOf({ threadId: "t1", lineage: lineage({ parentRunId: "run_9" }) }, threads)).toEqual({ kind: "gone", runId: "run_9" });
    expect(parentRunOf({ threadId: "t1" }, threads)).toBeUndefined();
    expect([RUN_1, { kind: "unnumbered", runId: "x", stateless: true }, { kind: "unnumbered", runId: "x", stateless: false }, { kind: "gone", runId: "x" }]
      .map((parent) => parentWords(parent as ParentRun)))
      .toEqual(["run 1", "a stateless run", "the run it came from", "a run no longer on this thread"]);
  });

  it("says where taken steps' calls and spans are, and nothing for a run's own", () => {
    const join = (words: ReturnType<typeof callsLineageWords>, parent = "run 1") => words === undefined ? undefined : `${words.before}${parent}${words.after}`;
    expect(join(callsLineageWords(nodeOrigins(forkA, "route"), RUN_1)))
      .toBe("Step 2 came from run 1, its output edited in this fork. Its calls are on that run.");
    expect(join(callsLineageWords({ taken: [{ step: 2, edited: false }], own: 0 }, RUN_1)))
      .toBe("Step 2 came from run 1 as it was. Its calls are on that run.");
    expect(join(callsLineageWords({ taken: [{ step: 1, edited: false }, { step: 3, edited: false }], own: 1 }, RUN_1)))
      .toBe("Steps 1 and 3 came from run 1 as they were. Their calls are on that run.");
    expect(join(callsLineageWords({ taken: [{ step: 2, edited: false }], own: 0 }, { kind: "gone", runId: "x" }), "a run no longer on this thread"))
      .toBe("Step 2 came from a run no longer on this thread as it was. Its calls were on that run.");
    expect(callsLineageWords({ taken: [], own: 1 }, RUN_1)).toBeUndefined();
    expect(traceLineageWords(lineage(), RUN_1)).toBe("Steps 1–2 came from run 1, route edited in this fork, so their spans are on that run's trace.");
    expect(traceLineageWords(lineage({ relation: "replay", editedNodeIds: [], parentStep: 1 }), RUN_1))
      .toBe("Step 1 came from run 1, so its spans are on that run's trace.");
    expect(traceLineageWords(lineage({ relation: "copy", parentStep: null }), RUN_1)).toBeUndefined();
    expect([footOrigin("edited", RUN_1), footOrigin("inherited", RUN_1), footOrigin("own", RUN_1)])
      .toEqual(["taken from run 1, edited in this fork", "taken from run 1", ""]);
  });
});
