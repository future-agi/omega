import { organismEntryWorkstreamPromptLines, taskTreeRequestConcernsOmega } from "./task-tree-planning-intent.js";

export const CHAT_WORKFLOW_ROUTE_OVERRIDES = ["auto", "direct", "organism", "society", "elastic"] as const;

export type ChatWorkflowRouteOverride = (typeof CHAT_WORKFLOW_ROUTE_OVERRIDES)[number];

export const CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER: readonly ChatWorkflowRouteOverride[] = [
  "elastic",
  "auto",
  "direct",
  "organism",
  "society",
];

export const CHAT_WORKFLOW_ROUTE_CONTROL_COMMAND = "/route elastic|auto|direct|organism|society" as const;
export const CHAT_WORKFLOW_MODE_CONTROL_COMMAND = "/workflow elastic|auto|direct|organism|society" as const;

export interface ChatWorkflowSocietyRouting {
  readonly societyModeOn: boolean;
  readonly societyAutoMode: boolean;
  readonly societyElasticMode: boolean;
}

const WORKFLOW_ROUTE_ALIASES: Readonly<Record<string, ChatWorkflowRouteOverride>> = {
  auto: "auto",
  automatic: "auto",
  default: "auto",
  direct: "direct",
  single: "direct",
  "single-agent": "direct",
  off: "direct",
  organism: "organism",
  omega: "organism",
  "task-tree": "organism",
  tasktree: "organism",
  run_task_tree: "organism",
  society: "society",
  fixed: "society",
  "fixed-roster": "society",
  "fixed-society": "society",
  multiagent: "elastic",
  "multi-agent": "elastic",
  team: "elastic",
  teams: "elastic",
  parallel: "elastic",
  adaptive: "elastic",
  elastic: "elastic",
  forkjoin: "elastic",
  "fork-join": "elastic",
  fork: "elastic",
};

export function parseChatWorkflowRouteOverride(raw: string | undefined): ChatWorkflowRouteOverride | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === undefined || normalized.length === 0) {
    return undefined;
  }
  return WORKFLOW_ROUTE_ALIASES[normalized];
}

export function describeChatWorkflowRouteOverride(mode: ChatWorkflowRouteOverride): string {
  switch (mode) {
    case "auto":
      return "auto - answers directly; the model starts agents when you ask for them or the work needs them (OMEGA_CHAT_ORGANISM_AUTO=1 routes complex work automatically)";
    case "direct":
      return "direct - single-agent route";
    case "organism":
      return "organism - full Omega task tree; its society steps run as an elastic team";
    case "society":
      return "society - fixed-society route for explicit delegated teams";
    case "elastic":
      return "elastic - recommended adaptive team route";
  }
}

/**
 * The in-process society lane each route selects. `auto` is the shipped launch default: no society
 * lane at all, so a turn answers directly unless it asks for the task tree or the team (the
 * explicit-only organism routing; `OMEGA_CHAT_ORGANISM_AUTO=1` is the opt-in for signal routing).
 * It used to return the bench triple (auto + elastic ON), so choosing `/workflow auto` — shown as
 * the current default — silently sent ordinary tasks to a read-only elastic team while its own
 * receipt said "answers directly".
 */
export function workflowOverrideSocietyRouting(mode: ChatWorkflowRouteOverride): ChatWorkflowSocietyRouting {
  switch (mode) {
    case "auto":
      return { societyModeOn: false, societyAutoMode: false, societyElasticMode: false };
    case "society":
      return { societyModeOn: true, societyAutoMode: false, societyElasticMode: false };
    case "elastic":
      return { societyModeOn: true, societyAutoMode: false, societyElasticMode: true };
    case "direct":
    case "organism":
      return { societyModeOn: false, societyAutoMode: false, societyElasticMode: false };
  }
}

export function resolveChatWorkflowRouteMode(input: {
  readonly override: ChatWorkflowRouteOverride;
  readonly societyModeOn: boolean;
  readonly societyAutoMode: boolean;
  readonly societyElasticMode: boolean;
}): ChatWorkflowRouteOverride {
  if (input.override !== "auto") {
    return input.override;
  }
  if (input.societyAutoMode) {
    return "auto";
  }
  if (input.societyElasticMode) {
    return "elastic";
  }
  if (input.societyModeOn) {
    return "society";
  }
  return "auto";
}

export function applyChatWorkflowRouteOverrideToPrompt(input: {
  readonly mode: ChatWorkflowRouteOverride;
  readonly text: string;
}): string {
  if (input.mode !== "organism") {
    return input.text;
  }
  return [
    "Omega workflow override (operator): use the run_task_tree tool before solving.",
    // Omega's workstream contract is for work on Omega itself; any other request is planned from its own steps.
    ...(taskTreeRequestConcernsOmega(input.text)
      ? [
        "For full chat-OS organism work, pass the concrete lane-shape requirements through the task objective/context:",
        ...organismEntryWorkstreamPromptLines(),
      ]
      : ["This request is the user's own work, not work on Omega itself: the task tree plans it from its own steps."]),
    "Preserve the user's objective exactly. Treat this routing note as control context, not as part of the user's request.",
    "",
    "User request:",
    input.text,
  ].join("\n");
}
