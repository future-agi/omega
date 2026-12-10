// A fork that edits the workflow's input step (Edit state > Fork from here, asNode "input" at superstep 0, values
// {order: "A-2001"} over a parent run with input {order: "A-1042"}) goes by "Fork: order changed at Input" on the Runs
// list, the history and Compare (useBranchNames -> namesOf), the same words the conversation's switcher gives it
// (story/useConversation.ts feeds the same getRun views to forkEdits). The value itself is not part of the name.
// The shapes are the server's: a real /studio/v1 thread state write on the docs refund workflow, trimmed.
import { describe, expect, it } from "vitest";
import type { StudioRunView, StudioThreadRun } from "@omega/studio-protocol/client";
import { namesOf } from "./useBranchNames.js";
import { forkEdits } from "./fork-edits.js";
import { turnsOf } from "../story/turn-model.js";
import { branchName } from "./fork-name.js";

const PARENT = "workflow_run_parent_1042", FORK = "workflow_run_fork_2001";
const CP_PARENT_0 = "workflow_checkpoint_parent_0", CP_PARENT_1 = "workflow_checkpoint_parent_1", CP_FORK_0 = "workflow_checkpoint_fork_0";

const checkpoint = (id: string, phase: string, superstep: number, order: string) => ({
  id, phase, superstep, createdAt: "2026-11-28T15:02:58.000Z", completedNodeIds: ["input"], scheduledNodeIds: [], matchedEdgeIds: [],
  nextNodeIds: ["refund"], state: { input: { order }, nodes: { input: { order } }, steps: {} }
});
const step = (nodeId: string, superstep: number, status: string, input: unknown, output: unknown) => ({
  nodeId, superstep, kind: nodeId === "input" ? "input" : "tool", status, input, output,
  startedAt: "2026-11-28T15:02:58.000Z", endedAt: "2026-11-28T15:02:58.100Z"
});
const base = { workflowId: "refund", traceId: "trace", entryId: "refund", threadId: "thread_refund", createdAt: "2026-11-28T15:02:58.000Z",
  updatedAt: "2026-11-28T15:02:59.000Z", startedAt: "2026-11-28T15:02:58.000Z", endedAt: null, output: null };

const parent = {
  ...base, id: PARENT, status: "waiting", supersteps: 2, lastCheckpointId: CP_PARENT_1,
  steps: [step("input", 0, "succeeded", { order: "A-1042" }, { order: "A-1042" }), step("refund", 1, "waiting", { order: "A-1042" }, null)],
  checkpoints: [checkpoint(CP_PARENT_0, "after_superstep", 0, "A-1042"), checkpoint(CP_PARENT_1, "waiting", 1, "A-1042")]
} as unknown as StudioRunView;

// The fork as the server returns it: its input and its checkpoint carry A-2001; the inherited input step keeps the
// parent's recorded input with its output patched to the edit.
const fork = {
  ...base, id: FORK, status: "paused", supersteps: 1, lastCheckpointId: CP_FORK_0, request: { input: { order: "A-2001" } },
  steps: [step("input", 0, "succeeded", { order: "A-1042" }, { order: "A-2001" })],
  checkpoints: [checkpoint(CP_FORK_0, "after_superstep", 0, "A-2001")],
  lineage: {
    relation: "fork", parentRunId: PARENT, parentCheckpointId: CP_PARENT_0, parentStep: 1, rootRunId: PARENT,
    editedNodeIds: ["input"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-28T15:02:59.004Z"
  }
} as unknown as StudioRunView;

const threadRuns = [
  { id: PARENT, status: "waiting", toolCallWaiting: false },
  { id: FORK, status: "paused", parentRunId: PARENT, relation: "fork", toolCallWaiting: false }
] as unknown as StudioThreadRun[];

const views = new Map<string, StudioRunView>([[PARENT, parent], [FORK, fork]]);

describe("an input-edited fork's name on the Runs list, history and Compare", () => {
  it("says the order changed at Input, and the original stays Original", () => {
    const places = namesOf({ threads: new Map([["thread_refund", threadRuns]]), views });
    expect(places.get(FORK)?.name).toBe("Branch 2 · Fork: order changed at Input");
    expect(places.get(PARENT)?.name).toBe("Branch 1 · Original");
    expect(places.get(FORK)?.turn).toBe(1);
  });

  it("shows neither the edited value nor the parent's", () => {
    const name = namesOf({ threads: new Map([["thread_refund", threadRuns]]), views }).get(FORK)?.name ?? "";
    expect(name).not.toContain("A-2001");
    expect(name).not.toContain("A-1042");
  });

  it("matches the conversation switcher's name for the same views", () => {
    const switcher = turnsOf([
      { id: PARENT, createdMs: 1, relation: undefined },
      { id: FORK, createdMs: 2, parentRunId: PARENT, relation: "fork", editedNodeIds: ["input"], parentStep: 1, edits: forkEdits(fork, parent) }
    ]);
    const version = switcher[0]!.versions.find((item) => item.runId === FORK)!;
    const places = namesOf({ threads: new Map([["thread_refund", threadRuns]]), views });
    expect(places.get(FORK)?.name).toBe(branchName(version, switcher[0]!.versions.length));
  });

  it("reads the edit from the input step's checkpoint values, keyed under the step", () => {
    expect(forkEdits(fork, parent)).toEqual([{ key: "input.order", value: "A-2001" }]);
  });
});
