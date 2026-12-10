import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";
import { formatWorkflowRouteReceiptInspection } from "./workflow-receipt-surface.js";
import {
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
  CHAT_WORKFLOW_ROUTE_OVERRIDES,
  describeChatWorkflowRouteOverride,
  parseChatWorkflowRouteOverride,
  type ChatWorkflowRouteOverride,
} from "./workflow-route-override.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { writeOut } from "./utils.js";

const WORKFLOW_ROUTE_PROTOCOL = "omega-chat-workflow-route-control/v0";
const WORKFLOW_ROUTE_ERROR_PROTOCOL = "omega-chat-workflow-route-error/v0";

/**
 * Line mode's `/route society` and `/route elastic` (it has no in-process team lane): the turn enters `run_task_tree`,
 * and each society step of the planner's plan runs one team (fixed-roster under `society`, elastic under `elastic`), or
 * under `society` parallel teams, derived for a request about Omega or named in a tool call's `parallelTeams`
 * (`task-tree-society-parallel-teams.ts`). The full-screen terminal runs its team directly for a turn it does not route there.
 */
export const LINE_MODE_SOCIETY_POLICY =
  "society and elastic plan your request with the task tree; each society step of that plan runs one team, " +
  "or, under society, parallel teams: those the chat derives for a request about Omega from the plan's own " +
  "workstream steps, or those a tool call names in parallelTeams " +
  "(the full-screen terminal runs the team directly for a turn it does not send to the task tree)";

export interface WorkflowRouteSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getMode: () => ChatWorkflowRouteOverride;
  readonly setMode: (mode: ChatWorkflowRouteOverride) => void;
  readonly getLastReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly societyRoutesViaTaskTree?: boolean;
}

interface ParsedWorkflowRouteArgs {
  readonly json: boolean;
  readonly token: string;
  readonly rawMode?: string;
  readonly mode?: ChatWorkflowRouteOverride;
  readonly inspectReceipt?: boolean;
  readonly receiptSelector?: string;
}

export function createWorkflowRouteSlashCommand<Ctx>(
  input: WorkflowRouteSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/route",
    // `/society-mode` is aliased here so line-mode honors it too: the `/society` cockpit's headline CTA is
    // "/society-mode elastic", which previously dead-ended with "Unknown slash command" outside the TUI (the
    // TUI resolves /society-mode via its native slash layer; line-mode had no handler). elastic/auto/… map
    // straight through parseChatWorkflowRouteOverride. QA-confirmed 2026-07-02.
    aliases: ["/routing", "/workflow-mode", "/society-mode"],
    summary: "inspect/override chat route - elastic|auto|direct|organism|society|last (also /society-mode)",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseWorkflowRouteArgs(line, input.json);
      if (parsed.inspectReceipt === true) {
        const receipt = input.getLastReceipt?.();
        writeOut(input.io, formatWorkflowRouteReceiptInspection({
          ...(receipt !== undefined ? { receipt } : {}),
          json: parsed.json,
          selector: parsed.receiptSelector ?? "last",
        }));
        return;
      }
      const workflow = workflowRouteCockpit(input);
      if (parsed.rawMode !== undefined && parsed.mode === undefined) {
        writeOut(input.io, formatWorkflowRouteError(parsed, workflow));
        return;
      }
      if (parsed.mode !== undefined) {
        input.setMode(parsed.mode);
      }
      writeOut(input.io, formatWorkflowRouteReceipt({
        mode: input.getMode(),
        json: parsed.json,
        changed: parsed.mode !== undefined,
        societyRoutesViaTaskTree: input.societyRoutesViaTaskTree === true,
        ...(workflow !== undefined ? { workflow } : {}),
      }));
    },
  };
}

function workflowRouteCockpit(input: Pick<WorkflowRouteSlashCommandInput, "getLastReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function parseWorkflowRouteArgs(line: string, globalJson: boolean): ParsedWorkflowRouteArgs {
  const trimmed = line.trim();
  const [token = "/route", ...args] = trimmed.split(/\s+/);
  let json = globalJson;
  const body = args.filter((arg) => {
    if (arg === "--json") {
      json = true;
      return false;
    }
    return true;
  });
  const rawMode = body[0];
  if (rawMode === undefined) {
    return { json, token };
  }
  if (isReceiptSelector(rawMode)) {
    return {
      json,
      token,
      rawMode,
      inspectReceipt: true,
      receiptSelector: rawMode,
    };
  }
  const mode = parseChatWorkflowRouteOverride(rawMode);
  return {
    json,
    token,
    rawMode,
    ...(mode !== undefined ? { mode } : {}),
  };
}

function isReceiptSelector(value: string): boolean {
  return value === "last" || value === "receipt" || value === "settled" || value === "status";
}

function workflowRouteCommon(input: {
  readonly mode: ChatWorkflowRouteOverride;
  readonly changed: boolean;
  readonly societyRoutesViaTaskTree: boolean;
  readonly workflow?: ChatWorkflowCockpitSummary;
}) {
  return {
    protocol: WORKFLOW_ROUTE_PROTOCOL,
    command: "/route",
    changed: input.changed,
    mode: input.mode,
    description: describeChatWorkflowRouteOverride(input.mode),
    valid: CHAT_WORKFLOW_ROUTE_OVERRIDES,
    classicPolicy: input.societyRoutesViaTaskTree
      ? LINE_MODE_SOCIETY_POLICY
      : "society and elastic route overrides require a runtime society lane",
    execution: {
      modelTurn: false,
      pendingTurnQueued: false,
      affectsFutureTurns: true,
    },
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
  };
}

export function formatWorkflowRouteReceipt(input: {
  readonly mode: ChatWorkflowRouteOverride;
  readonly json: boolean;
  readonly changed: boolean;
  readonly societyRoutesViaTaskTree: boolean;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const receipt = workflowRouteCommon(input);
  if (input.json) {
    return `${JSON.stringify({ workflowRoute: receipt })}\n`;
  }
  return [
    "",
    `  route ${input.changed ? "set" : "current"}: ${describeChatWorkflowRouteOverride(input.mode)}`,
    ...(input.workflow !== undefined ? [`  workflow: ${formatWorkflowCockpitSummary(input.workflow)}`] : []),
    `  options: ${CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER.join(" | ")}`,
    input.societyRoutesViaTaskTree
      ? `  line mode: ${LINE_MODE_SOCIETY_POLICY}`
      : "  runtime: society/elastic overrides use the active society lane",
    ""
  ].join("\n");
}

function formatWorkflowRouteError(input: ParsedWorkflowRouteArgs, workflow?: ChatWorkflowCockpitSummary): string {
  if (input.json) {
    return `${JSON.stringify({
      workflowRouteError: {
        protocol: WORKFLOW_ROUTE_ERROR_PROTOCOL,
        command: "/route",
        token: input.token,
        requested: input.rawMode,
        valid: CHAT_WORKFLOW_ROUTE_OVERRIDES,
        execution: {
          modelTurn: false,
          pendingTurnQueued: false,
        },
        ...(workflow !== undefined ? { workflow } : {}),
      },
    })}\n`;
  }
  return [
    "",
    `  Unknown route: ${input.rawMode ?? ""}`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    `  Valid: ${CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER.join(" | ")}`,
    ""
  ].join("\n");
}
