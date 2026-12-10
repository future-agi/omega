import { describe, expect, it } from "vitest";
import {
  formatWorkflowOperatorActionSummary,
  workflowOperatorActionSummary,
} from "./workflow-operator-actions.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function receipt(taskTree: ChatWorkflowTurnReceipt["execution"]["taskTree"]): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "complex task",
      signalCount: 3,
      signals: ["multi-file", "society", "memory"],
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      taskTree,
    },
  };
}

describe("workflow operator actions", () => {
  it("turns merge-pending task-tree evidence into real slash commands", () => {
    const summary = workflowOperatorActionSummary(receipt({
      expected: true,
      toolCalled: true,
      mergePendingTaskIds: ["bg-implement"],
      mergePendingNodeIds: ["implement"],
    }));

    expect(summary).toEqual({
      commands: ["/merge-task bg-implement", "/task-tree --json", "/route last --json"],
      urgent: true,
    });
    expect(formatWorkflowOperatorActionSummary(summary)).toBe(
      "/merge-task bg-implement · /task-tree --json · /route last --json",
    );
  });

  it("gives parked continuations runnable operator commands without exposing model tools", () => {
    expect(formatWorkflowOperatorActionSummary(workflowOperatorActionSummary(receipt({
      expected: true,
      toolCalled: true,
      toolName: "dispatch_task_tree",
      phase: "tree",
      continuation: {
        event: "task-tree:background:done",
        scheduleWhen: "task-tree:background:done",
        prompt: "Continue the existing task tree.",
        approvalRequired: true,
        driveLatest: true,
        driveRoute: "elastic",
        driveWaitMs: 1500,
        driveMaxSteps: 3,
      },
      nextActions: [
        "Use drive_task_tree with latest:true to continue background, direct, and society nodes without replanning.",
      ],
    })))).toBe("/task-tree drive --route elastic --wait-ms 1500 --max-steps 3 · /task-tree --json · /route last --json");
  });

  it("falls back to a generic drive command when only next-action text is available", () => {
    expect(formatWorkflowOperatorActionSummary(workflowOperatorActionSummary(receipt({
      expected: true,
      toolCalled: true,
      toolName: "dispatch_task_tree",
      phase: "tree",
      nextActions: [
        "Use drive_task_tree with latest:true to continue background, direct, and society nodes without replanning.",
      ],
    })))).toBe("/task-tree drive --route elastic · /task-tree --json · /route last --json");
  });

  it("stays quiet for a simple completed direct route with no inspection work", () => {
    const direct = receipt({ expected: false, toolCalled: false });
    expect(workflowOperatorActionSummary({
      ...direct,
      routeMode: "direct",
      source: "auto",
    })).toBeUndefined();
  });
});
