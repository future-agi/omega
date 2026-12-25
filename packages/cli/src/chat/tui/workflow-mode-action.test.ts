import { describe, expect, it } from "vitest";
import {
  renderWorkflowModeInspect,
  renderWorkflowModeSetReceipt,
  workflowModeGuideItems,
  workflowModeUiRoutingState,
} from "./workflow-mode-action.js";

describe("workflow mode TUI action helpers", () => {
  it("renders inspect and set receipts", () => {
    expect(renderWorkflowModeInspect("auto")).toContain("current: auto");
    expect(renderWorkflowModeInspect("auto")).toContain("options: elastic (elastic society) · auto (smart default) · direct (direct answer) · organism (full Omega task tree) · society (fixed society)");
    // The guide says what `auto` does: the explicit-only default, same as its route description.
    expect(renderWorkflowModeInspect("auto")).toContain("default: answers directly; the model starts agents when you ask for them or the work needs them");
    expect(renderWorkflowModeInspect("auto")).toContain("say \"use the task tree\" or \"use the team\"");
    expect(renderWorkflowModeInspect("auto")).not.toMatch(/complex work uses (?:run_task_tree|task-tree distribution)/);
    expect(renderWorkflowModeSetReceipt("auto")).toContain("workflow -> auto - answers directly");
    expect(renderWorkflowModeSetReceipt("auto")).not.toMatch(/elastic society unless/);
    expect(renderWorkflowModeInspect(undefined)).toContain("current: auto (default)"); // honest default, not "unavailable"
    expect(renderWorkflowModeInspect("organism")).toContain("* organism full Omega task tree");
    expect(renderWorkflowModeInspect("organism")).toContain("continue parked work: /task-tree drive --route elastic");
    expect(renderWorkflowModeSetReceipt("organism")).toContain("selected: /workflow organism (full Omega task tree)");
    expect(renderWorkflowModeSetReceipt("organism")).toContain("next task: run_task_tree first");
    expect(renderWorkflowModeSetReceipt("elastic")).toContain("selected: /workflow elastic (elastic society)");
    expect(renderWorkflowModeSetReceipt("elastic")).toContain("next task: run_task_tree with elastic society routing");
    expect(renderWorkflowModeSetReceipt("elastic")).toContain("parked work: /task-tree drive --route elastic");
  });

  it("keeps every workflow guide mode actionable", () => {
    expect(workflowModeGuideItems().map((item) => item.mode)).toEqual([
      "elastic",
      "auto",
      "direct",
      "organism",
      "society",
    ]);
    for (const item of workflowModeGuideItems()) {
      expect(item.command).toBe(`/workflow ${item.mode}`);
      expect(item.useWhen.length).toBeGreaterThan(20);
      expect(item.runs.length).toBeGreaterThan(20);
      expect(item.inspect).toMatch(/^\/| · \//);
    }
  });

  it("derives local society chip state from workflow mode", () => {
    expect(workflowModeUiRoutingState("direct")).toEqual({ societyMode: false, societyAuto: false });
    expect(workflowModeUiRoutingState("auto")).toEqual({ societyMode: false, societyAuto: false });
    expect(workflowModeUiRoutingState("elastic")).toEqual({ societyMode: true, societyAuto: false });
  });
});
