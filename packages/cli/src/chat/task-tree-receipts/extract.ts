import type { JsonObject, ToolResult } from "@omega/core";
import { parseTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import {
  CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL,
  type ChatTaskTreeReceiptRecord,
  type ChatTaskTreeReceiptOrigin,
  type TaskTreeReceiptExtractionOptions,
} from "./types.js";

const MAX_RECEIPTS = 20;

function isJsonObjectValue(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: Record<string, unknown>, key: string, max = 4000): string | undefined {
  const raw = value[key];
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? textStart(trimmed, max) : undefined;
}

function numberField(value: Record<string, unknown>, key: string): number | undefined {
  const raw = value[key];
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : undefined;
}

function sanitizeIdSegment(value: string): string {
  const safe = value
    .trim()
    .replace(/[^a-zA-Z0-9._:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return safe.length > 0 ? safe : "result";
}

function receiptRecordId(input: {
  readonly turn: number;
  readonly runId: string;
  readonly resultId: string;
  readonly index: number;
}): string {
  return [
    "task-tree",
    `turn-${Math.max(0, Math.trunc(input.turn))}`,
    sanitizeIdSegment(input.runId),
    sanitizeIdSegment(input.resultId),
    String(input.index),
  ].join("-");
}

function parseReceiptOrigin(value: unknown): ChatTaskTreeReceiptOrigin | undefined {
  if (!isJsonObjectValue(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const sessionId = stringField(entry, "sessionId", 180);
  const durableRunRecordId = stringField(entry, "durableRunRecordId", 180);
  const controllerRunId = stringField(entry, "controllerRunId", 180);
  return sessionId !== undefined && durableRunRecordId !== undefined && controllerRunId !== undefined
    ? { sessionId, durableRunRecordId, controllerRunId }
    : undefined;
}

export function parseTaskTreeReceiptRecord(value: unknown): ChatTaskTreeReceiptRecord | undefined {
  if (!isJsonObjectValue(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  if (entry.protocol !== CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL || entry.tool !== "dispatch_task_tree") {
    return undefined;
  }
  const id = stringField(entry, "id", 180);
  const createdAt = stringField(entry, "createdAt", 80);
  const turn = numberField(entry, "turn");
  const runId = stringField(entry, "runId", 180);
  const resultId = stringField(entry, "resultId", 180);
  const origin = entry.origin === undefined ? undefined : parseReceiptOrigin(entry.origin);
  const receipt = isJsonObjectValue(entry.receipt) ? entry.receipt : undefined;
  const parsed = parseTaskTreeDispatchReceipt(receipt);
  if (
    id === undefined ||
    createdAt === undefined ||
    turn === undefined ||
    runId === undefined ||
    receipt === undefined ||
    parsed === undefined ||
    (entry.origin !== undefined && origin === undefined)
  ) {
    return undefined;
  }
  return {
    id,
    protocol: CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL,
    tool: "dispatch_task_tree",
    createdAt,
    turn,
    runId,
    ...(origin !== undefined ? { origin } : {}),
    ...(resultId !== undefined ? { resultId } : {}),
    task: parsed.task,
    nodeCount: parsed.nodes.length,
    receipt,
  };
}

export function normalizeTaskTreeReceiptRecords(
  records: readonly unknown[],
  maxReceipts = MAX_RECEIPTS,
): ChatTaskTreeReceiptRecord[] {
  const normalized: ChatTaskTreeReceiptRecord[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const parsed = parseTaskTreeReceiptRecord(record);
    if (parsed === undefined || seen.has(parsed.id)) {
      continue;
    }
    seen.add(parsed.id);
    normalized.push(parsed);
  }
  return normalized.slice(Math.max(0, normalized.length - Math.max(1, Math.trunc(maxReceipts))));
}

export function extractTaskTreeReceiptRecordsFromToolResults(
  toolResults: readonly ToolResult[],
  options: TaskTreeReceiptExtractionOptions,
): ChatTaskTreeReceiptRecord[] {
  const createdAt = options.createdAt ?? new Date().toISOString();
  const records: ChatTaskTreeReceiptRecord[] = [];
  for (const [index, result] of toolResults.entries()) {
    if (!result.ok || !isJsonObjectValue(result.content)) {
      continue;
    }
    const receipt = dispatchReceiptFromToolResult(result);
    if (receipt === undefined) {
      continue;
    }
    const parsed = parseTaskTreeDispatchReceipt(receipt);
    if (parsed === undefined) {
      continue;
    }
    records.push({
      id: receiptRecordId({
        turn: options.turn,
        runId: options.runId,
        resultId: result.id,
        index,
      }),
      protocol: CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL,
      tool: "dispatch_task_tree",
      createdAt,
      turn: Math.max(0, Math.trunc(options.turn)),
      runId: options.runId,
      ...(options.origin !== undefined ? { origin: options.origin } : {}),
      resultId: result.id,
      task: parsed.task,
      nodeCount: parsed.nodes.length,
      receipt,
    });
  }
  return records;
}

function dispatchReceiptFromToolResult(result: ToolResult): JsonObject | undefined {
  if (result.name === "dispatch_task_tree" && isJsonObjectValue(result.content)) {
    return result.content;
  }
  if (result.name === "run_task_tree" && isJsonObjectValue(result.content)) {
    return isJsonObjectValue(result.content.dispatch) ? result.content.dispatch : undefined;
  }
  return undefined;
}

export function appendTaskTreeReceiptsFromToolResults(
  target: ChatTaskTreeReceiptRecord[],
  toolResults: readonly ToolResult[],
  options: TaskTreeReceiptExtractionOptions,
): ChatTaskTreeReceiptRecord[] {
  const extracted = extractTaskTreeReceiptRecordsFromToolResults(toolResults, options);
  if (extracted.length === 0) {
    return [];
  }
  const existingIds = new Set(target.map((record) => record.id));
  const next = normalizeTaskTreeReceiptRecords([...target, ...extracted]);
  target.splice(0, target.length, ...next);
  const ids = new Set(target.map((record) => record.id));
  return extracted.filter((record) => !existingIds.has(record.id) && ids.has(record.id));
}
import { textStart } from "../../society/text-start.js";
