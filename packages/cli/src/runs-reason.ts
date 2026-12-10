import type { DurableRunRecord, JsonObject } from "@omega/core";
import { ownField, regExpTest } from "./own-fields.js";

/**
 * The reason code `omega runs list` and `omega runs get` show: core's, as `summarizeDurableRun` carries it in `reason`
 * (core runs-reason.ts), plus NO_MCP_TOOL_MISSING for a run saved with `omega run --durable --no-mcp` that failed on
 * a tool its worker had no MCP server for. A success, a running run and a queued run with no attempt scheduled have
 * none (`null`).
 */

/** The worker's --no-mcp refusal (run-mcp.ts `refuseBridged`), or core's agent contract error for an unknown tool. */
const NO_MCP_ERROR = /--no-mcp|No tool is registered for /u;

/** run-mcp.ts `storedRunMcpOff`, read here without loading the MCP bridge: the own key `omegaRunMcpMode` holds "off". */
function savedWithNoMcp(metadata: JsonObject | undefined): boolean {
  return metadata !== undefined && metadata !== null && typeof metadata === "object" && Object.hasOwn(metadata, "omegaRunMcpMode") &&
    ownField(metadata, "omegaRunMcpMode") === "off";
}

function summaryText(summary: JsonObject, key: string): string | null {
  const value: unknown = Object.hasOwn(summary, key) ? ownField(summary, key) : undefined;
  return typeof value === "string" ? value : null;
}

/** The code for a summary from `summarizeDurableRun(record)`. */
export function runsReason(record: DurableRunRecord, summary: JsonObject): string | null {
  const reason = summaryText(summary, "reason");
  if ((reason === "RUN_ERROR" || reason === "NOT_RETRYABLE") && savedWithNoMcp(record.metadata) &&
      typeof record.error === "string" && regExpTest(NO_MCP_ERROR, record.error)) return "NO_MCP_TOOL_MISSING";
  return reason;
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function shown(value: unknown): string {
  return typeof value === "number" || typeof value === "string" ? String(value) : "?";
}

/** The lines `omega runs get` prints under the run's row: reason, error, retry policy, attempts used and refusals. */
export function runsDetailLines(record: DurableRunRecord, summary: JsonObject): string[] {
  const lines: string[] = [];
  const reason = runsReason(record, summary);
  if (reason !== null) lines.push(`reason: ${reason}`);
  if (typeof record.error === "string" && record.error.length > 0) lines.push(`error: ${record.error}`);
  const retry: unknown = field(summary, "retry");
  if (retry === null || typeof retry !== "object") {
    lines.push("retry policy: none", `attempts used: ${record.startedAt ? 1 : 0}`);
    return lines;
  }
  const max = shown(field(retry, "maxAttempts"));
  lines.push(`retry policy: max ${max} attempts, backoff ${shown(field(retry, "backoffMs"))} ms x${shown(field(retry, "backoffFactor"))} up to ${shown(field(retry, "maxBackoffMs"))} ms`);
  lines.push(`attempts used: ${shown(field(retry, "attemptsUsed"))} of ${max}`);
  for (const [key, label] of [["notBefore", "next attempt after"], ["retryRefused", "retry refused"], ["spendRetryRefused", "spend retry refused"], ["limitRetryRefused", "limit retry refused"]] as const) {
    const value = field(retry, key);
    if (typeof value === "string" && (key !== "notBefore" || record.status === "queued")) lines.push(`${label}: ${value}`); // only a queued run has a next attempt
  }
  return lines;
}
