import type { JsonObject } from "@omega/core";
import {
  OMEGA_CHAT_TASK_TREE_RECEIPTS_PROTOCOL,
  type ChatTaskTreeReceiptRecord,
} from "./types.js";
import {
  workflowTaskTreeOrganCoverageFromJsonObjects,
  workflowTaskTreePartialOrganCoverageAction,
} from "../workflow-organ-coverage.js";
import {
  workflowTaskTreeLaneMixFromJsonObjects,
  workflowTaskTreePartialLaneMixAction,
} from "../workflow-lane-mix.js";
import {
  workflowOrganismPreflightAuditAction,
  workflowOrganismPreflightAuditFromJsonObjects,
} from "../workflow-organism-preflight-audit.js";
import {
  workflowTaskTreeDistributionRoutesReady,
  workflowTaskTreeExecutionCapabilitiesFromJsonObjects,
  workflowTaskTreeExecutionCapabilitiesJson,
} from "../workflow-task-tree-execution-capabilities.js";
import {
  parseOrganismEntryWorkstreamContract,
  type OrganismEntryWorkstreamContract,
} from "../task-tree-planning-intent.js";

function jsonObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  const raw = value?.[key];
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as JsonObject : undefined;
}

function workstreamContractFromReceipt(receipt: JsonObject): OrganismEntryWorkstreamContract | undefined {
  return parseOrganismEntryWorkstreamContract(jsonObjectField(jsonObjectField(receipt, "planningContext"), "workstreamContract"));
}

function receiptSummary(record: ChatTaskTreeReceiptRecord): JsonObject {
  const laneMix = workflowTaskTreeLaneMixFromJsonObjects([record.receipt]);
  const organCoverage = workflowTaskTreeOrganCoverageFromJsonObjects([record.receipt]);
  const preflightAudit = workflowOrganismPreflightAuditFromJsonObjects([record.receipt]);
  const executionCapabilities = workflowTaskTreeExecutionCapabilitiesFromJsonObjects([record.receipt]);
  const workstreamContract = workstreamContractFromReceipt(record.receipt);
  return {
    id: record.id,
    tool: record.tool,
    createdAt: record.createdAt,
    turn: record.turn,
    runId: record.runId,
    ...(record.resultId !== undefined ? { resultId: record.resultId } : {}),
    task: record.task,
    nodeCount: record.nodeCount,
    ...(laneMix !== undefined ? { laneMix: laneMix as unknown as JsonObject } : {}),
    ...(organCoverage !== undefined ? { organCoverage: organCoverage as unknown as JsonObject } : {}),
    ...(preflightAudit !== undefined ? { preflightAudit: preflightAudit as unknown as JsonObject } : {}),
    ...(executionCapabilities !== undefined
      ? { executionCapabilities: workflowTaskTreeExecutionCapabilitiesJson(executionCapabilities) }
      : {}),
    ...(workstreamContract !== undefined ? { workstreamContract: workstreamContract as unknown as JsonObject } : {}),
  };
}

function routeCapabilityAction(receipt: JsonObject | undefined): string | undefined {
  const capabilities = receipt !== undefined
    ? workflowTaskTreeExecutionCapabilitiesFromJsonObjects([receipt])
    : undefined;
  if (capabilities === undefined || workflowTaskTreeDistributionRoutesReady(capabilities)) {
    return undefined;
  }
  return "Recovered task-tree receipt has partial executable route capability; do not claim full Omega organism execution until background, direct, and an elastic or delegated society route are visible.";
}

export function taskTreeReceiptListReceipt(input: {
  readonly receipts: readonly ChatTaskTreeReceiptRecord[];
}): JsonObject {
  const latest = input.receipts.at(-1);
  const laneAction = latest !== undefined
    ? workflowTaskTreePartialLaneMixAction(workflowTaskTreeLaneMixFromJsonObjects([latest.receipt]))
    : undefined;
  const organAction = latest !== undefined
    ? workflowTaskTreePartialOrganCoverageAction(workflowTaskTreeOrganCoverageFromJsonObjects([latest.receipt]))
    : undefined;
  const preflightAction = latest !== undefined
    ? workflowOrganismPreflightAuditAction(workflowOrganismPreflightAuditFromJsonObjects([latest.receipt]))
    : undefined;
  const routeAction = routeCapabilityAction(latest?.receipt);
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_TREE_RECEIPTS_PROTOCOL,
    mode: "list",
    readOnly: true,
    count: input.receipts.length,
    receipts: input.receipts.map(receiptSummary),
    ...(latest !== undefined ? { latest: receiptSummary(latest) } : {}),
    nextActions: [
      ...(preflightAction !== undefined ? [preflightAction] : []),
      ...(laneAction !== undefined ? [laneAction] : []),
      ...(organAction !== undefined ? [organAction] : []),
      ...(routeAction !== undefined ? [routeAction] : []),
      "Call task_tree_receipts with latest:true or an id to retrieve the full dispatch receipt.",
      "Pass the returned receipt to drive_task_tree or advance_task_tree instead of re-planning the same tree.",
    ],
  };
}

export function taskTreeReceiptDetailReceipt(input: {
  readonly id: string;
  readonly receipts: readonly ChatTaskTreeReceiptRecord[];
}): JsonObject {
  const record = input.receipts.find((receipt) => receipt.id === input.id);
  if (record === undefined) {
    return {
      ok: false,
      protocol: OMEGA_CHAT_TASK_TREE_RECEIPTS_PROTOCOL,
      mode: "detail",
      readOnly: true,
      id: input.id,
      reason: "not_found",
      count: input.receipts.length,
      nextActions: ["Call task_tree_receipts without id to list available receipt ids."],
    };
  }
  const organAction = workflowTaskTreePartialOrganCoverageAction(
    workflowTaskTreeOrganCoverageFromJsonObjects([record.receipt]),
  );
  const laneAction = workflowTaskTreePartialLaneMixAction(
    workflowTaskTreeLaneMixFromJsonObjects([record.receipt]),
  );
  const preflightAction = workflowOrganismPreflightAuditAction(
    workflowOrganismPreflightAuditFromJsonObjects([record.receipt]),
  );
  const routeAction = routeCapabilityAction(record.receipt);
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_TREE_RECEIPTS_PROTOCOL,
    mode: "detail",
    readOnly: true,
    ...receiptSummary(record),
    receipt: record.receipt,
    nextActions: [
      ...(preflightAction !== undefined ? [preflightAction] : []),
      ...(laneAction !== undefined ? [laneAction] : []),
      ...(organAction !== undefined ? [organAction] : []),
      ...(routeAction !== undefined ? [routeAction] : []),
      "Pass receipt to drive_task_tree for the normal bounded continue path, or advance_task_tree for one explicit step.",
      "Inspect background tasks before treating dependency evidence as complete.",
    ],
  };
}

export function taskTreeReceiptLatestReceipt(input: {
  readonly receipts: readonly ChatTaskTreeReceiptRecord[];
}): JsonObject {
  const latest = input.receipts.at(-1);
  if (latest === undefined) {
    return {
      ok: false,
      protocol: OMEGA_CHAT_TASK_TREE_RECEIPTS_PROTOCOL,
      mode: "detail",
      readOnly: true,
      reason: "none",
      count: 0,
      nextActions: ["Call dispatch_task_tree for a new complex task before advancing one."],
    };
  }
  return taskTreeReceiptDetailReceipt({ id: latest.id, receipts: input.receipts });
}
