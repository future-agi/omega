import { describe, expect, it } from "vitest";
import { decideOrganismWorkflowChoice } from "./organism-workflow-choice.js";
import {
  societyWorkflowStatus,
  workflowStatusForRoute,
  workflowStatusLabelForRoute,
} from "./workflow-route-status.js";

describe("workflow route status", () => {
  it("keeps auto mode on the classifier result", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Inspect memory and tool seams, wire modules, and add tests.",
      autoRoute: true,
    });

    expect(workflowStatusForRoute({ routeMode: "auto", choice })).toMatchObject({
      mode: "organism",
      suggestedTool: "run_task_tree",
    });
    expect(workflowStatusLabelForRoute({ routeMode: "auto", choice })).toBe("workflow: organism candidate");
  });

  it("formats explicit overrides without losing classifier evidence", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Inspect memory and tool seams, wire modules, and add tests.",
    });

    expect(workflowStatusForRoute({ routeMode: "direct", choice })).toMatchObject({
      mode: "direct",
      label: "direct override",
      signalCount: choice.signalCount,
    });
    expect(workflowStatusForRoute({ routeMode: "organism", choice })).toMatchObject({
      mode: "organism",
      suggestedTool: "run_task_tree",
      signalCount: choice.signalCount,
    });
  });

  it("labels classifier-driven organism routes separately from overrides", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Inspect memory and tool seams, wire modules, and add tests.",
    });

    expect(workflowStatusForRoute({ routeMode: "organism", choice, source: "classifier" })).toMatchObject({
      mode: "organism",
      label: "organism via run_task_tree (auto)",
      detail: choice.reason,
      suggestedTool: "run_task_tree",
    });
    expect(workflowStatusLabelForRoute({ routeMode: "organism", choice, source: "classifier" })).toBe("workflow: organism route");
  });

  it("labels classifier-driven organism routes with the preferred elastic task-tree route", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Inspect memory and tool seams, wire modules, and add tests.",
    });

    expect(workflowStatusForRoute({
      routeMode: "organism",
      choice,
      source: "classifier",
      preferredOrganismTaskTreeRoute: "elastic",
    })).toMatchObject({
      mode: "organism",
      label: "elastic task-tree route",
      detail: "elastic society route through run_task_tree",
      suggestedTool: "run_task_tree",
    });
    expect(workflowStatusLabelForRoute({
      routeMode: "organism",
      choice,
      source: "classifier",
      preferredOrganismTaskTreeRoute: "elastic",
    })).toBe("workflow: elastic task-tree route");
  });

  it("keeps explicit organism overrides visible even when an elastic preference exists", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Inspect memory and tool seams, wire modules, and add tests.",
    });

    expect(workflowStatusForRoute({
      routeMode: "organism",
      choice,
      source: "operator",
      preferredOrganismTaskTreeRoute: "elastic",
    })).toMatchObject({
      mode: "organism",
      label: "organism via run_task_tree (override)",
      suggestedTool: "run_task_tree",
    });
    expect(workflowStatusLabelForRoute({
      routeMode: "organism",
      choice,
      source: "operator",
      preferredOrganismTaskTreeRoute: "elastic",
    })).toBe("workflow: organism override");
  });

  it("formats society workflow status for fixed and elastic routes", () => {
    const choice = decideOrganismWorkflowChoice({ text: "compare independent options in parallel" });

    expect(societyWorkflowStatus({ route: "fixed", choice })).toMatchObject({
      mode: "society",
      label: "society fixed",
    });
    expect(societyWorkflowStatus({ route: "elastic", autoReason: "parallel work", choice })).toMatchObject({
      mode: "society",
      label: "society elastic",
      detail: "parallel work",
    });
  });
});
