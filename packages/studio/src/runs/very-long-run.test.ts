// What a very long run keeps: a run too large for its worker to return keeps its stored steps and checkpoints
// (runs/too-large-run.ts), and its record is saved without second copies of its checkpoints (runs/long-run-record.ts).
import { describe, expect, it } from "vitest";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowRunOutput,
  AgentWorkflowStepResult,
  JsonObject,
  WorkflowRunCreate,
  WorkflowRunRecord,
} from "@omega/core";
import { runResultTooLargeMessage } from "../worker/exec.js";
import { withIndexedCheckpoints } from "./completed-checkpoints.js";
import { markCheckpointsStored, recordToSave } from "./long-run-record.js";
import { holdsCheckpoints, recordedProgress } from "./recorded-progress.js";
import { keepTooLargeRun } from "./too-large-run.js";

const AT = "2026-12-25T00:00:00.000Z";

const checkpoint = (at: number, nextNodeIds = ["loop"]): AgentWorkflowCheckpoint => ({
  id: `c${at}`,
  phase: "after_superstep",
  superstep: at,
  createdAt: AT,
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds,
  state: { page: "x".repeat(1000) },
});
const step = (at: number): AgentWorkflowStepResult => ({
  nodeId: "loop",
  kind: "tool",
  status: "succeeded",
  superstep: at,
  startedAt: AT,
  endedAt: AT,
  input: {},
  output: at,
});

const failed = (over: Partial<AgentWorkflowRunOutput> = {}): AgentWorkflowRunOutput => ({
  id: "run",
  workflowId: "flow",
  traceId: "trace",
  status: "failed",
  startedAt: AT,
  endedAt: AT,
  supersteps: 0,
  output: { error: runResultTooLargeMessage(270 * 1024 * 1024) },
  steps: [],
  checkpoints: [],
  ...over,
});

describe("a run too large for its worker to return", () => {
  const recorded = {
    steps: [step(1), step(2), step(3)],
    checkpoints: [checkpoint(0), checkpoint(1), checkpoint(2)],
  };

  it("keeps what Studio stored of it and names its last step, its last checkpoint and the fork", () => {
    const kept = keepTooLargeRun(failed(), recorded, true);
    expect(kept).toMatchObject({
      status: "failed",
      supersteps: 3,
      steps: recorded.steps,
      checkpoints: recorded.checkpoints,
    });
    expect(kept.output).toEqual({
      error:
        "run result too large to return (270.0 MB; the limit is 256 MB). The run stopped there and keeps its 3 steps and 3 checkpoints; " +
        'the last step is "loop". Fork the run from its last checkpoint, c2, to go on from there.',
    });
  });

  it("names no fork where there is none to make", () => {
    const text = (given: Parameters<typeof keepTooLargeRun>) =>
      (keepTooLargeRun(...given).output as { error: string }).error;
    expect(text([failed(), recorded, false])).toMatch(
      /the last step is "loop"\. The last checkpoint is c2\.$/,
    );
    expect(text([failed(), { steps: [step(1)], checkpoints: [checkpoint(1, [])] }, true])).toMatch(
      /its 1 step and 1 checkpoint; .* The last checkpoint is c1\.$/,
    );
    expect(
      text([
        failed(),
        { steps: [step(1)], checkpoints: [{ ...checkpoint(1, []), phase: "finished" }] },
        true,
      ]),
    ).toMatch(
      /MB\)\. The run had reached its end and keeps its 1 step and 1 checkpoint; .* The last checkpoint is c1\.$/,
    );
    expect(text([failed(), { steps: [step(1)], checkpoints: [] }, true])).toMatch(
      /its 1 step and 0 checkpoints; the last step is "loop"\.$/,
    );
  });

  it("says that the fork runs the last step again when no checkpoint follows it", () => {
    const at = (steps: number) => ({
      ...checkpoint(2),
      state: { steps: Array.from({ length: steps }, (_, index) => step(index + 1)) as never },
    });
    const text = (steps: number) =>
      (
        keepTooLargeRun(failed(), { steps: recorded.steps, checkpoints: [at(steps)] }, true)
          .output as { error: string }
      ).error;
    expect(text(2)).toMatch(/c2, to go on from there; it runs "loop" again\.$/);
    expect(text(3)).toMatch(/c2, to go on from there\.$/);
  });

  it("leaves every other run as it came", () => {
    for (const run of [
      failed({ output: { error: "the tool failed" } }),
      failed({ steps: [step(1)] }),
      failed({ status: "succeeded" }),
      failed({ output: null }),
    ]) {
      expect(keepTooLargeRun(run, recorded, true)).toBe(run);
    }
    const nothing = failed();
    expect(keepTooLargeRun(nothing, { steps: [], checkpoints: [] }, true)).toBe(nothing);
  });
});

describe("what the run index holds of an attempt", () => {
  it("is every checkpoint only after a write of them all", () => {
    const checkpoints = [checkpoint(1), checkpoint(2)],
      recorded = (indexed: number) => ({ steps: [], checkpoints, indexed });
    expect(holdsCheckpoints(recorded(2), [...checkpoints])).toBe(true);
    expect(holdsCheckpoints(recorded(1), checkpoints)).toBe(false);
    expect(holdsCheckpoints(recorded(0), checkpoints)).toBe(false);
    expect(holdsCheckpoints(recorded(2), [checkpoint(1)])).toBe(false);
    expect(holdsCheckpoints(recorded(2), [checkpoint(1), checkpoint(3)])).toBe(false);
    expect(holdsCheckpoints(recordedProgress({}), checkpoints)).toBe(false);
  });
});

describe("the events in a very long run's record", () => {
  const events: JsonObject[] = [
    { kind: "workflow.started", workflowRunId: "run" },
    {
      kind: "workflow.checkpointed",
      superstep: 1,
      checkpoint: checkpoint(1) as unknown as JsonObject,
    },
    {
      kind: "workflow.checkpointed",
      superstep: 9,
      checkpoint: checkpoint(9) as unknown as JsonObject,
    },
    { kind: "workflow.checkpointed", path: ["child"], checkpointId: "x", checkpointSaved: false },
  ];
  const record = {
    run: { checkpoints: [checkpoint(0), checkpoint(1)] },
    streamEvents: events,
  } as unknown as WorkflowRunCreate;

  it("stay whole up to the limit", () => {
    expect(recordToSave(record)).toBe(record);
  });

  it("past it name a checkpoint the record's run holds, and keep one it does not", () => {
    const saved = recordToSave(record, 3000);
    expect(saved.run).toBe(record.run);
    expect(saved.streamEvents).toEqual([
      events[0],
      { kind: "workflow.checkpointed", superstep: 1, checkpointId: "c1" },
      events[2],
      events[3],
    ]);
  });

  it("the record of a run that ended leaves the checkpoints the index holds to it, and a reader puts them back", () => {
    const checkpoints = [1, 2, 3, 4].map((at) => checkpoint(at));
    const long = (status: "failed" | "waiting") =>
      ({
        run: { status, checkpoints: [...checkpoints] },
        streamEvents: events,
      }) as unknown as WorkflowRunCreate;
    expect(recordToSave(long("failed"), 3000).run.checkpoints).toHaveLength(4);
    const ended = long("failed"),
      waits = long("waiting");
    markCheckpointsStored(ended.run.checkpoints);
    markCheckpointsStored(waits.run.checkpoints);
    expect(recordToSave(ended)).toBe(ended);
    expect(recordToSave(waits, 3000).run.checkpoints).toHaveLength(4);
    const saved = recordToSave(ended, 3000) as unknown as WorkflowRunRecord;
    expect(saved.run.checkpoints).toEqual([checkpoints[0], checkpoints[3]]);
    expect(withIndexedCheckpoints(saved, checkpoints).run.checkpoints).toEqual(checkpoints);
    expect(withIndexedCheckpoints(saved, undefined)).toBe(saved);
  });
});
