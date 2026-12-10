import { explicitTaskTreeContinuationRequested } from "./workflow-explicit-continuation.js";
import { isWorkflowStatusOnlyRequest } from "./workflow-status-inspection-control.js";
import type { OrganismWorkflowChoice } from "./organism-workflow-choice.js";
import {
  resolveChatWorkflowRouteMode,
  type ChatWorkflowRouteOverride,
} from "./workflow-route-override.js";
import {
  organismEntryWorkstreamContract,
  organismEntryWorkstreamPromptLines,
  parseOrganismEntryWorkstreamContract,
  taskTreeRequestConcernsOmega,
  type OrganismEntryWorkstreamContract,
} from "./task-tree-planning-intent.js";

export type ChatWorkflowTurnRouteSource =
  | "continuation"
  | "operator"
  | "classifier"
  | "society"
  | "auto";

export const CHAT_WORKFLOW_TURN_ROUTE_PROTOCOL = "omega-chat-workflow-turn-route/v0" as const;
export const CHAT_WORKFLOW_ROUTE_CONTROL_PREFIX = "OMEGA_WORKFLOW_ROUTE_CONTROL " as const;

export type ChatWorkflowTaskTreeRoute = "auto" | "society" | "elastic";

export interface ChatWorkflowTurnRoute {
  readonly routeMode: ChatWorkflowRouteOverride;
  readonly source: ChatWorkflowTurnRouteSource;
}

export interface ChatWorkflowTurnRouteControl {
  readonly protocol: typeof CHAT_WORKFLOW_TURN_ROUTE_PROTOCOL;
  readonly route: "organism";
  readonly source: Extract<ChatWorkflowTurnRouteSource, "operator" | "classifier">;
  readonly suggestedTool: "run_task_tree";
  readonly taskTreeRoute: ChatWorkflowTaskTreeRoute;
  readonly complexitySignals: readonly string[];
  /**
   * Omega's organism-entry workstream contract. Present only when the turn is about Omega itself
   * (`taskTreeRequestConcernsOmega`), or when the control was built without the turn's text; a
   * control without it plans the user's request from its own steps, with no organism status preflight.
   */
  readonly workstreamContract?: OrganismEntryWorkstreamContract;
}

export interface ChatWorkflowTurnRouteControlMessage {
  readonly role: "developer";
  readonly content: string;
}

// "yes", "no", "sure", "yep", "nope" and "yeah" are deliberately absent: they usually answer the model's
// own question ("shall I apply the fix?"), which is the operator's decision on the task in flight.
const ACKNOWLEDGEMENT_WORDS = new Set([
  "thanks", "thank", "you", "thx", "ty", "ok", "okay", "k", "cool", "great", "nice", "perfect", "awesome",
  "good", "job", "work", "well", "done", "got", "it", "sounds",
  "hi", "hello", "hey", "lol", "wow", "a", "lot", "so", "much", "very", "all", "right", "alright", "noted",
]);

/** A short thank-you, greeting or acknowledgement ("thanks!", "ok great", "nice work") — not a task. */
function isAcknowledgementTurn(text: string): boolean {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").split(/\s+/u).filter((word) => word.length > 0);
  return words.length > 0 && words.length <= 6 && words.every((word) => ACKNOWLEDGEMENT_WORDS.has(word));
}

/**
 * A bare status question ("what's the status?", "where are we?", "how's it going?"). The workflow status
 * detector needs a work word ("task", "run"), so these short forms need their own check.
 */
const GENERIC_STATUS_QUESTION =
  /^(?:(?:so|and|ok(?:ay)?|hey)[,\s]+)?(?:(?:what['’]?s|what\s+is)\s+the\s+(?:status|progress|latest|update)(?:\s+(?:now|so\s+far))?|where\s+are\s+we(?:\s+(?:at|now|on\s+(?:this|it)))?|how['’]?s\s+it\s+going|how\s+is\s+it\s+going|status(?:\s+update)?|any\s+(?:progress|updates?|news))\s*[?.!]*$/iu;

function isGenericStatusQuestion(text: string): boolean {
  return GENERIC_STATUS_QUESTION.test(text.trim());
}

export function resolveChatWorkflowTurnRoute(input: {
  readonly override: ChatWorkflowRouteOverride;
  /** Submitted user text; an explicit existing-tree operation only suppresses automatic entry. */
  readonly text?: string;
  /** Host-owned merge action, never inferred from artifact or user text. */
  readonly backgroundMerge?: boolean;
  readonly choice: OrganismWorkflowChoice;
  readonly societyModeOn: boolean;
  readonly societyAutoMode: boolean;
  readonly societyElasticMode: boolean;
}): ChatWorkflowTurnRoute {
  // A merge or explicit receipt operation consumes existing work through the governed main turn.
  // The persistent route still applies to the next task; it must not re-plan this continuation.
  if (input.backgroundMerge === true || (input.text !== undefined && explicitTaskTreeContinuationRequested(input.text))) {
    return { routeMode: "direct", source: "continuation" };
  }
  if (input.override !== "auto") {
    // `/workflow organism` sends every TASK through the governed task tree. A thank-you, a greeting or
    // a status question is not a task and must not become a run_task_tree approval card.
    if (
      input.override === "organism" &&
      input.text !== undefined &&
      !input.choice.explicitOrganismRequest &&
      (isAcknowledgementTurn(input.text) || isGenericStatusQuestion(input.text) || isWorkflowStatusOnlyRequest(input.text))
    ) {
      return { routeMode: "direct", source: "operator" };
    }
    return { routeMode: input.override, source: "operator" };
  }
  // With an in-process society lane switched on (`/society-mode elastic|on|auto`), "use the team" is
  // that lane's escape hatch (the fan-out floor notice tells users to say it), not a request for the
  // governed task tree; only a task-tree/background/sub-agent ask takes the organism route there.
  const inProcessTeamAsk = input.choice.explicitRequestKind === "team" &&
    (input.societyModeOn || input.societyAutoMode || input.societyElasticMode);
  if (input.choice.route === "organism" && !inProcessTeamAsk) {
    return { routeMode: "organism", source: "classifier" };
  }
  const routeMode = resolveChatWorkflowRouteMode(input);
  return {
    routeMode,
    source: routeMode === "society" || routeMode === "elastic" ? "society" : "auto",
  };
}

export function applyChatWorkflowTurnSteeringToPrompt(input: {
  readonly route: ChatWorkflowTurnRoute;
  readonly text: string;
}): string {
  if (input.route.routeMode !== "organism") {
    return input.text;
  }
  const control = chatWorkflowTurnRouteControlMessage(input.route, undefined, { text: input.text });
  if (control === undefined) {
    return input.text;
  }
  return [
    control.content,
    "",
    "User request:",
    input.text,
  ].join("\n");
}

export function chatWorkflowTurnRouteControlMessage(
  route: ChatWorkflowTurnRoute,
  choice?: OrganismWorkflowChoice,
  options: {
    readonly forceTaskTree?: boolean;
    readonly taskTreeRoute?: ChatWorkflowTaskTreeRoute;
    /** The turn's text. When it is not about Omega itself, the control carries no workstream contract. */
    readonly text?: string;
    /** The chat's workspace: in Omega's own repository, naming one of its modules makes a turn about Omega. */
    readonly workspaceRoot?: string | undefined;
  } = {},
): ChatWorkflowTurnRouteControlMessage | undefined {
  if (route.routeMode !== "organism" && options.forceTaskTree !== true) {
    return undefined;
  }
  const taskTreeRoute = options.taskTreeRoute ?? "auto";
  const aboutOmega = options.text === undefined || taskTreeRequestConcernsOmega(options.text, options.workspaceRoot);
  const control: ChatWorkflowTurnRouteControl = {
    protocol: CHAT_WORKFLOW_TURN_ROUTE_PROTOCOL,
    route: "organism",
    source: route.source === "operator" ? "operator" : "classifier",
    suggestedTool: "run_task_tree",
    taskTreeRoute,
    complexitySignals: choice?.signals.map((signal) => signal.label) ?? [],
    ...(aboutOmega ? { workstreamContract: organismEntryWorkstreamContract() } : {}),
  };
  const intro = route.source === "operator"
    ? taskTreeRoute === "auto"
      ? "Omega workflow override (operator): use the run_task_tree tool before solving."
      : `Omega workflow override (operator): use the run_task_tree tool with ${taskTreeRoute} routing before solving.`
    : "Omega workflow route decision (auto): this turn meets the organism threshold.";
  return {
    role: "developer",
    content: [
      `${CHAT_WORKFLOW_ROUTE_CONTROL_PREFIX}${JSON.stringify(control)}`,
      "",
      intro,
      taskTreeRoute === "auto"
        ? "Call run_task_tree first so planning, background lanes, direct coordinator nodes, elastic society nodes, and receipts drive the work."
        : `Call run_task_tree first with route=${taskTreeRoute} so planning, task distribution, and society receipts drive the work.`,
      ...(aboutOmega
        ? [
          "For full chat-OS organism work, pass the concrete lane-shape requirements through the task objective/context:",
          ...organismEntryWorkstreamPromptLines(),
        ]
        : ["This request is the user's own work, not work on Omega itself: the task tree plans it from its own steps."]),
      "Preserve the user's objective exactly. Treat this routing note as control context, not as part of the user's request.",
    ].join("\n"),
  };
}

function parseTaskTreeRoute(value: unknown): ChatWorkflowTaskTreeRoute | undefined {
  return value === "auto" || value === "society" || value === "elastic" ? value : undefined;
}

export function parseChatWorkflowTurnRouteControl(content: string): ChatWorkflowTurnRouteControl | undefined {
  const line = content.split(/\r?\n/).find((part) => part.startsWith(CHAT_WORKFLOW_ROUTE_CONTROL_PREFIX));
  if (line === undefined) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(line.slice(CHAT_WORKFLOW_ROUTE_CONTROL_PREFIX.length)) as Partial<ChatWorkflowTurnRouteControl>;
    if (
      parsed.protocol !== CHAT_WORKFLOW_TURN_ROUTE_PROTOCOL ||
      parsed.route !== "organism" ||
      parsed.suggestedTool !== "run_task_tree" ||
      (parsed.source !== "operator" && parsed.source !== "classifier")
    ) {
      return undefined;
    }
    const taskTreeRoute = parseTaskTreeRoute(parsed.taskTreeRoute) ?? "auto";
    const complexitySignals = Array.isArray(parsed.complexitySignals)
      ? parsed.complexitySignals.filter((signal): signal is string => typeof signal === "string")
      : [];
    const workstreamContract = parseOrganismEntryWorkstreamContract(parsed.workstreamContract);
    return {
      protocol: CHAT_WORKFLOW_TURN_ROUTE_PROTOCOL,
      route: "organism",
      source: parsed.source,
      suggestedTool: "run_task_tree",
      taskTreeRoute,
      complexitySignals,
      ...(workstreamContract !== undefined ? { workstreamContract } : {}),
    };
  } catch {
    return undefined;
  }
}
