import type { JsonObject, JsonValue } from "@omega/core";
import type { ChatTaskTreeReceiptRecord } from "../task-tree-receipts-tool.js";
import {
  OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL,
  type TaskTreeStatus,
} from "../task-tree-status-tool.js";
import {
  summarizeTaskTreeArtifactPending,
  taskTreeArtifactPendingNoteLines,
} from "../task-tree-node-artifacts/index.js";
import { formatOrganismEntryWorkstreamContractSummary } from "../task-tree-planning-intent.js";
import { formatWorkflowTaskTreeLaneMixSummary } from "../workflow-lane-mix.js";
import { formatWorkflowTaskTreeOrganCoverageSummary } from "../workflow-organ-coverage.js";
import { formatWorkflowOrganismPreflightAuditSummary } from "../workflow-organism-preflight-audit.js";
import {
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "../workflow-cockpit-summary.js";
import type { TaskTreeCommandParseError } from "./input.js";
import type {
  TaskTreeOperatorDriveReceipt,
  TaskTreeOperatorRunReceipt,
} from "./types.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export function formatNoTaskTreeReceipt(
  json: boolean,
  receiptCount: number,
  receiptId: string | undefined,
  workflow?: ChatWorkflowCockpitSummary,
): string {
  const receipt = {
    ok: false,
    protocol: OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL,
    mode: "status",
    reason: receiptId !== undefined ? "receipt_not_found" : "no_task_tree_receipts",
    ...(receiptId !== undefined ? { receiptId } : {}),
    receiptCount,
    ...(workflow !== undefined ? { workflow } : {}),
    nextActions: [
      "Start complex work with /task-tree run <task> --route elastic, or inspect /tasks --json for background-only lanes.",
      "If you have a receipt id, retry with /task-tree --receipt-id <id> --json.",
    ],
  };
  if (json) {
    return `${JSON.stringify({ taskTree: receipt })}\n`;
  }
  return [
    "",
    "  No durable task-tree receipt is available in this session.",
    ...(workflow !== undefined ? [`  workflow ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Start complex dependency-shaped work with /task-tree run <task> --route elastic, then inspect with /task-tree --json.",
    "  Safe next: /task-tree run <task> --route elastic | /tasks --json | /help task-tree",
    "",
  ].join("\n");
}

export function formatInvalidTaskTreeReceipt(
  json: boolean,
  record: ChatTaskTreeReceiptRecord,
  workflow?: ChatWorkflowCockpitSummary,
): string {
  const receipt = {
    ok: false,
    protocol: OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL,
    mode: "status",
    reason: "invalid_task_tree_receipt",
    receiptId: record.id,
    receiptCount: 1,
    ...(workflow !== undefined ? { workflow } : {}),
    nextActions: [
      "The stored receipt could not be parsed as a dispatch_task_tree tree receipt.",
      "Inspect /tasks --json and avoid reusing this receipt for continuation.",
    ],
  };
  if (json) {
    return `${JSON.stringify({ taskTree: receipt })}\n`;
  }
  return [
    "",
    `  Task-tree receipt ${record.id} is stored but could not be parsed.`,
    ...(workflow !== undefined ? [`  workflow ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Safe next: /task-tree --json | /tasks --json",
    "",
  ].join("\n");
}

export function formatTaskTreeStatusHuman(
  receipt: JsonObject,
  record: ChatTaskTreeReceiptRecord,
  status: TaskTreeStatus,
  workflow?: ChatWorkflowCockpitSummary,
): string {
  const counts = status.counts;
  const lines = [
    "",
    `  task tree: ${record.task}`,
    `    receipt   ${record.id} | nodes=${counts.done}/${counts.total} done | remaining=${counts.remaining}`,
    `    state     running=${counts.running} ready=${counts.ready} waiting=${counts.waiting} merge=${counts.mergePending} blocked=${counts.blocked} failed=${counts.failed}`,
    // Honest completion note: results that are only proposals (no writable worktree) must never
    // read as landed files. Empty for healthy trees, ≤2 plain-word lines otherwise.
    ...taskTreeArtifactPendingNoteLines(summarizeTaskTreeArtifactPending(status.nodes))
      .map((note) => `    note      ${note}`),
  ];
  if (workflow !== undefined) {
    lines.push(`    workflow  ${formatWorkflowCockpitSummary(workflow)}`);
  }
  if (status.organCoverage !== undefined) {
    lines.push(`    organs    ${formatWorkflowTaskTreeOrganCoverageSummary(status.organCoverage, { prefix: false })}`);
  }
  if (status.laneMix !== undefined) {
    lines.push(`    lanes     ${formatWorkflowTaskTreeLaneMixSummary(status.laneMix, { prefix: false })}`);
  }
  const executionCapabilities = formatExecutionCapabilities(receipt.executionCapabilities);
  if (executionCapabilities !== undefined) {
    lines.push(`    routes    ${executionCapabilities}`);
  }
  if (status.preflightAudit !== undefined) {
    lines.push(`    preflight ${formatWorkflowOrganismPreflightAuditSummary(status.preflightAudit, { prefix: false })}`);
  }
  const workstreamContractSummary = status.workstreamContract !== undefined
    ? formatOrganismEntryWorkstreamContractSummary(status.workstreamContract)
    : undefined;
  if (workstreamContractSummary !== undefined) {
    lines.push(`    contract ${workstreamContractSummary}`);
  }
  lines.push(...formatTaskTreePlanLines(record.receipt, status));
  if (status.readyBackgroundNodes.length > 0) {
    lines.push(`    ready bg  ${formatNodeList(status.readyBackgroundNodes)}`);
  }
  if (status.readyDirectNodes.length > 0) {
    lines.push(`    ready dir ${formatNodeList(status.readyDirectNodes)}`);
  }
  if (status.readySocietyNodes.length > 0) {
    lines.push(`    ready soc ${formatNodeList(status.readySocietyNodes)}`);
  }
  if (status.readySocietyParallelTeamRoutes.length > 0) {
    lines.push(`    soc teams ${formatSocietyParallelTeamRoutes(status.readySocietyParallelTeamRoutes)}`);
  }
  if (status.runningNodes.length > 0) {
    lines.push(`    running   ${formatNodeList(status.runningNodes)}`);
  }
  if (status.mergePendingNodes.length > 0) {
    lines.push(`    merge     ${formatMergePendingNodeList(status.mergePendingNodes)}`);
  }
  if (status.blockedNodes.length > 0) {
    lines.push(`    blocked   ${formatNodeList(status.blockedNodes)}`);
  }
  if (status.waitingNodes.length > 0) {
    lines.push(`    waiting   ${formatNodeList(status.waitingNodes)}`);
  }
  const nextActions = Array.isArray(receipt.nextActions)
    ? (receipt.nextActions as JsonValue[])
      .map((item) => String(item))
      .filter((item) => item !== workstreamContractSummary)
      .slice(0, 2)
    : [];
  for (const action of nextActions) {
    lines.push(`    next      ${action}`);
  }
  lines.push("    inspect   /task-tree --json | /tasks --json");
  lines.push("");
  return lines.join("\n");
}

export function formatTaskTreeCommandError(
  line: string,
  parsed: TaskTreeCommandParseError,
): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token: parsed.token,
    reason: parsed.reason,
    ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
    detail: parsed.detail,
    valid: ["/task-tree", "/task-tree --json", "/task-tree run <task>", "/task-tree drive", "/task-tree drive <id> --route elastic --json", "/task-tree --receipt-id <id> --json"],
    examples: ["/task-tree --json", "/task-tree run refactor the parser --route elastic --json", "/task-tree drive --route elastic --json", "/task-tree --receipt-id tasktree-1 --json"],
    safeNextCommands: ["/task-tree --json", "/task-tree drive --route elastic", "/task-tree run <task> --route elastic", "/tasks --json"],
    next: {
      help: "/help task-tree",
      commandsJson: "/commands task-tree --json",
      safeCommands: ["/task-tree --json", "/task-tree drive --route elastic", "/task-tree run <task> --route elastic", "/tasks --json"],
    },
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  const reason = parsed.reason === "missing-arguments" ? "missing required arguments" : "received unexpected arguments";
  return [
    "",
    `  Command not run: /task-tree ${reason}.`,
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    "  Valid: /task-tree | /task-tree --json | /task-tree run <task> | /task-tree drive [id] | /task-tree --receipt-id <id> --json",
    "  Try: /task-tree run refactor the parser --route elastic --json",
    "  Continue: /task-tree drive --route elastic --json",
    "  Safe next: /task-tree --json | /task-tree drive --route elastic | /tasks --json",
    "  Search: /help task-tree",
    "",
  ].join("\n");
}

export function formatTaskTreeOperatorRunReceipt(
  receipt: TaskTreeOperatorRunReceipt,
  json: boolean,
): string {
  if (json) {
    return `${JSON.stringify({ taskTree: receipt })}\n`;
  }
  const result = isJsonObject(receipt.result) ? receipt.result : undefined;
  const drive = isJsonObject(result?.drive) ? result.drive : undefined;
  return [
    "",
    `  task-tree run: ${receipt.ok ? "started" : "not started"} · route=${receipt.route}`,
    `    task      ${receipt.task}`,
    `    tool      ${receipt.toolAvailable ? receipt.tool : "run_task_tree unavailable"}`,
    ...(receipt.resultId !== undefined ? [`    result    ${receipt.resultId}`] : []),
    ...(receipt.error !== undefined ? [`    error     ${receipt.error}`] : []),
    `    receipts  ${receipt.persistedReceipts.length > 0 ? receipt.persistedReceipts.join(" | ") : "none"} · total=${receipt.receiptCount}`,
    ...formatTaskTreePlanLines(result?.dispatch, drive?.finalStatus),
    ...receipt.nextActions.slice(0, 4).map((action) => `    next      ${action}`),
    "    inspect   /task-tree --json | /tasks --json",
    "    safety    operator command; provider/tool runtime may run; no direct shell; downstream approvals still apply",
    "",
  ].join("\n");
}

export function formatTaskTreeOperatorDriveReceipt(
  receipt: TaskTreeOperatorDriveReceipt,
  json: boolean,
): string {
  if (json) {
    return `${JSON.stringify({ taskTree: receipt })}\n`;
  }
  return [
    "",
    `  task-tree drive: ${receipt.ok ? "continued" : "not continued"} · route=${receipt.route}`,
    `    selector  ${receipt.selector.receiptId !== undefined ? receipt.selector.receiptId : "latest"}`,
    `    tool      ${receipt.toolAvailable ? receipt.tool : "drive_task_tree unavailable"}`,
    ...(receipt.resultId !== undefined ? [`    result    ${receipt.resultId}`] : []),
    ...(receipt.error !== undefined ? [`    error     ${receipt.error}`] : []),
    `    receipts  total=${receipt.receiptCount}`,
    ...formatTaskTreePlanLines(undefined, isJsonObject(receipt.result) ? receipt.result.finalStatus : undefined),
    ...receipt.nextActions.slice(0, 4).map((action) => `    next      ${action}`),
    "    inspect   /task-tree --json | /tasks --json",
    "    safety    operator command; provider/tool runtime may run; no direct shell; downstream approvals still apply",
    "",
  ].join("\n");
}

// Display the recorded plan, using current node states when a status receipt is available.
// This runs after the operator command; it is not a pre-dispatch observer.
function formatTaskTreePlanLines(planValue: unknown, statusValue: unknown): string[] {
  const plan = isJsonObject(planValue) ? planValue : undefined;
  const status = isJsonObject(statusValue) ? statusValue : undefined;
  const planNodes = Array.isArray(plan?.nodes) ? plan.nodes.filter(isJsonObject) : [];
  const nodes = (Array.isArray(status?.nodes) ? status.nodes.filter(isJsonObject) : planNodes)
    .filter((node) => typeof node.id === "string" && typeof node.lane === "string" && Array.isArray(node.dependsOn));
  if (nodes.length === 0) return [];
  const lines = [`    plan      ${nodes.length} nodes`];
  if (typeof plan?.rationale === "string" && plan.rationale.trim().length > 0) {
    lines.push(`    rationale ${plan.rationale}`);
  }
  const waves = Array.isArray(plan?.waves)
    ? plan.waves.filter((wave): wave is string[] => Array.isArray(wave) && wave.length > 0 && wave.every((id) => typeof id === "string"))
    : [];
  if (waves.length > 0) lines.push(`    waves     ${waves.map((wave) => wave.join(", ")).join(" -> ")}`);
  for (const node of nodes) {
    const dependencies = Array.isArray(node.dependsOn) ? node.dependsOn.filter((id) => typeof id === "string") : [];
    const execution = typeof node.executionLane === "string" ? ` | execution=${node.executionLane}` : "";
    const state = typeof node.state === "string" ? ` | state=${node.state}` : "";
    const title = typeof node.title === "string" ? ` | ${node.title}` : "";
    lines.push(`    node      ${node.id} | lane=${node.lane}${execution}${state} | after=${dependencies.join(", ") || "none"}${title}`);
    const origin = planNodes.find((planned) => planned.id === node.id)?.addedByOmega;
    if (typeof origin === "string") lines.push(`              ${origin}`);
  }
  return lines;
}

function formatNodeList(
  nodes: readonly {
    readonly id: string;
    readonly title: string;
    readonly executionLane: string;
    readonly state: string;
  }[],
): string {
  return nodes.slice(0, 4).map((node) => `${node.id}:${node.state}/${node.executionLane}`).join(" | ") +
    (nodes.length > 4 ? ` | +${nodes.length - 4} more` : "");
}

function formatMergePendingNodeList(
  nodes: readonly {
    readonly id: string;
    readonly title: string;
    readonly executionLane: string;
    readonly state: string;
    readonly taskId?: string;
    readonly mergeCommand?: string;
  }[],
): string {
  return nodes.slice(0, 4).map((node) => {
    const command = node.mergeCommand ?? (node.taskId !== undefined ? `/merge-task ${node.taskId}` : undefined);
    return `${node.id}:${node.state}/${node.executionLane}${command !== undefined ? ` -> ${command}` : ""}`;
  }).join(" | ") + (nodes.length > 4 ? ` | +${nodes.length - 4} more` : "");
}

function formatExecutionCapabilities(value: JsonValue | undefined): string | undefined {
  if (!isJsonObject(value)) return undefined;
  const routes = isJsonObject(value.routes) ? value.routes : undefined;
  if (routes === undefined) return undefined;
  return [
    `background ${yesNo(routeAvailable(routes.background))}`,
    `direct ${yesNo(routeAvailable(routes.direct))}`,
    `elastic ${yesNo(routeAvailable(routes.elastic))}`,
    `society ${yesNo(routeAvailable(routes.society))}`,
    `core ${yesNo(value.taskTreeCoreReady === true)}`,
    `three-lane ${yesNo(value.threeLaneToolsReady === true)}`,
  ].join("; ");
}

function formatSocietyParallelTeamRoutes(
  routes: TaskTreeStatus["readySocietyParallelTeamRoutes"],
): string {
  return routes.slice(0, 3).map((route) =>
    `${route.nodeId}: ${route.parallelTeams.slice(0, 3).join(", ")}`,
  ).join(" | ") + (routes.length > 3 ? ` | +${routes.length - 3} more` : "");
}

function routeAvailable(value: JsonValue | undefined): boolean {
  return isJsonObject(value) && value.available === true;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}
