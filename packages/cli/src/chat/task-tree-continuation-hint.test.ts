import { describe, expect, it } from "vitest";
import {
  OMEGA_CHAT_TASK_TREE_CONTINUATION_HINT_PROTOCOL,
  parseTaskTreeBackgroundContinuationPrompt,
  taskTreeBackgroundContinuationHint,
  taskTreeBackgroundContinuationPrompt,
  taskTreeNeedsBackgroundContinuationHint,
} from "./task-tree-continuation-hint.js";

describe("task-tree continuation hint", () => {
  it("builds approval-gated scheduler args for background completion", () => {
    const hint = taskTreeBackgroundContinuationHint({
      route: "elastic",
      waitMs: 750,
      maxSteps: 4,
    });

    expect(hint).toMatchObject({
      protocol: OMEGA_CHAT_TASK_TREE_CONTINUATION_HINT_PROTOCOL,
      kind: "event",
      event: "task-tree:background:done",
      eventNames: ["task-tree:background:done", "background:done"],
      scheduleTask: {
        name: "schedule_task",
        input: {
          when: "on-event task-tree:background:done",
          prompt: expect.stringContaining("drive_task_tree"),
        },
        approvalRequired: true,
      },
      driveTaskTree: {
        name: "drive_task_tree",
        input: {
          latest: true,
          waitMs: 750,
          maxSteps: 4,
          route: "elastic",
        },
      },
    });
    expect(String(hint.prompt)).toContain("route:elastic");
    expect(String(hint.safety)).toContain("does not run future work by itself");
  });

  it("keeps the prompt compact and receipt-grounded", () => {
    expect(taskTreeBackgroundContinuationPrompt()).toContain("route:elastic");
    expect(taskTreeBackgroundContinuationPrompt()).toContain("Inspect receipts/artifacts first");
    expect(taskTreeBackgroundContinuationPrompt()).toContain("without claiming unverified completion");
  });

  it("parses its scheduler prompt back into drive_task_tree continuation args", () => {
    const prompt = taskTreeBackgroundContinuationPrompt({
      route: "background",
      waitMs: 900,
      maxSteps: 5,
    });

    expect(parseTaskTreeBackgroundContinuationPrompt(prompt)).toEqual({
      route: "background",
      waitMs: 900,
      maxSteps: 5,
    });
    expect(parseTaskTreeBackgroundContinuationPrompt("Continue some other task")).toBeUndefined();
  });

  it("attaches only to stops that need later background continuation", () => {
    expect(taskTreeNeedsBackgroundContinuationHint("dispatch_background_started")).toBe(true);
    expect(taskTreeNeedsBackgroundContinuationHint("background_started")).toBe(true);
    expect(taskTreeNeedsBackgroundContinuationHint("waiting_or_running")).toBe(true);
    expect(taskTreeNeedsBackgroundContinuationHint("drive_complete")).toBe(false);
    expect(taskTreeNeedsBackgroundContinuationHint("complete")).toBe(false);
    expect(taskTreeNeedsBackgroundContinuationHint("single_path")).toBe(false);
  });
});
