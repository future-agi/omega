/**
 * Continuing a durable workflow run in place.
 *
 * `AgentWorkflowRunner.resume` mints a fresh run id for the continuation. If
 * the store saves that result as-is, approving or resuming a waiting run
 * creates a SECOND record while the original stays `waiting` forever, and the
 * approval queue shows the wrong one (OMEGA-QA-028).
 *
 * A continuation is a new state of the SAME durable run, not a new run. This
 * module rewrites a resumed result back onto the original record's identity and
 * records the continuation ids as lineage, so `approve` resolves the run the
 * operator approved and `resume` continues it instead of spawning.
 */
import { nowIso } from "./id.js";
import { workflowRunMetadataWithoutClaim } from "./workflow-run-claim.js";
import type { WorkflowRunCreate, WorkflowRunRecord } from "./workflow-runs.js";
import type { AgentWorkflow, AgentWorkflowRunInput, AgentWorkflowRunOutput } from "./workflow.js";
import type { JsonObject } from "./types.js";

/** Metadata key under which a durable run carries its continuation lineage. */
export const WORKFLOW_RUN_LINEAGE_METADATA_KEY = "workflowRunLineage";

/** One continuation applied to a durable run. */
export interface WorkflowRunContinuation extends JsonObject {
  /** Run id the runner minted for this continuation; not the durable run id. */
  readonly runId: string;
  readonly traceId: string;
  readonly checkpointId: string;
  readonly status: string;
  /** Which command continued the run, e.g. "omega-cli-approval". */
  readonly source: string;
  readonly at: string;
}

/** Approval decision applied while continuing the run. */
export interface WorkflowRunApprovalDecision {
  readonly approvalId: string;
  readonly approved: boolean;
  /** Why the reviewer decided. A reject needs a non-blank reason unless it carries a non-blank `response`; an approve may omit it. */ readonly reason?: string;
  /** Who decided, as the caller reports it (the CLI's `--approver`). Recorded, not verified. */
  readonly approvedBy?: string;
  /** An approval with edited input (the approval step's `inputSchema` checks it). */
  readonly arguments?: JsonObject;
  /** Decline and send this instruction; the workflow reads it as the step output's `response`. */
  readonly response?: string;
}

/** Message for a reject that carries no reason. Shared by the CLI, the SDK and the served interrupts route. */
export const WORKFLOW_REJECT_REASON_REQUIRED = "Add a reason to reject: it is kept on the receipt and passed to the workflow";

/** Trims a workflow approval's reviewer reason and treats blank or non-string values as absent. */
export function normalizeWorkflowApprovalReason(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

/** A workflow decision that does not fit the rules, such as a reject without a reason. */
export class WorkflowDecisionError extends Error {
  readonly code = "invalid_decision";
  readonly field = "reason";
  readonly approvalId: string;

  /** Matches across duplicate copies of this package (a source and a built copy), by name and shape. */
  static [Symbol.hasInstance](value: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, value)) return true;
    return value instanceof Error && value.name === "WorkflowDecisionError"
      && (value as { code?: unknown }).code === "invalid_decision" && (value as { field?: unknown }).field === "reason";
  }

  constructor(message: string, approvalId: string) {
    super(message);
    this.name = "WorkflowDecisionError";
    this.approvalId = approvalId;
  }
}

/**
 * Throws `WorkflowDecisionError` when the decision rejects and its reason is missing or blank. An approve passes, and so
 * does a reject whose non-blank `response` stands in for the reason.
 */
export function assertWorkflowDecisionReason(decision: {
  readonly approvalId: string;
  readonly approved: boolean;
  readonly reason?: string | undefined;
  readonly response?: string | undefined;
}): void {
  const response = ownValue(decision as unknown as JsonObject, "response");
  if (decision.approved === false && typeof response === "string" && response.trim() !== "") return;
  if (decision.approved === false && normalizeWorkflowApprovalReason(decision.reason) === undefined) {
    throw new WorkflowDecisionError(WORKFLOW_REJECT_REASON_REQUIRED, decision.approvalId);
  }
}

/** Input to `continueWorkflowRunRecord`: a resumed result to write back onto its durable run. */
export interface WorkflowRunContinuationInput {
  /** The stored workflow run being continued. Its id and createdAt are preserved. */
  readonly record: WorkflowRunRecord;
  /** The workflow that was resumed, stored on the updated record. */
  readonly workflow: AgentWorkflow;
  /** The run input, stored on the updated record. */
  readonly input: AgentWorkflowRunInput;
  /** Result of `AgentWorkflowRunner.resume`, carrying a freshly minted run id. */
  readonly run: AgentWorkflowRunOutput;
  /** Events the continuation streamed, appended after the record's own `streamEvents`. */
  readonly streamEvents?: readonly JsonObject[];
  /** The checkpoint the run resumed from. Recorded as `resumedFromCheckpointId` and on the continuation entry. */
  readonly checkpointId: string;
  /** Which command continued the run, such as `"omega-cli-approval"`. Recorded in the metadata and on the continuation entry. */
  readonly source: string;
  /**
   * The approval decision that let the run continue. Its id, verdict and reason (when set) are copied into the metadata.
   * A reject with neither a reason nor a non-blank `response` throws `WorkflowDecisionError`, and so does one stored in
   * `input.metadata.workflowApprovals` when this is set.
   */
  readonly approval?: WorkflowRunApprovalDecision;
  /** Extra metadata, merged over the record's own. The lineage keys this function writes win over both. */
  readonly metadata?: JsonObject;
  /** When the continuation happened, as an ISO timestamp. Default: now. */
  readonly continuedAt?: string;
}

/**
 * Rewrites a resumed result onto the original durable run so a store `save`
 * updates that run instead of inserting a second one.
 *
 * The returned create carries:
 * - the original run id, workflow id and createdAt (identity is preserved);
 * - the continuation's status, output, steps and checkpoints (state advances);
 * - `workflowRunLineage` metadata listing every continuation run id and trace id.
 */
export function continueWorkflowRunRecord(input: WorkflowRunContinuationInput): WorkflowRunCreate {
  if (input.approval !== undefined) {
    assertWorkflowDecisionReason(input.approval);
    // The resumed input's stored decisions reach the run too: a reasonless reject there is refused the same way.
    assertStoredWorkflowDecisionReasons(input.input);
  }
  const continuedAt = input.continuedAt ?? nowIso();
  const continuation: WorkflowRunContinuation = {
    runId: input.run.id,
    traceId: input.run.traceId,
    checkpointId: input.checkpointId,
    status: input.run.status,
    source: input.source,
    at: continuedAt
  };
  return {
    workflow: input.workflow,
    input: input.input,
    run: {
      ...input.run,
      id: input.record.id,
      workflowId: input.record.workflowId,
      startedAt: input.record.startedAt || input.run.startedAt
    },
    streamEvents: [...input.record.streamEvents, ...(input.streamEvents ?? [])],
    createdAt: input.record.createdAt,
    metadata: {
      ...(workflowRunMetadataWithoutClaim(input.record.metadata) ?? {}),
      ...(input.metadata ?? {}),
      source: input.source,
      resumedFromRunId: input.record.id,
      resumedFromCheckpointId: input.checkpointId,
      ...(input.approval !== undefined
        ? {
          approvalId: input.approval.approvalId,
          approved: input.approval.approved,
          ...(input.approval.reason !== undefined ? { reason: input.approval.reason } : {}),
          ...(input.approval.approvedBy !== undefined ? { approvedBy: input.approval.approvedBy } : {})
        }
        : {}),
      [WORKFLOW_RUN_LINEAGE_METADATA_KEY]: {
        originalRunId: input.record.id,
        originalTraceId: input.record.traceId,
        continuations: [...workflowRunContinuations(input.record), continuation]
      }
    }
  };
}

/** Continuations already recorded on a durable run, oldest first. */
export function workflowRunContinuations(record: WorkflowRunRecord): readonly WorkflowRunContinuation[] {
  const lineage = record.metadata?.[WORKFLOW_RUN_LINEAGE_METADATA_KEY];
  if (!isJsonObject(lineage) || !Array.isArray(lineage.continuations)) {
    return [];
  }
  return lineage.continuations.filter(isWorkflowRunContinuation);
}

/** Every run id this durable run has ever been executed under, oldest first. */
export function workflowRunLineageRunIds(record: WorkflowRunRecord): readonly string[] {
  return [record.id, ...workflowRunContinuations(record).map((item) => item.runId)];
}

/** Summary of the lineage for CLI and API receipts. */
export function summarizeWorkflowRunLineage(record: WorkflowRunRecord): JsonObject {
  const continuations = workflowRunContinuations(record);
  return {
    runId: record.id,
    status: record.status,
    continuationCount: continuations.length,
    continuationRunIds: continuations.map((item) => item.runId),
    ...(continuations.at(-1) !== undefined ? { latestContinuation: continuations.at(-1)! } : {})
  };
}

function isWorkflowRunContinuation(value: unknown): value is WorkflowRunContinuation {
  return isJsonObject(value)
    && typeof value.runId === "string"
    && typeof value.traceId === "string"
    && typeof value.checkpointId === "string"
    && typeof value.source === "string";
}

/**
 * Throws `WorkflowDecisionError` for the first entry of `input.metadata.workflowApprovals` that rejects with a missing
 * or blank reason. An entry is read as the runner reads a decision: a boolean is the decision; a string approves only
 * as "approved" or "true" and is its own reason; an object approves by `approved`, else by `status` or `decision`;
 * null approves an approval step and rejects a handoff route (`handoff:<edge id>`).
 */
function assertStoredWorkflowDecisionReasons(input: AgentWorkflowRunInput): void {
  const approvals = isJsonObject(input.metadata) ? input.metadata.workflowApprovals : undefined;
  if (!isJsonObject(approvals)) return;
  for (const [approvalId, value] of Object.entries(approvals)) {
    if (value === undefined) continue;
    // An approval step approves a null decision (`rawDecision ?? true`); a handoff route reads null as a reject.
    if (value === null && !approvalId.startsWith("handoff:")) continue;
    assertWorkflowDecisionReason({ approvalId, ...storedDecision(value) });
  }
}

function storedDecision(value: unknown): { readonly approved: boolean; readonly reason?: string; readonly response?: string } {
  if (typeof value === "boolean") return { approved: value };
  if (typeof value === "string") return { approved: value === "approved" || value === "true", reason: value };
  if (isJsonObject(value)) {
    const approvedField = ownValue(value, "approved");
    const decision = ownValue(value, "decision");
    const approved = typeof approvedField === "boolean"
      ? approvedField
      : ownValue(value, "status") === "approved" || decision === "approved" || decision === true;
    const reason = ownValue(value, "reason");
    const response = ownValue(value, "response");
    return { approved, ...(typeof reason === "string" ? { reason } : {}), ...(typeof response === "string" ? { response } : {}) };
  }
  return { approved: Boolean(value) };
}

/** An own field of a stored decision; one Object.prototype holds is not read. */
function ownValue(value: JsonObject, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
