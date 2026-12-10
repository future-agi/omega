import { describe, expect, it } from "vitest";
import { workflowTaskTreeContinuationActions } from "./workflow-task-tree-continuation-actions.js";
import type { ChatWorkflowTaskTreeContinuation } from "./workflow-turn-receipt.js";

const CONTINUATION: ChatWorkflowTaskTreeContinuation = {
  event: "task-tree:background:done",
  scheduleWhen: "on-event task-tree:background:done",
  prompt: "Continue the latest Omega task tree.",
  approvalRequired: true,
  driveLatest: true,
  driveWaitMs: 1500,
  driveMaxSteps: 6,
};

describe("workflow task-tree continuation actions", () => {
  it("defaults route-less continuation guidance to elastic", () => {
    expect(workflowTaskTreeContinuationActions({
      continuation: CONTINUATION,
      hasDriveTaskTree: true,
      hasScheduleTask: false,
    })).toEqual([
      "Continue the existing task tree with drive_task_tree latest:true waitMs:1500 maxSteps:6 route:elastic instead of re-planning.",
    ]);
  });

  it("preserves explicit continuation routes from receipts", () => {
    expect(workflowTaskTreeContinuationActions({
      continuation: {
        ...CONTINUATION,
        driveRoute: "auto",
      },
      hasDriveTaskTree: true,
      hasScheduleTask: false,
    })).toEqual([
      "Continue the existing task tree with drive_task_tree latest:true waitMs:1500 maxSteps:6 route:auto instead of re-planning.",
    ]);
  });
});
