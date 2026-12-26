import { createHash } from "node:crypto";

import type { JsonObject } from "../../types.js";
import { ManagedAgentError } from "./errors.js";
import type { CommandPlanStep, ManagedApprovalActionBinding } from "./types.js";

/** Keep exact approval review payloads durable but bounded. Oversize actions fail before execution. */
export const MANAGED_APPROVAL_REVIEW_MAX_CHARS = 65_536;

/** Canonical JSON used by both authorization hashes and reviewer-visible argument rendering. */
export function canonicalApprovalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (Array.isArray(value)) return `[${value.map(canonicalApprovalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalApprovalJson(record[key])}`)
      .join(",")}}`;
  }
  throw new ManagedAgentError("executor_failed", `Approval action cannot encode a ${typeof value} value.`);
}

/** Bind authority to the complete action, independent of JSON object insertion order. */
export function approvalActionHash(
  step: CommandPlanStep,
  action?: ManagedApprovalActionBinding
): string {
  if (action !== undefined && action.toolName !== step.command) {
    throw new ManagedAgentError("executor_failed", "Approval action binding does not match the requested tool.", {
      command: step.command,
      toolName: action.toolName
    });
  }
  const body = action === undefined
    ? { kind: "command", command: step.command, args: [...(step.args ?? [])] }
    : action;
  return `sha256:${createHash("sha256").update(canonicalApprovalJson(body)).digest("hex")}`;
}

/** Exact reviewer-visible command for a tool call. Refuse payloads too large to inspect safely. */
export function approvalReviewCommand(toolName: string, args: JsonObject): readonly string[] {
  const json = canonicalApprovalJson(args ?? {});
  if (json.length > MANAGED_APPROVAL_REVIEW_MAX_CHARS) {
    throw new ManagedAgentError(
      "executor_failed",
      `Approval action ${toolName} has ${json.length} argument characters, exceeding the ${MANAGED_APPROVAL_REVIEW_MAX_CHARS}-character review limit.`
    );
  }
  return [toolName, json];
}

/**
 * Stable bounded step display. The suffix keeps distinct long actions distinguishable: it is the hash of the whole
 * canonical JSON. A long action is cut at its end, so its short values stand first: whom a message was for is not lost
 * behind its text. Every whole member before the cut is exact.
 */
export function approvalActionSummary(args: JsonObject): string {
  const json = canonicalApprovalJson(args ?? {});
  if (json.length <= 400) return json;
  const digest = createHash("sha256").update(json).digest("hex");
  return `${textStart(shortValuesFirst(args), 320)}...[sha256:${digest}]`;
}

/** The same JSON object with its shortest members first; members of one length stay in the order of their names. */
function shortValuesFirst(args: JsonObject): string {
  const members = Object.keys(args)
    .filter((key) => args[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalApprovalJson(args[key])}`);
  return `{${members.sort((one, other) => one.length - other.length).join(",")}}`;
}
import { textStart } from "../../society-text-cut.js";
