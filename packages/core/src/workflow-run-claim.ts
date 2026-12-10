// Exactly-once resume for a waiting workflow run: one concern. Two replies (or two approvals) that
// reach the same waiting run must not both resume it. A caller CLAIMS the run before it runs any
// step; the claim is an atomic conditional save on the store, so the second caller is refused before
// it has any side effect. The claim is a metadata marker, so the run's status stays `waiting` and
// list filters are unchanged.

import { createId } from "./id.js";
import type { JsonObject } from "./types.js";
import type { WorkflowRunCreate, WorkflowRunRecord, WorkflowRunStore } from "./workflow-runs.js";

/** Metadata key of the claim marker on a stored run. `continueWorkflowRunRecord` drops it. */
export const WORKFLOW_RUN_CLAIM_METADATA_KEY = "workflowRunClaim";

/** Why a claim, or a save under a claim, was refused. */
export type WorkflowRunClaimRefusal = "not_found" | "not_waiting" | "already_claimed" | "checkpoint_changed" | "claim_lost";

/** Thrown when a run cannot be claimed, or a claimed save finds the claim gone. */
export class WorkflowRunClaimError extends Error {
  readonly code = "workflow_run_claim_refused";

  constructor(readonly runId: string, readonly refusal: WorkflowRunClaimRefusal, message: string) {
    super(message);
    this.name = "WorkflowRunClaimError";
  }
}

/** Options for {@link claimWaitingWorkflowRun}. */
export interface WorkflowRunClaimOptions {
  /** The claim id. Default: a new id. */
  readonly claimId?: string;
  /** Who claims, such as `"customer-email"` or `"omega-cli-approval"`. Recorded on the marker. */
  readonly source?: string;
  /**
   * The latest checkpoint id of the copy of the run the caller read. When set, the claim is refused
   * (`checkpoint_changed`) if the stored run's latest checkpoint is another one: some other caller
   * resumed it in between and it is waiting again further on. Resume from the claimed record, not
   * from the earlier copy.
   */
  readonly expectedCheckpointId?: string;
}

/** A claimed waiting run: the stored record (with the marker) and the claim id to save under. */
export interface WorkflowRunClaim {
  readonly claimId: string;
  readonly record: WorkflowRunRecord;
}

/** The claim marker on a stored run, if any. */
export function workflowRunClaimId(record: WorkflowRunRecord | undefined): string | undefined {
  const marker = record?.metadata?.[WORKFLOW_RUN_CLAIM_METADATA_KEY];
  return isJsonObject(marker) && typeof marker.claimId === "string" ? marker.claimId : undefined;
}

/** A record's create input with metadata replaced (identity and times preserved). */
function withMetadata(record: WorkflowRunRecord, metadata: JsonObject | undefined): WorkflowRunCreate {
  return {
    workflow: record.workflow,
    input: record.input,
    run: record.run,
    streamEvents: record.streamEvents,
    createdAt: record.createdAt,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function withoutClaim(metadata: JsonObject | undefined): JsonObject | undefined {
  if (metadata === undefined || !(WORKFLOW_RUN_CLAIM_METADATA_KEY in metadata)) return metadata;
  const { [WORKFLOW_RUN_CLAIM_METADATA_KEY]: _claim, ...rest } = metadata;
  return rest;
}

/** Strips a claim marker from metadata; used when a continuation is written. */
export function workflowRunMetadataWithoutClaim(metadata: JsonObject | undefined): JsonObject | undefined {
  return withoutClaim(metadata);
}

/**
 * Saves `input` only when `precondition` holds for the stored record, atomically when the store
 * has `saveIf` (all built-in stores do). A store without it gets a read-check-save, which is not
 * atomic across processes.
 */
async function conditionalSave(
  store: WorkflowRunStore,
  id: string,
  input: (current: WorkflowRunRecord) => WorkflowRunCreate,
  precondition: (current: WorkflowRunRecord | undefined) => WorkflowRunClaimRefusal | undefined
): Promise<{ record: WorkflowRunRecord } | { refusal: WorkflowRunClaimRefusal }> {
  let refusal: WorkflowRunClaimRefusal | undefined;
  if (store.saveIf !== undefined) {
    const saved = await store.saveIf(id, (current) => {
      refusal = precondition(current);
      return refusal === undefined && current !== undefined ? input(current) : undefined;
    });
    return saved !== undefined ? { record: saved } : { refusal: refusal ?? "not_found" };
  }
  const current = await store.get(id);
  refusal = precondition(current);
  if (refusal !== undefined || current === undefined) return { refusal: refusal ?? "not_found" };
  return { record: await store.save(input(current)) };
}

/**
 * Claims a waiting run so exactly one caller resumes it. Throws {@link WorkflowRunClaimError} when
 * the run is missing, not waiting, already claimed, or (with `expectedCheckpointId`) past the
 * checkpoint the caller read. Resume from the returned record, then write the result with
 * {@link saveClaimedWorkflowRun}; on failure, call {@link releaseWorkflowRunClaim}.
 */
export async function claimWaitingWorkflowRun(
  store: WorkflowRunStore,
  id: string,
  options: WorkflowRunClaimOptions = {}
): Promise<WorkflowRunClaim> {
  const claimId = options.claimId ?? createId("workflow_claim");
  const marker: JsonObject = {
    claimId,
    claimedAt: new Date().toISOString(),
    ...(options.source !== undefined ? { source: options.source } : {})
  };
  const result = await conditionalSave(
    store,
    id,
    (current) => withMetadata(current, { ...(current.metadata ?? {}), [WORKFLOW_RUN_CLAIM_METADATA_KEY]: marker }),
    (current) => current === undefined
      ? "not_found"
      : current.status !== "waiting"
        ? "not_waiting"
        : workflowRunClaimId(current) !== undefined
          ? "already_claimed"
          : options.expectedCheckpointId !== undefined && current.run.checkpoints.at(-1)?.id !== options.expectedCheckpointId
            ? "checkpoint_changed"
            : undefined
  );
  if ("refusal" in result) {
    const reason = result.refusal === "not_found"
      ? "was not found"
      : result.refusal === "not_waiting"
        ? "is not waiting"
        : result.refusal === "checkpoint_changed"
          ? "has advanced to another checkpoint; reload it before resuming"
          : "is already being resumed by another caller";
    throw new WorkflowRunClaimError(id, result.refusal, `Workflow run ${id} ${reason}.`);
  }
  return { claimId, record: result.record };
}

/**
 * Saves a continuation (from `continueWorkflowRunRecord`) of a claimed run, only while the claim is
 * still held; the saved record carries no claim. Throws {@link WorkflowRunClaimError} otherwise.
 */
export async function saveClaimedWorkflowRun(
  store: WorkflowRunStore,
  continuation: WorkflowRunCreate,
  claimId: string
): Promise<WorkflowRunRecord> {
  const id = continuation.run.id;
  const result = await conditionalSave(
    store,
    id,
    () => ({ ...continuation, ...(continuation.metadata !== undefined ? { metadata: withoutClaim(continuation.metadata)! } : {}) }),
    (current) => current === undefined ? "not_found" : workflowRunClaimId(current) === claimId ? undefined : "claim_lost"
  );
  if ("refusal" in result) {
    throw new WorkflowRunClaimError(id, result.refusal, `Workflow run ${id} is no longer claimed by ${claimId}; the continuation was not saved.`);
  }
  return result.record;
}

/** Drops a claim this caller holds, so the run can be resumed again. Returns false when it was not held. */
export async function releaseWorkflowRunClaim(store: WorkflowRunStore, id: string, claimId: string): Promise<boolean> {
  const result = await conditionalSave(
    store,
    id,
    (current) => withMetadata(current, withoutClaim(current.metadata)),
    (current) => current === undefined ? "not_found" : workflowRunClaimId(current) === claimId ? undefined : "claim_lost"
  );
  return "record" in result;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
