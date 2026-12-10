/**
 * Marks waiting runs whose wait or approval deadline (`expiresAt`) has passed as expired, without
 * resuming them. Nothing fires at a deadline by itself: a sweep (`omega workflow` runs one each time it
 * opens a run store) writes an `expiry` mark into the run's metadata. The run stays `waiting`, no tool
 * or model step runs, and the step takes its `onExpire` answer only when something resumes the run.
 */
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { AgentWorkflowRunStatus } from "./workflow.js";
import type { AgentWorkflowCheckpoint, AgentWorkflowRunOutput } from "./workflow.js";
import { claimWaitingWorkflowRun, releaseWorkflowRunClaim, saveClaimedWorkflowRun, workflowRunClaimId, WorkflowRunClaimError } from "./workflow-run-claim.js";
import { continueWorkflowRunRecord } from "./workflow-run-lineage.js";
import {
  workflowRunCheckpoint,
  workflowRunExpiresAt,
  workflowRunsPastExpiry,
  type WorkflowRunCreate,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "./workflow-runs.js";

/** Metadata key of the expiry mark on a stored run. */
const EXPIRY_METADATA_KEY = "expiry";

/** The expiry mark a sweep writes into a waiting run's metadata (under `expiry`). */
export interface WorkflowRunExpiryMark extends JsonObject {
  /** Always `"expired"`. */
  readonly status: "expired";
  /** Why the run is marked, in words. */
  readonly reason: string;
  /** When the sweep wrote the mark (ISO-8601). */
  readonly expiredAt: string;
  /** The deadline that passed: the run's earliest wait or approval `expiresAt` (ISO-8601). */
  readonly expiresAt: string;
}

/**
 * Marks every waiting run whose earliest wait or approval `expiresAt` is at or before `now` as expired,
 * and resolves with the ids it marked. A run is not resumed and no step runs: the mark only records the
 * deadline and the reason in the run's metadata, and the step's `onExpire` applies when the run is
 * resumed. A claimed run (one being resumed) and a run already marked for the same deadline are left
 * alone. Each mark is written with the store's atomic `saveIf`, which re-checks the run in the same
 * critical section; a store without `saveIf` gets no mark, since a read-then-save could overwrite a
 * resume that lands in between.
 */
export async function expireWorkflowRunWaits(store: WorkflowRunStore, now: Date = new Date()): Promise<readonly string[]> {
  const saveIf = store.saveIf;
  if (saveIf === undefined) {
    return [];
  }
  const marked: string[] = [];
  for (const candidate of await store.list("waiting")) {
    const expiresAt = dueExpiresAt(candidate, now);
    if (expiresAt === undefined) {
      continue;
    }
    const saved = await saveIf.call(store, candidate.id, (current) =>
      current !== undefined && dueExpiresAt(current, now) === expiresAt ? withExpiryMark(current, expiryMark(expiresAt, now)) : undefined
    );
    if (saved !== undefined) {
      marked.push(saved.id);
    }
  }
  return marked;
}

/**
 * The expiry mark of a waiting run, or undefined when it has none. A mark counts only while it names the
 * run's current earliest deadline: once the run is resumed (it is no longer waiting, or it waits again
 * on a later deadline) an older mark is ignored.
 */
export function workflowRunExpiryMark(record: WorkflowRunRecord): WorkflowRunExpiryMark | undefined {
  if (record.status !== "waiting") {
    return undefined;
  }
  const metadata = record.metadata;
  const raw = metadata === undefined ? undefined : ownField(metadata, EXPIRY_METADATA_KEY);
  if (!isJsonObject(raw)) {
    return undefined;
  }
  const status = ownField(raw, "status");
  const reason = ownField(raw, "reason");
  const expiredAt = ownField(raw, "expiredAt");
  const expiresAt = ownField(raw, "expiresAt");
  if (status !== "expired" || typeof reason !== "string" || typeof expiredAt !== "string" || typeof expiresAt !== "string") {
    return undefined;
  }
  if (expiresAt !== workflowRunExpiresAt(record)) {
    return undefined;
  }
  return { status: "expired", reason, expiredAt, expiresAt };
}

/**
 * The status to show for a run: `"expired"` for a waiting, unclaimed run whose deadline is at or before
 * `at` (marked or not) or that has a current expiry mark, else its status. A claimed run stays `waiting`,
 * since a resume holds it. Pure: nothing is written.
 */
export function workflowRunDisplayStatus(record: WorkflowRunRecord, at: Date = new Date()): AgentWorkflowRunStatus | "expired" {
  if (record.status !== "waiting") {
    return record.status;
  }
  if (workflowRunClaimId(record) === undefined && workflowRunsPastExpiry([record], at).length > 0) {
    return "expired";
  }
  return workflowRunExpiryMark(record) !== undefined ? "expired" : record.status;
}

/** Options of {@link expireDueWorkflowRuns}. */
export interface ExpireDueWorkflowRunsOptions {
  /** The time deadlines are compared with; `app.expireDueWorkflowRuns` also resumes the steps on it. Default: the current time. */
  readonly at?: Date;
  /** The claim and lineage source. Default: `"omega-expiry-sweep"`. */
  readonly source?: string;
}

/** What {@link expireDueWorkflowRuns} did: the runs it resumed and the due runs it skipped, with why. */
export interface ExpireDueWorkflowRunsResult {
  readonly resumed: readonly { readonly id: string; readonly status: AgentWorkflowRunStatus }[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
}

/**
 * Resumes every waiting run whose wait or approval deadline is at or before `at`, so each step takes its
 * `onExpire` answer. This is the only function here that runs steps, and only when you call it. Each run
 * is claimed with `claimWaitingWorkflowRun` (bound to the checkpoint read) and the deadline is checked
 * again on the claimed record; `resume` runs from the latest checkpoint and the result is saved under the
 * claim. A claim is released when `resume` throws or the run is not due. A store without `saveIf` throws,
 * because it cannot claim a run atomically.
 */
export async function expireDueWorkflowRuns(
  store: WorkflowRunStore,
  resume: (record: WorkflowRunRecord, checkpoint: AgentWorkflowCheckpoint) => Promise<AgentWorkflowRunOutput>,
  options: ExpireDueWorkflowRunsOptions = {}
): Promise<ExpireDueWorkflowRunsResult> {
  if (store.saveIf === undefined) {
    throw new Error("This workflow run store cannot claim runs atomically (it has no saveIf), so expired runs are not resumed.");
  }
  const at = options.at ?? new Date();
  const source = options.source ?? "omega-expiry-sweep";
  const resumed: { id: string; status: AgentWorkflowRunStatus }[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const candidate of workflowRunsPastExpiry(await store.list("waiting"), at)) {
    if (workflowRunClaimId(candidate) !== undefined) {
      skipped.push({ id: candidate.id, reason: "claimed" });
      continue;
    }
    let claim;
    try {
      claim = await claimWaitingWorkflowRun(store, candidate.id, { source, ...optionalCheckpointId(candidate) });
    } catch (error) {
      if (!(error instanceof WorkflowRunClaimError)) {
        throw error;
      }
      skipped.push({ id: candidate.id, reason: error.refusal });
      continue;
    }
    const current = claim.record;
    try {
      if (workflowRunsPastExpiry([current], at).length === 0) {
        await releaseWorkflowRunClaim(store, current.id, claim.claimId);
        skipped.push({ id: current.id, reason: "not_due" });
        continue;
      }
      const checkpoint = workflowRunCheckpoint(current, "latest");
      const run = await resume(current, checkpoint);
      const saved = await saveClaimedWorkflowRun(
        store,
        continueWorkflowRunRecord({ record: current, workflow: current.workflow, input: current.input, run, checkpointId: checkpoint.id, source }),
        claim.claimId
      );
      resumed.push({ id: saved.id, status: saved.status });
    } catch (error) {
      await releaseWorkflowRunClaim(store, current.id, claim.claimId).catch(() => false);
      skipped.push({ id: current.id, reason: skipReasonText(error) });
    }
  }
  return { resumed, skipped };
}

function optionalCheckpointId(record: WorkflowRunRecord): { expectedCheckpointId?: string } {
  const id = record.run.checkpoints.at(-1)?.id;
  return id !== undefined ? { expectedCheckpointId: id } : {};
}

/** The deadline a sweep at `now` marks this run for, or undefined when it marks nothing. */
function dueExpiresAt(record: WorkflowRunRecord, now: Date): string | undefined {
  if (record.status !== "waiting" || workflowRunClaimId(record) !== undefined || workflowRunExpiryMark(record) !== undefined) {
    return undefined;
  }
  const expiresAt = workflowRunExpiresAt(record);
  if (expiresAt === undefined) {
    return undefined;
  }
  const due = Date.parse(expiresAt);
  return Number.isFinite(due) && due <= now.getTime() ? expiresAt : undefined;
}

function expiryMark(expiresAt: string, now: Date): WorkflowRunExpiryMark {
  return {
    status: "expired",
    reason: `The wait or approval deadline ${expiresAt} passed with no answer, so the run is marked expired. It was not resumed and no step ran; resume it to take the step's onExpire answer.`,
    expiredAt: now.toISOString(),
    expiresAt
  };
}

/** The record's create input with the expiry mark added to its metadata (identity and creation time kept). */
function withExpiryMark(record: WorkflowRunRecord, mark: WorkflowRunExpiryMark): WorkflowRunCreate {
  return {
    workflow: record.workflow,
    input: record.input,
    run: record.run,
    streamEvents: record.streamEvents,
    createdAt: record.createdAt,
    metadata: { ...(record.metadata ?? {}), [EXPIRY_METADATA_KEY]: mark }
  };
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Declared last so the line numbers above are unchanged (the docs cite this file by line number).
import { maskedErrorText } from "./known-value-error-text.js";
import { redactSecretValuesInText } from "./secret-redaction.js";

/**
 * A failed resume's error text, as a skip reason: masked against the known credential values as a workflow tool step's
 * error is (`maskedErrorText`, workflow.ts:3317), then every key shape (`redactSecretValuesInText`), so a key in a
 * vendor's error reaches no caller raw.
 */
function skipReasonText(error: unknown): string {
  return redactSecretValuesInText(maskedErrorText(error));
}
