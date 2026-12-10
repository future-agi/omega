/**
 * Approval binding for `run_orchestration_script`. The gate records hashes of the script, args and resolved options
 * shown on the card under the tool call id, chat session and principal. The tool consumes the record and refuses with
 * `script_not_approved` if the hashes differ, or if there is no record and the chat is outside full-access mode.
 *
 * The hash is `orchestrationScriptHash`: sha256 over the script string encoded as UTF-8. A string with a lone
 * surrogate encodes the surrogate as U+FFFD, so two different scripts could share one hash; the card and the tool
 * refuse such a script (`script_not_well_formed`) instead of hashing it.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import type { RuntimeContext } from "@omega/core";
import { orchestrationScriptHash, type OrchestrationRosterBinding, type OrchestrationRunApprover } from "./orchestration-script-journal.js";
import { ownField, regExpTest } from "../own-fields.js";

/** A high surrogate not followed by a low one, or a low surrogate not preceded by a high one. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/** The display cap: a longer script is refused with `script_too_large` rather than shown cut. */
export const ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES = 32 * 1024;

/** The hashes a run checks before opening the journal or interpreter. */
export interface OrchestrationRunApproval {
  /** The hash of the exact UTF-8 script bytes. */
  readonly scriptSha256: string;
  /** The hash of the args text on the approval card, when the attempt had a card. */
  readonly argsSha256?: string;
  /** Dispatchable agent definitions bound by the card or by full-access execution. */
  readonly rosterBinding?: OrchestrationRosterBinding;
  /** The source of the binding, separate from the hashes checked by the run. */
  readonly approver?: OrchestrationRunApprover;
  /** The person's display when the approval was given on another surface (the Console), else absent. */
  readonly approvedBy?: string;
  /** The surface that approval came from; set with `approvedBy`. */
  readonly approvedSurface?: "console";
}

/** What the gate records for a tool call: the card's hashes and the workspace where it was approved. */
export interface OrchestrationScriptApprovalRecord extends OrchestrationRunApproval {
  readonly argsSha256: string;
  readonly optionsSha256: string;
  /** The exact resolved workspace root, used to locate in-memory runs. */
  readonly workspaceRoot?: string;
}

export interface OrchestrationScriptCardCaps {
  readonly maxAgents: number;
  readonly maxConcurrency: number;
  readonly maxItems: number;
  readonly laneToolCalls?: number;
  readonly carryHistory: boolean;
}

/** sha256 (hex) over the displayed run target and effective caps and lane options, in a fixed field order. */
export function orchestrationOptionsSha256(runId: string | undefined, caps: OrchestrationScriptCardCaps): string {
  const parts = [runId ?? null, caps.maxAgents, caps.maxConcurrency, caps.maxItems, caps.laneToolCalls ?? null, caps.carryHistory];
  return createHash("sha256").update(parts.map((part) => JSON.stringify(part)).join(","), "utf8").digest("hex");
}

/**
 * The args text the card shows and the approval binds: `JSON.stringify(args ?? null, null, 2)`, the way the tool reads
 * a missing `args` (as null). `"null"` stands for no args.
 */
export function orchestrationArgsCardText(args: unknown): string {
  return JSON.stringify(args ?? null, null, 2) ?? "null";
}

/** sha256 (hex) over the UTF-8 bytes of {@link orchestrationArgsCardText}. */
export function orchestrationArgsSha256(args: unknown): string {
  return createHash("sha256").update(orchestrationArgsCardText(args), "utf8").digest("hex");
}

export type OrchestrationScriptBytesProblem = "script_too_large" | "script_not_well_formed";

/** Why a script cannot be shown on the card (and so cannot be approved), or undefined when it can. */
export function orchestrationScriptBytesProblem(script: string): OrchestrationScriptBytesProblem | undefined {
  if (regExpTest(LONE_SURROGATE, script)) return "script_not_well_formed";
  if (Buffer.byteLength(script, "utf8") > ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES) return "script_too_large";
  return undefined;
}

/** sha256 (hex) over the script's UTF-8 bytes; the same function the run and the journal use. */
export function orchestrationScriptSha256(script: string): string {
  return orchestrationScriptHash(script);
}

export type OrchestrationApprovalContext = Pick<RuntimeContext, "sessionId" | "userId">;

export interface OrchestrationApprovalOwner {
  readonly sessionId: string;
  readonly principalId: string;
}

/** Reads the chat identity from the runtime context, with the local account as the principal for local chat. */
export function orchestrationApprovalOwner(context: OrchestrationApprovalContext | undefined): OrchestrationApprovalOwner | undefined {
  if (context === undefined) return undefined;
  const sessionId = ownField(context, "sessionId");
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  const userId = ownField(context, "userId");
  if (typeof userId === "string" && userId.length > 0) return { sessionId, principalId: `user:${userId}` };
  const uid = process.getuid?.();
  return uid === undefined ? undefined : { sessionId, principalId: `uid:${uid}` };
}

const MAX_PENDING = 256;
const pendingApprovals = new Map<string, OrchestrationScriptApprovalRecord>();
const approvalKey = (callId: string, owner: OrchestrationApprovalOwner): string =>
  [owner.sessionId, owner.principalId, callId].map((part) => JSON.stringify(String(part))).join(",");

/** Records the card's approval for this call and the workspace where it was approved. */
export function recordOrchestrationScriptApproval(
  callId: string, approval: OrchestrationScriptApprovalRecord, owner: OrchestrationApprovalOwner, workspaceRoot?: string
): void {
  const key = approvalKey(callId, owner);
  const record: OrchestrationScriptApprovalRecord = {
    scriptSha256: approval.scriptSha256, argsSha256: approval.argsSha256, optionsSha256: approval.optionsSha256,
    ...(approval.rosterBinding !== undefined ? { rosterBinding: approval.rosterBinding } : {}),
    ...(approval.approvedBy !== undefined ? { approvedBy: approval.approvedBy, approvedSurface: "console" as const } : {}),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {})
  };
  pendingApprovals.delete(key);
  pendingApprovals.set(key, record);
  while (pendingApprovals.size > MAX_PENDING) {
    const oldest = pendingApprovals.keys().next().value;
    if (oldest === undefined) break;
    pendingApprovals.delete(oldest);
  }
}

/** The resolved sandbox root (or explicit workspace fallback), with whitespace preserved. */
export function orchestrationWorkspaceRoot(sandbox: unknown, workspace?: string): string | undefined {
  const readField = (value: unknown, key: string): unknown => value === null || value === undefined ? undefined : ownField(value, key);
  const sandboxRoot = readField(sandbox, "primaryRoot") ?? readField(sandbox, "root") ?? readField(readField(sandbox, "policy"), "root");
  const root = typeof sandboxRoot === "string" && sandboxRoot.length > 0 ? sandboxRoot : workspace;
  return root !== undefined && root.length > 0 ? path.resolve(root) : undefined;
}

const MAX_STARTED_RUNS = 4_096;
const startedRuns = new Set<string>();
const startedRunKey = (runId: string, workspaceRoot: string, sessionId: string): string =>
  `${workspaceRoot.length}:${workspaceRoot}${sessionId.length}:${sessionId}${runId}`;

/**
 * Records an in-memory run so the approval gate can recognize a relaunch in the same workspace and chat session.
 * The most recent 4,096 scoped entries are kept.
 */
export function noteOrchestrationRunStarted(runId: string, workspaceRoot: string, sessionId: string): void {
  const key = startedRunKey(runId, workspaceRoot, sessionId);
  startedRuns.delete(key);
  startedRuns.add(key);
  while (startedRuns.size > MAX_STARTED_RUNS) {
    const oldest = startedRuns.values().next().value;
    if (oldest === undefined) break;
    startedRuns.delete(oldest);
  }
}

/** True when this process started the in-memory run in this workspace and chat session. */
export function orchestrationRunStartedInProcess(runId: string, workspaceRoot: string, sessionId: string): boolean {
  return startedRuns.has(startedRunKey(runId, workspaceRoot, sessionId));
}

/** Consumes only the pending approval for this call and chat identity. */
export function takeOrchestrationScriptApproval(
  callId: string | undefined, owner: OrchestrationApprovalOwner | undefined
): OrchestrationScriptApprovalRecord | undefined {
  if (callId === undefined || owner === undefined) return undefined;
  const key = approvalKey(callId, owner);
  const record = pendingApprovals.get(key);
  pendingApprovals.delete(key);
  return record;
}

/** The Console approver's display of the pending approval for this call, without taking it. */
export function pendingOrchestrationScriptApprovedBy(callId: string | undefined, owner: OrchestrationApprovalOwner | undefined): string | undefined {
  if (callId === undefined || owner === undefined) return undefined;
  return pendingApprovals.get(approvalKey(callId, owner))?.approvedBy;
}

/** Whether a card approval is pending for this call and chat identity, without taking it. */
export function hasPendingOrchestrationScriptApproval(callId: string | undefined, owner: OrchestrationApprovalOwner | undefined): boolean {
  return callId !== undefined && owner !== undefined && pendingApprovals.has(approvalKey(callId, owner));
}
