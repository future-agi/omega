import { describe, expect, it } from "vitest";
import {
  chatWorkflowStatusInspectionControlMessage,
  isWorkflowStatusInspectionRequest,
  isWorkflowStatusOnlyRequest,
  parseChatWorkflowStatusInspectionControl,
} from "./workflow-status-inspection-control.js";

describe("workflow status inspection control", () => {
  it("does not force mixed status and implementation requests into read-only mode", () => {
    const prompt = "What is the current status, then implement the fix and add tests";
    expect(isWorkflowStatusInspectionRequest(prompt)).toBe(true);
    expect(isWorkflowStatusOnlyRequest(prompt)).toBe(false);
    expect(chatWorkflowStatusInspectionControlMessage(prompt)).toBeUndefined();
  });

  it.each([
    "What is the current status?",
    "Inspect the current task status and report what is running.",
    "What did you add to the current task?",
  ])("preserves read-only inspection for %s", (prompt) => {
    expect(isWorkflowStatusOnlyRequest(prompt)).toBe(true);
    const message = chatWorkflowStatusInspectionControlMessage(prompt);
    expect(parseChatWorkflowStatusInspectionControl(String(message?.content))).toMatchObject({
      intent: "status_inspection",
      startNewWork: false,
    });
  });
});
