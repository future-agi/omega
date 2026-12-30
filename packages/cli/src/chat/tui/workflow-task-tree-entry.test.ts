import { describe, expect, it } from "vitest";
import { decideOrganismWorkflowChoice } from "../organism-workflow-choice.js";
import { taskTreeBackgroundContinuationPrompt } from "../task-tree-continuation-hint.js";
import { parseChatWorkflowTaskTreeContinuationControl } from "../workflow-task-tree-continuation-control.js";
import { parseChatWorkflowStatusInspectionControl } from "../workflow-status-inspection-control.js";
import {
  resolveTuiWorkflowRouteControl,
  resolveTuiWorkflowStatusControl,
  resolveTuiWorkflowTaskTreeEntry,
} from "./workflow-task-tree-entry.js";

describe("TUI workflow task-tree entry", () => {
  it("builds an elastic task-tree entry for full-organism TUI workflow turns", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "wire omega chat organism through memory, tools, society, and task distribution",
      autoRoute: true,
    });
    const entry = resolveTuiWorkflowTaskTreeEntry({
      route: { routeMode: "elastic", source: "operator" },
      choice,
    });

    expect(entry?.taskTreeRoute).toBe("elastic");
    expect(entry?.statusLabel).toBe("workflow: elastic task-tree route");
    expect(entry?.workflow.label).toBe("elastic task-tree route");
    expect(entry?.workflow.detail).toBe("elastic society route through run_task_tree");
    expect(entry?.workflow.suggestedTool).toBe("run_task_tree");
    expect(entry?.routeControl.content).toContain('"taskTreeRoute":"elastic"');
  });

  it("uses default elastic society posture for classifier organism task-tree entries", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "wire omega chat organism through memory, tools, society, and task distribution",
      autoRoute: true,
    });
    const entry = resolveTuiWorkflowTaskTreeEntry({
      route: { routeMode: "organism", source: "classifier" },
      choice,
    });

    expect(entry?.taskTreeRoute).toBe("elastic");
    expect(entry?.statusLabel).toBe("workflow: elastic task-tree route");
    expect(entry?.workflow.label).toBe("elastic task-tree route");
    expect(entry?.routeControl.content).toContain('"source":"classifier"');
    expect(entry?.routeControl.content).toContain('"taskTreeRoute":"elastic"');
  });

  it("preserves explicit auto as a task-tree compatibility escape", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "wire omega chat organism through memory, tools, society, and task distribution",
      autoRoute: true,
    });
    const entry = resolveTuiWorkflowTaskTreeEntry({
      route: { routeMode: "organism", source: "operator" },
      choice,
      preferredOrganismTaskTreeRoute: "auto",
    });

    expect(entry?.taskTreeRoute).toBe("auto");
    expect(entry?.statusLabel).toBe("workflow: auto task-tree route");
    expect(entry?.workflow.label).toBe("organism via run_task_tree (override)");
    expect(entry?.routeControl.content).toContain('"source":"operator"');
    expect(entry?.routeControl.content).toContain('"taskTreeRoute":"auto"');
  });

  it.each(["elastic", "society"] as const)(
    "keeps an explicit 'use the team' ask on the in-process %s lane instead of the task tree",
    (routeMode) => {
      // The fan-out floor notice tells users to say "use the team"; that must reach the in-process
      // team, not a run_task_tree approval card.
      const team = decideOrganismWorkflowChoice({ text: "use the team to compare these three caching options", autoRoute: true });
      expect(team.explicitRequestKind).toBe("team");
      expect(resolveTuiWorkflowTaskTreeEntry({ route: { routeMode, source: "operator" }, choice: team })).toBeUndefined();

      const taskTree = decideOrganismWorkflowChoice({ text: "run this through the task tree", autoRoute: true });
      expect(taskTree.explicitRequestKind).toBe("task_tree");
      expect(resolveTuiWorkflowTaskTreeEntry({ route: { routeMode, source: "operator" }, choice: taskTree })?.taskTreeRoute)
        .toBe(routeMode);
    },
  );

  it("keeps simple explicit society turns on the live society lane", () => {
    const choice = decideOrganismWorkflowChoice({ text: "compare three options" });

    expect(resolveTuiWorkflowTaskTreeEntry({
      route: { routeMode: "society", source: "operator" },
      choice,
    })).toBeUndefined();
  });

  it("keeps multimodal turns out of task-tree diversion", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "wire omega chat organism through memory, tools, society, and task distribution",
      autoRoute: true,
    });

    expect(resolveTuiWorkflowTaskTreeEntry({
      route: { routeMode: "society", source: "operator" },
      choice,
      multimodalInput: true,
    })).toBeUndefined();
  });

  it("does not restore organism route control after multimodal policy rejection", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "integrate memory, tools, society, and task distribution",
      autoRoute: true,
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const taskTreeEntry = resolveTuiWorkflowTaskTreeEntry({ route, choice, multimodalInput: true });
    const routeControl = resolveTuiWorkflowRouteControl({
      route,
      choice,
      taskTreeEntry,
      multimodalInput: true,
    });

    expect(taskTreeEntry).toBeUndefined();
    expect(routeControl).toBeUndefined();
  });

  it("does not restore organism route control for TUI image refs", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "integrate memory, tools, society, and task distribution",
      autoRoute: true,
    });
    const routeControl = resolveTuiWorkflowRouteControl({
      route: { routeMode: "organism", source: "classifier" },
      choice,
      taskTreeEntry: undefined,
      text: "integrate the workflow shown in @architecture.png",
    });

    expect(routeControl).toBeUndefined();
  });

  it("falls back to normal organism route control for text-only turns", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "integrate memory, tools, society, and task distribution",
      autoRoute: true,
    });
    const routeControl = resolveTuiWorkflowRouteControl({
      route: { routeMode: "organism", source: "classifier" },
      choice,
      taskTreeEntry: undefined,
      text: "integrate memory, tools, society, and task distribution",
    });

    expect(routeControl?.content).toContain('"suggestedTool":"run_task_tree"');
    expect(routeControl?.content).toContain('"taskTreeRoute":"auto"');
  });

  it("keeps normal text organism route control through an admitted task-tree entry", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "integrate memory, tools, society, and task distribution",
      autoRoute: true,
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const taskTreeEntry = resolveTuiWorkflowTaskTreeEntry({ route, choice });
    const routeControl = resolveTuiWorkflowRouteControl({ route, choice, taskTreeEntry });

    expect(taskTreeEntry?.taskTreeRoute).toBe("elastic");
    expect(routeControl?.content).toContain('"suggestedTool":"run_task_tree"');
    expect(routeControl?.content).toContain('"taskTreeRoute":"elastic"');
  });

  it("uses drive_task_tree control for scheduled task-tree continuation prompts", () => {
    const prompt = taskTreeBackgroundContinuationPrompt({
      route: "background",
      waitMs: 1000,
      maxSteps: 2,
    });
    const choice = decideOrganismWorkflowChoice({ text: prompt });
    const routeControl = resolveTuiWorkflowRouteControl({
      route: { routeMode: "organism", source: "classifier" },
      choice,
      taskTreeEntry: undefined,
      text: prompt,
    });

    expect(parseChatWorkflowTaskTreeContinuationControl(String(routeControl?.content))).toMatchObject({
      suggestedTool: "drive_task_tree",
      latest: true,
      waitMs: 1000,
      maxSteps: 2,
      taskTreeRoute: "background",
    });
  });

  it("adds read-only status control only when route control is absent", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "what's the progress? should we wait for the run to complete?",
    });
    const routeControl = resolveTuiWorkflowRouteControl({
      route: { routeMode: "auto", source: "auto" },
      choice,
      taskTreeEntry: undefined,
      text: "what's the progress? should we wait for the run to complete?",
    });
    const statusControl = resolveTuiWorkflowStatusControl({
      routeControl,
      text: "what's the progress? should we wait for the run to complete?",
    });

    expect(routeControl).toBeUndefined();
    expect(parseChatWorkflowStatusInspectionControl(String(statusControl?.content))).toMatchObject({
      intent: "status_inspection",
      focus: "progress",
    });

    expect(resolveTuiWorkflowStatusControl({
      routeControl: {
        role: "developer",
        content: "route control",
      },
      text: "what's the progress?",
    })).toBeUndefined();
  });

  it.each(["run the tests and tell me which failed", "remove the running total from the task page"])(
    "%s: a work request is never a status question",
    (text) => {
      expect(resolveTuiWorkflowStatusControl({ routeControl: undefined, text })).toBeUndefined();
    },
  );

  it("marks failure/wait prompts as status-control failure diagnosis", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "how to solve for the failure? or should we wait for the run to complete?",
    });
    const routeControl = resolveTuiWorkflowRouteControl({
      route: { routeMode: "auto", source: "auto" },
      choice,
      taskTreeEntry: undefined,
      text: "how to solve for the failure? or should we wait for the run to complete?",
    });
    const statusControl = resolveTuiWorkflowStatusControl({
      routeControl,
      text: "how to solve for the failure? or should we wait for the run to complete?",
    });

    expect(routeControl).toBeUndefined();
    expect(parseChatWorkflowStatusInspectionControl(String(statusControl?.content))).toMatchObject({
      intent: "status_inspection",
      focus: "failure_diagnosis",
    });
    expect(statusControl?.content).toContain("whether a run is still active, failed, blocked or waiting");
  });
});
