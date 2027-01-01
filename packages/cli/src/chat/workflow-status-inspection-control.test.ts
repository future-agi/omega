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
  ])("names what there is to look at, and gives no order, for %s", (prompt) => {
    expect(isWorkflowStatusOnlyRequest(prompt)).toBe(true);
    const message = chatWorkflowStatusInspectionControlMessage(prompt);
    expect(parseChatWorkflowStatusInspectionControl(String(message?.content))).toMatchObject({
      intent: "status_inspection",
      suggestedTools: expect.arrayContaining(["workflow_status", "inspect_background_tasks"]),
    });
    expect(message!.content).not.toMatch(
      /\bdo not\b|\bnever\b|read-only|startNewWork|not a request|unless/iu,
    );
  });

  it.each([
    "What is the current status of my order?",
    "what is the status of my work permit application",
    "Any progress on the kitchen that is currently being built?",
  ])("says nothing when the person names something that does not run here: %s", (prompt) => {
    expect(chatWorkflowStatusInspectionControlMessage(prompt)).toBeUndefined();
    // Where the person chose that each task goes to a team, such a question still starts none.
    expect(isWorkflowStatusOnlyRequest(prompt)).toBe(true);
  });

  it.each([
    "What is the current status of the background task?",
    "what is the progress of the benchmark run",
    "what is the status of it, is it still running?",
  ])("keeps the note for work that can run here: %s", (prompt) => {
    expect(chatWorkflowStatusInspectionControlMessage(prompt)).toBeDefined();
  });

  it("reads the note of a chat that an earlier version saved", () => {
    const saved = {
      protocol: "omega-chat-workflow-status-inspection/v0",
      intent: "status_inspection",
      focus: "progress",
      suggestedTools: ["workflow_status"],
      startNewWork: false,
    };
    expect(
      parseChatWorkflowStatusInspectionControl(
        `OMEGA_WORKFLOW_STATUS_INSPECTION ${JSON.stringify(saved)}`,
      ),
    ).toMatchObject({
      focus: "progress",
      suggestedTools: ["workflow_status"],
    });
  });
});
