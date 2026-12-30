import { describe, expect, it } from "vitest";
import {
  renderWorkflowModeInspect,
  renderWorkflowModeSetReceipt,
  workflowModeGuideItems,
  workflowModeUiRoutingState,
} from "./workflow-mode-action.js";

const MODES = ["elastic", "auto", "direct", "organism", "society"] as const;
const ALL = [
  renderWorkflowModeInspect(undefined), renderWorkflowModeInspect("auto", true),
  ...MODES.flatMap((mode) => [renderWorkflowModeInspect(mode), renderWorkflowModeSetReceipt(mode), renderWorkflowModeSetReceipt(mode, true)]),
];

describe("workflow mode TUI action helpers", () => {
  it("names the mode in use, and marks only that one", () => {
    expect(renderWorkflowModeInspect(undefined)).toContain("How your next messages run: auto (default)"); // honest default, not "unavailable"
    for (const mode of MODES) {
      const text = renderWorkflowModeInspect(mode);
      expect(text).toContain(`How your next messages run: ${mode} (`);
      expect(text.match(/^● .*$/gmu)).toEqual([expect.stringMatching(new RegExp(`^● ${mode} `, "u"))]);
    }
  });

  it("says what each mode does, and that auto answers directly", () => {
    const auto = renderWorkflowModeInspect("auto").replace(/\s+/gu, " ");
    expect(auto).toContain('Omega answers directly. It starts agents when you say "use the task tree" or "use the team", or when the work needs them.');
    expect(renderWorkflowModeSetReceipt("elastic").replace(/\s+/gu, " ")).toContain("✓ Your next messages run with elastic (team that grows with the work). Omega starts as many agents as the work has parts");
    expect(renderWorkflowModeSetReceipt("elastic")).toContain("/workflow auto goes back to the default.");
    expect(renderWorkflowModeSetReceipt("auto")).not.toContain("goes back");
  });

  it("says how parked work goes on, where agents can start", () => {
    const parked = "/task-tree drive --route elastic goes on with work that was parked.";
    for (const text of [renderWorkflowModeInspect("auto"), renderWorkflowModeSetReceipt("organism"), renderWorkflowModeSetReceipt("society"), renderWorkflowModeSetReceipt("elastic")]) expect(text).toContain(parked);
    for (const text of [renderWorkflowModeInspect("auto", true), renderWorkflowModeSetReceipt("elastic", true), renderWorkflowModeSetReceipt("direct")]) expect(text).not.toContain(parked);
  });

  it("fits a window of 80 columns and 34 rows, with words under words", () => {
    for (const text of ALL) {
      const lines = text.split("\n");
      expect(Math.max(...lines.map((line) => line.length)), text).toBeLessThanOrEqual(76);
      expect(lines.length).toBeLessThanOrEqual(30);
    }
    const body = renderWorkflowModeInspect("auto").split("\n").filter((line) => line.startsWith("  "));
    expect(new Set(body.map((line) => line.search(/\S/u)))).toEqual(new Set([11]));
  });

  it("has no names from inside the program", () => {
    for (const text of ALL) expect(text).not.toMatch(/OMEGA_[A-Z]|[a-z]_[a-z]|--json|launchable|\blanes?\b|governed|coordinator|fan-out/u);
  });

  it("says that no agents start where Omega only chats", () => {
    const said = "With Claude Code as the provider Omega only chats, so no mode starts agents.";
    expect(renderWorkflowModeInspect("elastic", true).replace(/\s+/gu, " ")).toContain(said);
    expect(renderWorkflowModeSetReceipt("elastic", true).replace(/\s+/gu, " ")).toContain(said);
    expect(renderWorkflowModeSetReceipt("elastic", true)).not.toContain("as many agents");
    expect(renderWorkflowModeInspect("elastic")).not.toContain("only chats");
  });

  it("keeps every workflow guide mode actionable", () => {
    expect(workflowModeGuideItems().map((item) => item.mode)).toEqual([...MODES]);
    for (const item of workflowModeGuideItems()) {
      expect(item.command).toBe(`/workflow ${item.mode}`);
      expect(item.useWhen.length).toBeGreaterThan(8);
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
