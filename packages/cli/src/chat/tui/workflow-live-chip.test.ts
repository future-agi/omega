import { describe, expect, it } from "vitest";
import { workflowLiveHudChip } from "./workflow-live-chip.js";

const BANNED_DISPLAY_WORDS = /\b(society|organism|task-tree|elastic|lane|signal|receipt|run_task_tree|drive_task_tree)\b/i;

describe("workflow live HUD chip", () => {
  it("labels direct turns as answering", () => {
    expect(workflowLiveHudChip({
      mode: "direct",
      label: "direct override",
      signalCount: 0,
    })).toEqual({
      label: "answering",
      tone: "muted",
    });
  });

  it("labels organism/task-tree turns as planning tasks — no tool ids or signal counts", () => {
    expect(workflowLiveHudChip({
      mode: "organism",
      label: "organism via run_task_tree (auto)",
      suggestedTool: "run_task_tree",
      signalCount: 3,
    })).toEqual({
      label: "planning tasks",
      tone: "highlight",
    });
  });

  it("collapses explicit fixed/elastic task-tree route labels to the same plain words", () => {
    for (const label of ["society task-tree route", "elastic task-tree route"]) {
      expect(workflowLiveHudChip({
        mode: "organism",
        label,
        suggestedTool: "run_task_tree",
        signalCount: 4,
      })).toEqual({
        label: "planning tasks",
        tone: "highlight",
      });
    }
  });

  it("labels live society turns as agents working, with no fixed/elastic taxonomy", () => {
    for (const label of ["society fixed", "society elastic"]) {
      expect(workflowLiveHudChip({
        mode: "society",
        label,
        signalCount: 2,
      })).toEqual({
        label: "agents working",
        tone: "highlight",
      });
    }
  });

  it("never leaks internal routing vocabulary into any live label", () => {
    const statuses = [
      { mode: "direct" as const, label: "direct override", signalCount: 5 },
      { mode: "society" as const, label: "society elastic", signalCount: 2 },
      { mode: "organism" as const, label: "elastic task-tree route", suggestedTool: "run_task_tree" as const, signalCount: 9 },
    ];
    for (const status of statuses) {
      expect(workflowLiveHudChip(status).label).not.toMatch(BANNED_DISPLAY_WORDS);
    }
  });
});
