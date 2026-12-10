import { describe, expect, it } from "vitest";
import { formatWorkflowTaskTreeExecutionProgress } from "./workflow-task-tree-execution-progress.js";

describe("workflow task-tree execution progress", () => {
  it("stays quiet for basic parked background dispatch receipts", () => {
    expect(formatWorkflowTaskTreeExecutionProgress({
      expected: true,
      toolCalled: true,
      dispatchStartedCount: 2,
      driveStepCount: 1,
    })).toBeUndefined();
  });

  it("summarizes actual direct, society, and elastic execution lanes", () => {
    expect(formatWorkflowTaskTreeExecutionProgress({
      expected: true,
      toolCalled: true,
      dispatchStartedCount: 3,
      driveStepCount: 4,
      directStepCount: 1,
      societyStepCount: 1,
      elasticStepCount: 1,
      phase: "complete",
      driveComplete: true,
    })).toEqual({
      value: "background 3 · direct 1 · society 1 · elastic 1 · drive 4 · complete yes",
      complete: true,
    });
  });

  it("keeps merge-pending executions incomplete", () => {
    expect(formatWorkflowTaskTreeExecutionProgress({
      expected: true,
      toolCalled: true,
      directStepCount: 1,
      driveStepCount: 2,
      mergePendingNodeIds: ["implement"],
      mergePendingTaskIds: ["bg-implement"],
      phase: "drive",
    })).toEqual({
      value: "direct 1 · drive 2 · merge pending 1 · complete no",
      complete: false,
    });
  });
});
