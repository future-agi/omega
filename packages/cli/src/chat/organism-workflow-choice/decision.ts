import { OMEGA_CHAT_ORGANISM_AUTO_ENV } from "./auto-route.js";
import { explicitOrganismRequestKind, isFrontierAmbitionRequest } from "./explicit-request.js";
import {
  isBroadReadOnlyRepositoryReview,
  ORGANISM_WORKFLOW_SIGNAL_DEFINITIONS,
} from "./signals.js";
import {
  ORGANISM_WORKFLOW_CHOICE_PROTOCOL,
  type OrganismWorkflowChoice,
  type OrganismWorkflowRoute,
} from "./types.js";
import { isWorkflowStatusOnlyRequest } from "../workflow-status-inspection-control.js";
import {
  isRemoteRepoCodingTask,
  REMOTE_REPO_CODING_DIRECT_REASON,
} from "../remote-repo-coding.js";

export const READ_ONLY_REPOSITORY_INVENTORY_DIRECT_REASON =
  "read-only repository inventory stays direct unless task-tree/background work is explicitly requested";

export function decideOrganismWorkflowChoice(input: {
  readonly text: string;
  readonly threshold?: number;
  /**
   * Let complexity signals alone route to organism (the pre-2026-09-23 contract). Off by default;
   * chat surfaces pass {@link organismSignalAutoRouteEnabled} so `OMEGA_CHAT_ORGANISM_AUTO=1` opts in.
   */
  readonly autoRoute?: boolean;
  /**
   * A person is at this chat and chose no route: no word of a message starts agents, because no pattern can tell a
   * question from an order. The route stays direct and the model decides with its tools. A script, an operator route
   * and `OMEGA_CHAT_ORGANISM_AUTO=1` leave it off.
   */
  readonly modelDecides?: boolean;
}): OrganismWorkflowChoice {
  const threshold = Math.max(1, Math.floor(input.threshold ?? 2));
  const text = input.text.trim();
  const normalized = text.toLowerCase();
  const signals = ORGANISM_WORKFLOW_SIGNAL_DEFINITIONS
    .filter((signal) => signal.matches(normalized))
    .map((signal) => ({ id: signal.id, label: signal.label }));
  const explicitRequestKind = explicitOrganismRequestKind(normalized);
  const explicitOrganismRequest = explicitRequestKind !== undefined;
  if (!explicitOrganismRequest && isWorkflowStatusOnlyRequest(normalized)) {
    return {
      protocol: ORGANISM_WORKFLOW_CHOICE_PROTOCOL,
      route: "direct",
      signalCount: signals.length,
      signals,
      explicitOrganismRequest: false,
      threshold,
      reason: "status/progress request should inspect current receipts before starting new organism work",
    };
  }
  if (!explicitOrganismRequest && isRemoteRepoCodingTask(text)) {
    return {
      protocol: ORGANISM_WORKFLOW_CHOICE_PROTOCOL,
      route: "direct",
      signalCount: signals.length,
      signals,
      explicitOrganismRequest: false,
      threshold,
      reason: REMOTE_REPO_CODING_DIRECT_REASON,
    };
  }
  const featureInventory = signals.some((signal) => signal.id === "feature_inventory");
  const researchPlusCoding = signals.some((signal) => signal.id === "research_plus_coding");
  if (
    !explicitOrganismRequest &&
    featureInventory &&
    isBroadReadOnlyRepositoryReview(normalized) &&
    !researchPlusCoding
  ) {
    return {
      protocol: ORGANISM_WORKFLOW_CHOICE_PROTOCOL,
      route: "direct",
      signalCount: signals.length,
      signals,
      explicitOrganismRequest: false,
      threshold,
      reason: READ_ONLY_REPOSITORY_INVENTORY_DIRECT_REASON,
    };
  }
  // Complexity signals are broad ("test", "then", "component", "tool"), so an ordinary coding turn
  // such as "refactor utils.py and add tests" meets the threshold. They only route when the operator
  // opted in (OMEGA_CHAT_ORGANISM_AUTO=1); otherwise an explicit orchestration request is required
  // and the signals stay as receipt telemetry.
  const signalRoute: OrganismWorkflowRoute = signals.length >= threshold ? "organism" : "direct";
  const autoRoute = input.autoRoute === true;
  const frontierAmbition = autoRoute && !explicitOrganismRequest && signalRoute === "direct" &&
    isFrontierAmbitionRequest(normalized);
  const explicitRoute = explicitOrganismRequest && input.modelDecides !== true;
  const route: OrganismWorkflowRoute =
    explicitRoute || (autoRoute && signalRoute === "organism") || frontierAmbition ? "organism" : "direct";
  return {
    protocol: ORGANISM_WORKFLOW_CHOICE_PROTOCOL,
    route,
    signalCount: signals.length,
    signals,
    explicitOrganismRequest,
    ...(explicitRequestKind !== undefined ? { explicitRequestKind } : {}),
    threshold,
    signalRoute,
    ...(route === "organism" ? { suggestedTool: "run_task_tree" as const } : {}),
    reason: route === "organism"
      ? explicitOrganismRequest
        ? "explicit full-organism workflow request"
        : frontierAmbition
          ? "frontier chat-OS ambition request (signal auto-routing opted in)"
          : `${signals.length} organism signals meet threshold ${threshold}`
      : explicitOrganismRequest
        ? "the message names agent work; the model decides whether to start any"
      : signalRoute === "organism"
        ? `${signals.length} organism signals meet threshold ${threshold}, but signal auto-routing is off ` +
          `(${OMEGA_CHAT_ORGANISM_AUTO_ENV}=1 enables it); keep the turn direct unless orchestration is asked for explicitly`
        : `${signals.length} organism signal${signals.length === 1 ? "" : "s"} below threshold ${threshold}; keep the turn direct`,
  };
}

/** The message names agent work that was left to the model, so no note may tell the model to start nothing. */
export function agentWorkLeftToModel(choice: OrganismWorkflowChoice): boolean {
  return choice.explicitOrganismRequest && choice.route === "direct";
}

export function workflowChoiceSummary(choice: OrganismWorkflowChoice): string {
  if (choice.route === "organism") {
    const via = choice.suggestedTool ?? "organism";
    return `organism via ${via} (${choice.signalCount} signal${choice.signalCount === 1 ? "" : "s"})`;
  }
  return `direct (${choice.signalCount}/${choice.threshold} organism signals)`;
}
