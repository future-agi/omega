import type { ChatWorkflowRouteOverride } from "./workflow-route-override.js";
import type { ChatWorkflowTaskTreeRoute, ChatWorkflowTurnRouteSource } from "./workflow-turn-route.js";
import {
  workflowChoiceSummary,
  type OrganismWorkflowChoice,
} from "./organism-workflow-choice.js";

export type ChatWorkflowMode = "direct" | "organism" | "society";

export interface ChatWorkflowStatus {
  readonly mode: ChatWorkflowMode;
  readonly label: string;
  readonly detail?: string;
  readonly signalCount?: number;
  readonly signals?: readonly string[];
  readonly suggestedTool?: string;
}

function choiceSignalFields(choice: OrganismWorkflowChoice | undefined): Pick<ChatWorkflowStatus, "signalCount" | "signals"> {
  if (choice === undefined) {
    return {};
  }
  return {
    signalCount: choice.signalCount,
    signals: choice.signals.map((signal) => signal.label),
  };
}

export function workflowStatusFromChoice(choice: OrganismWorkflowChoice): ChatWorkflowStatus {
  return {
    mode: choice.route,
    label: workflowChoiceSummary(choice),
    detail: choice.reason,
    signalCount: choice.signalCount,
    signals: choice.signals.map((signal) => signal.label),
    ...(choice.suggestedTool !== undefined ? { suggestedTool: choice.suggestedTool } : {}),
  };
}

export function societyWorkflowStatus(input: {
  readonly route: "fixed" | "elastic";
  readonly autoReason?: string;
  readonly choice: OrganismWorkflowChoice;
}): ChatWorkflowStatus {
  return {
    mode: "society",
    label: input.route === "elastic" ? "society elastic" : "society fixed",
    ...(input.autoReason !== undefined ? { detail: input.autoReason } : {}),
    ...choiceSignalFields(input.choice),
  };
}

export function workflowStatusForRoute(input: {
  readonly routeMode: ChatWorkflowRouteOverride;
  readonly choice: OrganismWorkflowChoice;
  readonly source?: ChatWorkflowTurnRouteSource;
  readonly preferredOrganismTaskTreeRoute?: ChatWorkflowTaskTreeRoute;
}): ChatWorkflowStatus {
  if (input.routeMode === "auto") {
    return workflowStatusFromChoice(input.choice);
  }
  const signalFields = choiceSignalFields(input.choice);
  const source = input.source ?? "operator";
  switch (input.routeMode) {
    case "direct":
      return {
        mode: "direct",
        label: "direct override",
        detail: "operator override: single-agent route",
        ...signalFields,
      };
    case "organism":
      if (source !== "operator") {
        const taskTreeRouteStatus = organismTaskTreeRouteStatus(input.preferredOrganismTaskTreeRoute);
        if (taskTreeRouteStatus !== undefined) {
          return {
            mode: "organism",
            ...taskTreeRouteStatus,
            suggestedTool: "run_task_tree",
            ...signalFields,
          };
        }
      }
      return {
        mode: "organism",
        label: source === "operator"
          ? "organism via run_task_tree (override)"
          : "organism via run_task_tree (auto)",
        detail: source === "operator"
          ? "operator override: use task tree first"
          : input.choice.reason,
        suggestedTool: "run_task_tree",
        ...signalFields,
      };
    case "society":
      return {
        mode: "society",
        label: "society fixed",
        detail: "operator override",
        ...signalFields,
      };
    case "elastic":
      return {
        mode: "society",
        label: "society elastic",
        detail: "operator override",
        ...signalFields,
      };
  }
}

export function workflowStatusLabelForRoute(input: {
  readonly routeMode: ChatWorkflowRouteOverride;
  readonly choice: OrganismWorkflowChoice;
  readonly source?: ChatWorkflowTurnRouteSource;
  readonly preferredOrganismTaskTreeRoute?: ChatWorkflowTaskTreeRoute;
}): string {
  const source = input.source ?? "operator";
  switch (input.routeMode) {
    case "auto":
      return input.choice.route === "organism" ? "workflow: organism candidate" : "thinking";
    case "direct":
      return "workflow: direct override";
    case "organism":
      if (source !== "operator" && input.preferredOrganismTaskTreeRoute !== undefined && input.preferredOrganismTaskTreeRoute !== "auto") {
        return `workflow: ${input.preferredOrganismTaskTreeRoute} task-tree route`;
      }
      return source === "operator" ? "workflow: organism override" : "workflow: organism route";
    case "society":
      return "workflow: society override";
    case "elastic":
      return "workflow: elastic override";
  }
}

function organismTaskTreeRouteStatus(
  route: ChatWorkflowTaskTreeRoute | undefined,
): Pick<ChatWorkflowStatus, "label" | "detail"> | undefined {
  switch (route) {
    case "elastic":
      return {
        label: "elastic task-tree route",
        detail: "elastic society route through run_task_tree",
      };
    case "society":
      return {
        label: "society task-tree route",
        detail: "fixed society route through run_task_tree",
      };
    case "auto":
    case undefined:
      return undefined;
  }
}
