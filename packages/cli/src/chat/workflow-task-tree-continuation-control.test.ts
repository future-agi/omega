import { describe, expect, it } from "vitest";
import { taskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";
import {
  chatWorkflowTaskTreeContinuationControlMessage,
  chatWorkflowTaskTreeContinuationControlMessageFromPrompt,
  parseChatWorkflowTaskTreeContinuationControl,
  taskTreeContinuationDriveInput,
} from "./workflow-task-tree-continuation-control.js";

describe("workflow task-tree continuation control", () => {
  it("creates a parseable drive_task_tree control message", () => {
    const message = chatWorkflowTaskTreeContinuationControlMessage({
      route: "elastic",
      waitMs: 750,
      maxSteps: 4,
    });
    const parsed = parseChatWorkflowTaskTreeContinuationControl(message.content);

    expect(parsed).toMatchObject({
      route: "task_tree_continuation",
      source: "continuation_hint",
      suggestedTool: "drive_task_tree",
      latest: true,
      waitMs: 750,
      maxSteps: 4,
      taskTreeRoute: "elastic",
    });
    expect(taskTreeContinuationDriveInput(parsed!)).toEqual({
      latest: true,
      waitMs: 750,
      maxSteps: 4,
      route: "elastic",
    });
  });

  it("recognizes only structured continuation prompts", () => {
    const prompt = taskTreeBackgroundContinuationPrompt({
      route: "society",
      waitMs: 1200,
      maxSteps: 2,
    });

    expect(chatWorkflowTaskTreeContinuationControlMessageFromPrompt(prompt)?.content).toContain("drive_task_tree");
    expect(chatWorkflowTaskTreeContinuationControlMessageFromPrompt("please continue the work")).toBeUndefined();
  });
});
