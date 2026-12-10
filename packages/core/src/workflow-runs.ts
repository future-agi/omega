import { checkpointApprovalBindings, workflowApprovalAliasReused } from "./workflow-approval-bindings.js";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import { encodeStoreText, readStoreText, recordStoreWrite } from "./store-encryption.js";
import { nowIso } from "./id.js";
import { workflowRunBreakpointPause } from "./workflow-breakpoints.js";
import { checkedWorkflowThreadId, newestWorkflowThreadRuns, workflowRunThreadId } from "./workflow-thread-index.js"; import { ownField } from "./own-fields.js";
import { workflowRunAgentRuns } from "./workflow-nested.js";
import { assertSerializableWorkflowReducers } from "./workflow-validation.js";

export { checkpointApprovalBindings, workflowRunAgentRuns };
import type {
  AgentWorkflow,
  AgentWorkflowCheckpoint,
  AgentWorkflowChildRun,
  AgentWorkflowRunInput,
  AgentWorkflowRunOutput,
  AgentWorkflowRunStatus
} from "./workflow.js";
import type { JsonObject, JsonValue, RuntimeJournalOptions } from "./types.js";
import { SQLITE_WORKFLOW_RUN_STORE_PATH, fileWorkflowToolJournal, sqliteWorkflowToolJournal } from "./workflow-tool-node-journal.js";

/**
 * One stored workflow run: the workflow definition, its input and its full output, so the run can
 * be inspected, resumed from a checkpoint, or approved later.
 */
export interface WorkflowRunRecord {
  /** The run id (the workflow run's own id). Saving a run with the same id replaces the record. */
  readonly id: string;
  /** The workflow's id. */
  readonly workflowId: string;
  /** The run's trace id. */
  readonly traceId: string;
  /** The run's status: `succeeded`, `failed` or `waiting`. */
  readonly status: AgentWorkflowRunStatus;
  /** When the record was first saved (ISO-8601). */
  readonly createdAt: string;
  /** When the record was last saved (ISO-8601). */
  readonly updatedAt: string;
  /** When the run started (ISO-8601). */
  readonly startedAt: string;
  /** When the run ended or paused (ISO-8601). */
  readonly endedAt: string;
  /** The workflow definition the run executed. */
  readonly workflow: AgentWorkflow;
  /** The run's input and identity. */
  readonly input: AgentWorkflowRunInput;
  /** The run's output: steps, checkpoints and final output. */
  readonly run: AgentWorkflowRunOutput;
  /** The run's stream events, as JSON. */
  readonly streamEvents: readonly JsonObject[];
  /** Free-form JSON stored with the run (for example `resumedFromRunId`). */
  readonly metadata?: JsonObject;
}

/** What `WorkflowRunStore.save` takes: a finished or paused run to store. */
export interface WorkflowRunCreate {
  /** The workflow definition the run executed. */
  readonly workflow: AgentWorkflow;
  /** The run's input and identity. */
  readonly input: AgentWorkflowRunInput;
  /** The run's output; its id, status and times become the record's. */
  readonly run: AgentWorkflowRunOutput;
  /** The run's stream events. Non-object entries are dropped. */
  readonly streamEvents?: readonly JsonObject[];
  /** Free-form JSON stored with the run. */
  readonly metadata?: JsonObject;
  /**
   * Preserves the durable run's original creation time when a continuation
   * (approval or resume) updates an existing record in place. Omit for a new run.
   */
  readonly createdAt?: string;
}

export interface WorkflowApprovalRequest {
  /** Opaque decision key for this run, checkpoint, gate and reviewed input. */
  readonly id: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly traceId: string;
  readonly checkpointId: string;
  readonly checkpointCreatedAt: string;
  readonly nodeId: string;
  /** The workflow declaration's gate alias, including any child, item or loop scope. */
  readonly approvalId: string;
  readonly reason: string;
  readonly input: JsonValue;
  readonly runCreatedAt: string;
  readonly runUpdatedAt: string;
  readonly label?: string;
  readonly metadata?: JsonObject;
  /** When the approval expires (ISO-8601), for an approval step with `expiresAfterMs`. */
  readonly expiresAt?: string;
}

export interface WorkflowRunStepEvidence {
  readonly id: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly traceId: string;
  readonly nodeId: string;
  readonly kind: string;
  readonly status: string;
  readonly superstep: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly input: JsonValue;
  readonly output?: JsonValue;
  readonly runtimeRunId?: string;
  readonly runtimeTraceId?: string;
  readonly toolResult?: JsonValue;
  readonly attempts?: number;
  readonly waiting?: JsonObject;
  readonly error?: string;
  /** For a `workflow` or `map` step, the child runs it started (see `AgentWorkflowChildRun`). */
  readonly childRuns?: readonly WorkflowRunChildRunEvidence[];
  readonly checkpointIds: readonly string[];
}

/** A child run a `workflow` or `map` step started, in a step's evidence. */
export interface WorkflowRunChildRunEvidence {
  /** The item's position in the list, for a `map` step. */
  readonly index?: number;
  readonly workflowId: string;
  readonly runId: string;
  readonly traceId: string;
  readonly status: string;
  /** The item's output once it succeeded, for a `map` step. */
  readonly output?: JsonValue;
  /** How many agent runs the child made, its own children's included. */
  readonly agentRuns?: number;
  /** The child's last checkpoint while it is waiting or failed: a resume continues the child from it. */
  readonly checkpointId?: string;
}

export interface WorkflowRunCheckpointEvidence {
  readonly id: string;
  readonly phase: AgentWorkflowCheckpoint["phase"];
  readonly superstep: number;
  readonly createdAt: string;
  readonly completedNodeIds: readonly string[];
  readonly scheduledNodeIds: readonly string[];
  readonly matchedEdgeIds: readonly string[];
  readonly nextNodeIds: readonly string[];
  readonly waiting?: JsonObject;
}

export interface WorkflowRunEvidence {
  readonly id: string;
  readonly workflowId: string;
  readonly traceId: string;
  readonly status: AgentWorkflowRunStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly input: JsonValue;
  readonly output: JsonValue;
  readonly supersteps: number;
  /** Agent runs the run made, those of its child workflow runs included (see `workflowRunAgentRuns`). */
  readonly agentRuns: number;
  readonly steps: readonly WorkflowRunStepEvidence[];
  readonly checkpoints: readonly WorkflowRunCheckpointEvidence[];
  readonly streamEvents: readonly JsonObject[];
  readonly metadata?: JsonObject;
}

/** Stable internal candidate key: snapshot time descending, then id in code-unit order. */
export interface WorkflowRunKey {
  readonly id: string;
  readonly updatedAt: string;
}
export interface WorkflowRunCandidate extends WorkflowRunKey {
  readonly status: AgentWorkflowRunStatus;
}
export interface WorkflowRunListQuery {
  /** Required entry-link batch, at most 100 supplied ids; duplicates are read once. */
  readonly runIds: readonly string[];
  readonly statuses?: readonly AgentWorkflowRunStatus[];
  /** Inclusive RFC3339 instant; arbitrary fractional precision is retained. */
  readonly updatedAtGte?: string;
  readonly after?: WorkflowRunKey;
  /** Integer 1..100, default 50. Ordering/exhaustion apply only to this runIds batch. */
  readonly limit?: number;
}

function workflowRunInstant(value: string): readonly [number, string] {
  const match = typeof value === "string" && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(value);
  if (!match) throw new RangeError("Invalid workflow run timestamp");
  const whole = match[1]!.toUpperCase(), local = Date.parse(`${whole}Z`);
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== whole) throw new RangeError("Invalid workflow run timestamp");
  return [Date.parse(whole + match[3]!.toUpperCase()), (match[2] ?? "").replace(/0+$/, "")];
}
function compareRunInstants(a: readonly [number, string], b: readonly [number, string]): number {
  return a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
}
/** Shared with internal callers merging candidate batches; never locale-dependent. */
export function compareWorkflowRunKeys(a: WorkflowRunKey, b: WorkflowRunKey): number {
  return compareRunInstants(workflowRunInstant(b.updatedAt), workflowRunInstant(a.updatedAt)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Bounded fallback for configured stores without listOrdered: <=100 sequential get calls, never list(). */
export async function listWorkflowRunsOrdered(
  store: { get(id: string): Promise<WorkflowRunCandidate | undefined> }, query: WorkflowRunListQuery
): Promise<WorkflowRunCandidate[]> {
  const limit = query.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("Invalid workflow run limit");
  if (!Array.isArray(query.runIds) || query.runIds.length > 100 || query.runIds.some((id) => typeof id !== "string" || !id)) {
    throw new RangeError("Invalid workflow run id batch");
  }
  const ids = [...new Set(query.runIds)], statuses = query.statuses === undefined ? undefined : new Set(query.statuses);
  if (statuses !== undefined && [...statuses].some((status) => !["succeeded", "failed", "refused", "waiting"].includes(status))) {
    throw new RangeError("Invalid workflow run statuses");
  }
  const lower = query.updatedAtGte === undefined ? undefined : workflowRunInstant(query.updatedAtGte);
  const after = query.after === undefined ? undefined : { ...query.after };
  if (after !== undefined) {
    if (typeof after.id !== "string" || !after.id) throw new RangeError("Invalid workflow run key");
    workflowRunInstant(after.updatedAt);
  }
  const rows: WorkflowRunCandidate[] = [];
  for (const id of ids) {
    const record = await store.get(id);
    if (record === undefined) continue;
    const row = { id: record.id, status: record.status, updatedAt: record.updatedAt };
    const instant = workflowRunInstant(row.updatedAt);
    if (statuses !== undefined && !statuses.has(row.status)) continue;
    if (lower !== undefined && compareRunInstants(instant, lower) < 0) continue;
    if (after !== undefined && compareWorkflowRunKeys(row, after) <= 0) continue;
    rows.push(row);
  }
  return rows.sort(compareWorkflowRunKeys).slice(0, limit);
}

/**
 * Where workflow runs are stored. Built-in stores: `InMemoryWorkflowRunStore`, `FileWorkflowRunStore`
 * (one JSON file, locked) and `SqliteWorkflowRunStore`.
 */
export interface WorkflowRunStore {
  /** Store a run, replacing any record with the same run id. Returns the stored record. */
  save(record: WorkflowRunCreate): Promise<WorkflowRunRecord>;
  /** The run with this id, if stored. */
  get(id: string): Promise<WorkflowRunRecord | undefined>;
  /** Stored runs, oldest first, optionally only those in `status`. */
  list(status?: AgentWorkflowRunStatus): Promise<WorkflowRunRecord[]>;
  /** Internal bounded candidate batch; use listWorkflowRunsOrdered(this, query) when absent. */
  listOrdered?(query: WorkflowRunListQuery): Promise<WorkflowRunCandidate[]>;
  /**
   * Atomic conditional save: reads the run with this id and, in the same critical section, saves
   * what `build` returns for it; `build` returning `undefined` saves nothing. Resolves with the
   * stored record, or `undefined` when nothing was saved. `claimWaitingWorkflowRun` uses it so two
   * resumes of one waiting run cannot both proceed; a store without it gets a non-atomic fallback.
   */
  saveIf?(id: string, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined): Promise<WorkflowRunRecord | undefined>;
  /** Like saveIf, but first checks ownership inside the same transaction; refusal never calls build. */
  saveIfOwned?(id: string, expectedOwner: unknown, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined): Promise<WorkflowRunRecord | undefined>;
  /**
   * The runs whose `metadata.threadId` is `threadId`, newest first, at most `limit` (1 to 100, default 100). The
   * workflow checkpointer reads a thread through it; a store without it is read through the run ids the
   * checkpointer saved in this process.
   */
  listByThread?(threadId: string, options?: { readonly limit?: number }): Promise<WorkflowRunRecord[]>;
  /**
   * Removes every run whose `metadata.threadId` is `threadId` (no 100-run cap) and returns how many runs and checkpoints
   * went. `deleteWorkflowThread` reads it; a store without it cannot delete a thread.
   */
  deleteByThread?(threadId: string): Promise<WorkflowThreadDeletion>;
  /**
   * Trims every run of the thread to its newest `options.keep` checkpoints (a waiting or stopped run also keeps the
   * checkpoint it resumes from) and returns how many checkpoints went. Only `run.checkpoints` changes. `pruneWorkflowThread`
   * reads it; a store without it cannot prune a thread.
   */
  pruneThread?(threadId: string, options: WorkflowThreadPruneQuery): Promise<number>;
}

/** What `deleteByThread` removed. */
export interface WorkflowThreadDeletion {
  /** The runs removed. */
  readonly runs: number;
  /** The checkpoints those runs held. */
  readonly checkpoints: number;
}

/** What `pruneThread` keeps of each run. */
export interface WorkflowThreadPruneQuery {
  /** `"latest"` keeps one checkpoint per run; a positive safe integer keeps that many of the newest. */
  readonly keep: "latest" | number;
}

/** The number of checkpoints a `keep` value stands for: 1 for `"latest"`, else the positive safe integer. Throws `RangeError` otherwise. */
export function checkedWorkflowPruneKeep(value: unknown): number {
  if (value === "latest") return 1;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
  throw new RangeError("keep must be \"latest\" or a positive safe integer.");
}

/** The checked `keep` of `pruneThread` options (own field only). Throws `TypeError` for options that are not an object. */
export function workflowThreadPruneKeep(options: unknown): number {
  if (options === null || typeof options !== "object") throw new TypeError("pruneThread options must be an object.");
  return checkedWorkflowPruneKeep(ownField(options, "keep"));
}

/**
 * The checkpoints a prune keeps: the newest `keep`, extended back to the checkpoint a non-`succeeded` run resumes from
 * (`workflowRunCheckpoint(record, "latest")`) when that one is older. A run with `keep` checkpoints or fewer is whole.
 */
export function prunedWorkflowRunCheckpoints(record: WorkflowRunRecord, keep: number): readonly AgentWorkflowCheckpoint[] {
  const { checkpoints } = record.run;
  if (checkpoints.length <= keep) return checkpoints;
  const resumeIndex = record.status !== "succeeded" && checkpoints.length > 0
    ? checkpoints.indexOf(workflowRunCheckpoint(record, "latest"))
    : checkpoints.length;
  return checkpoints.slice(Math.max(0, Math.min(checkpoints.length - keep, resumeIndex < 0 ? checkpoints.length : resumeIndex)));
}

/** The record with its checkpoints pruned, or undefined when nothing would go. Only `run.checkpoints` changes. */
export function prunedWorkflowRunRecord(record: WorkflowRunRecord, keep: number): WorkflowRunRecord | undefined {
  const kept = prunedWorkflowRunCheckpoints(record, keep);
  return kept.length === record.run.checkpoints.length ? undefined : { ...record, run: { ...record.run, checkpoints: [...kept] } };
}

function conditionalRecord(
  id: string,
  current: WorkflowRunRecord | undefined,
  build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined
): WorkflowRunRecord | undefined {
  const input = build(current);
  if (input === undefined) return undefined;
  if (input.run.id !== id) {
    throw new Error(`saveIf for run ${id} was given a record for run ${input.run.id}.`);
  }
  return workflowRunRecord(input);
}

/** A run store kept in process memory; lost when the process exits. */
export class InMemoryWorkflowRunStore implements WorkflowRunStore {
  private readonly records = new Map<string, WorkflowRunRecord>();

  async save(input: WorkflowRunCreate): Promise<WorkflowRunRecord> {
    const record = workflowRunRecord(input);
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<WorkflowRunRecord | undefined> {
    return this.records.get(id);
  }

  async listOrdered(query: WorkflowRunListQuery): Promise<WorkflowRunCandidate[]> {
    return listWorkflowRunsOrdered(this, query);
  }

  async saveIf(id: string, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined): Promise<WorkflowRunRecord | undefined> {
    // Synchronous between read and write, so no other save can interleave in this process.
    const record = conditionalRecord(id, this.records.get(id), build);
    if (record !== undefined) this.records.set(id, record);
    return record;
  }

  async list(status?: AgentWorkflowRunStatus): Promise<WorkflowRunRecord[]> {
    return Array.from(this.records.values())
      .filter((record) => !status || record.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listByThread(threadId: string, options?: { readonly limit?: number }): Promise<WorkflowRunRecord[]> {
    return newestWorkflowThreadRuns(this.records.values(), threadId, options);
  }

  async deleteByThread(threadId: string): Promise<WorkflowThreadDeletion> {
    const checked = checkedWorkflowThreadId(threadId);
    return deleteThreadRecords(this.records, checked);
  }

  async pruneThread(threadId: string, options: WorkflowThreadPruneQuery): Promise<number> {
    const checked = checkedWorkflowThreadId(threadId);
    return pruneThreadRecords(this.records, checked, workflowThreadPruneKeep(options));
  }
}

/** Removes every record of the thread from `records`; the counts of runs and checkpoints removed. */
function deleteThreadRecords(records: Map<string, WorkflowRunRecord>, threadId: string): WorkflowThreadDeletion {
  let runs = 0;
  let checkpoints = 0;
  for (const [id, record] of [...records]) {
    if (workflowRunThreadId(record) !== threadId) continue;
    records.delete(id);
    runs += 1;
    checkpoints += record.run.checkpoints.length;
  }
  return { runs, checkpoints };
}

/** Prunes every record of the thread in `records`, in place; the number of checkpoints removed. */
function pruneThreadRecords(records: Map<string, WorkflowRunRecord>, threadId: string, keep: number): number {
  let removed = 0;
  for (const [id, record] of [...records]) {
    if (workflowRunThreadId(record) !== threadId) continue;
    const pruned = prunedWorkflowRunRecord(record, keep);
    if (pruned === undefined) continue;
    records.set(id, pruned);
    removed += record.run.checkpoints.length - pruned.run.checkpoints.length;
  }
  return removed;
}

/**
 * A run store kept in one JSON file. Saves take a cross-process file lock and merge into a fresh
 * read, and every read re-loads the file, so several processes can share it. A missing file reads as
 * an empty store.
 */
export class FileWorkflowRunStore implements WorkflowRunStore {
  private records = new Map<string, WorkflowRunRecord>();

  /** @param filePath the store file; its directory is created on the first save. */
  constructor(private readonly filePath: string) {}

  async save(input: WorkflowRunCreate): Promise<WorkflowRunRecord> {
    assertSerializableWorkflowReducers(input.workflow);
    // Several processes (parallel `omega workflow run`s) can share one file: take the
    // cross-process lock and merge into a fresh read, or a writer drops records it never saw.
    return withFileStoreLock(this.filePath, "workflow run store", async () => {
      this.records = await this.readRecords();
      const record = workflowRunRecord(input);
      assertSerializableWorkflowReducers(record.workflow);
      this.records.set(record.id, record);
      await this.flush();
      return record;
    });
  }

  async get(id: string): Promise<WorkflowRunRecord | undefined> {
    // Reads take no lock, so they never replace `this.records`: a locked save's flush would drop its change.
    return (await this.readRecords()).get(id);
  }

  async listOrdered(query: WorkflowRunListQuery): Promise<WorkflowRunCandidate[]> {
    let records: Map<string, WorkflowRunRecord> | undefined;
    return listWorkflowRunsOrdered({ get: async (id) => (records ??= await this.readRecords()).get(id) }, query);
  }

  async saveIf(id: string, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined): Promise<WorkflowRunRecord | undefined> {
    // The same cross-process lock as save: read, decide and write without another writer between.
    return withFileStoreLock(this.filePath, "workflow run store", async () => {
      this.records = await this.readRecords();
      const record = conditionalRecord(id, this.records.get(id), build);
      if (record === undefined) return undefined;
      assertSerializableWorkflowReducers(record.workflow);
      this.records.set(record.id, record);
      await this.flush();
      return record;
    });
  }

  async list(status?: AgentWorkflowRunStatus): Promise<WorkflowRunRecord[]> {
    const records = await this.readRecords();
    return Array.from(records.values())
      .filter((record) => !status || record.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listByThread(threadId: string, options?: { readonly limit?: number }): Promise<WorkflowRunRecord[]> {
    // The file keeps save order (a flush sorts by createdAt, stably), so ties keep the later save last.
    return newestWorkflowThreadRuns((await this.readRecords()).values(), threadId, options);
  }

  async deleteByThread(threadId: string): Promise<WorkflowThreadDeletion> {
    const checked = checkedWorkflowThreadId(threadId);
    return withFileStoreLock(this.filePath, "workflow run store", async () => {
      this.records = await this.readRecords();
      const deleted = deleteThreadRecords(this.records, checked);
      if (deleted.runs > 0) await this.flush();
      return deleted;
    });
  }

  async pruneThread(threadId: string, options: WorkflowThreadPruneQuery): Promise<number> {
    const checked = checkedWorkflowThreadId(threadId);
    const keep = workflowThreadPruneKeep(options);
    return withFileStoreLock(this.filePath, "workflow run store", async () => {
      this.records = await this.readRecords();
      const removed = pruneThreadRecords(this.records, checked, keep);
      if (removed > 0) await this.flush();
      return removed;
    });
  }

  /** Re-read the file on every call so records written by other processes are seen. */
  private async readRecords(): Promise<Map<string, WorkflowRunRecord>> {
    let records = new Map<string, WorkflowRunRecord>();
    try {
      const raw = JSON.parse(await readStoreText(this.filePath, "workflow-runs")) as unknown;
      if (Array.isArray(raw)) {
        records = new Map(raw.filter(isWorkflowRunRecord).map((record) => {
          const normalized = normalizeWorkflowRunRecord(record);
          return [normalized.id, normalized];
        }));
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return records;
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const records = Array.from(this.records.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const text = encodeStoreText(`${JSON.stringify(records, null, 2)}\n`, { label: "workflow-runs", file: this.filePath });
    await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
    recordStoreWrite(text, { label: "workflow-runs", file: this.filePath });
  }
}

/** A compact JSON summary of a stored run: ids, status, times, counts and final output. */
export function summarizeWorkflowRunRecord(record: WorkflowRunRecord): JsonObject {
  return {
    id: record.id,
    workflowId: record.workflowId,
    traceId: record.traceId,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    supersteps: record.run.supersteps,
    steps: record.run.steps.length,
    checkpoints: record.run.checkpoints.length,
    streamEvents: record.streamEvents.length,
    output: workflowValueToJson(record.run.output),
    metadata: record.metadata ?? null
  };
}

/**
 * Resolve a stored checkpoint by id. `"latest"` selects the current breakpoint pause (even with no
 * next nodes), otherwise the newest checkpoint with work left, else the last. A `failed` checkpoint has work left
 * when it has scheduled-but-uncompleted nodes, even with empty `nextNodeIds`; selecting
 * it preserves successful siblings instead of replaying their side effects. Other phases
 * use `nextNodeIds`; see `AgentWorkflowRunner.resume`.
 *
 * `"latest"` on a run whose status is `succeeded` throws `Workflow run <id> already succeeded;
 * there is nothing to resume.` A finished run has no work left, and resolving it would re-run its
 * last superstep and append a continuation. An explicit checkpoint id is still resolved for a
 * succeeded run, so replaying from a named point stays possible.
 */
export function workflowRunCheckpoint(record: WorkflowRunRecord, checkpointId: string): AgentWorkflowCheckpoint {
  if (checkpointId === "latest") {
    if (record.status === "succeeded") {
      throw new Error(`Workflow run ${record.id} already succeeded; there is nothing to resume.`);
    }
    // A breakpoint resumes from where it paused, even when only finalization remains.
    if (workflowRunBreakpointPause(record.run) !== undefined) return record.run.checkpoints.at(-1)!;
    const latest = [...record.run.checkpoints].reverse().find((checkpoint) => {
      if (checkpoint.phase !== "failed") {
        return checkpoint.nextNodeIds.length > 0;
      }
      const completed = new Set(checkpoint.completedNodeIds);
      return checkpoint.scheduledNodeIds.some((nodeId) => !completed.has(nodeId));
    }) ?? record.run.checkpoints.at(-1);
    if (!latest) {
      throw new Error(`Workflow run has no checkpoints: ${record.id}`);
    }
    return latest;
  }
  const checkpoint = record.run.checkpoints.find((item) => item.id === checkpointId);
  if (!checkpoint) {
    throw new Error(`Workflow checkpoint not found: ${checkpointId}`);
  }
  return checkpoint;
}

/** The run's checkpoints up to and including `checkpoint` (just that checkpoint when it is not in the run). */
export function workflowRunCheckpointsThrough(
  record: WorkflowRunRecord,
  checkpoint: AgentWorkflowCheckpoint
): readonly AgentWorkflowCheckpoint[] {
  const index = record.run.checkpoints.findIndex((item) => item.id === checkpoint.id);
  return index >= 0 ? record.run.checkpoints.slice(0, index + 1) : [checkpoint];
}

/**
 * The approvals a waiting run is blocked on, read from its latest waiting checkpoint. A run that is
 * not `waiting`, or is paused at a breakpoint, has none.
 */
export function workflowRunApprovalRequests(record: WorkflowRunRecord): readonly WorkflowApprovalRequest[] {
  const checkpoint = pendingWaitingCheckpoint(record);
  if (checkpoint === undefined) {
    return [];
  }
  return checkpointApprovalBindings(record.id, checkpoint).map(({ id, approvalId, nodeId, input, waiting }) => {
    const request: WorkflowApprovalRequest = {
      id,
      runId: record.id,
      workflowId: record.workflowId,
      traceId: record.traceId,
      checkpointId: checkpoint.id,
      checkpointCreatedAt: checkpoint.createdAt,
      nodeId,
      approvalId,
      reason: typeof waiting.reason === "string" && waiting.reason.trim() ? waiting.reason : "Workflow approval is required.",
      input,
      runCreatedAt: record.createdAt,
      runUpdatedAt: record.updatedAt,
      ...(typeof waiting.label === "string" ? { label: waiting.label } : {}),
      ...(isJsonObject(waiting.metadata) ? { metadata: waiting.metadata } : {}),
      ...(typeof waiting.expiresAt === "string" ? { expiresAt: waiting.expiresAt } : {})
    };
    return request;
  });
}

/** The lifted path for one exact approval on the current waiting checkpoint. */
export function workflowRunApprovalPath(record: WorkflowRunRecord, id: string): readonly string[] | undefined {
  const checkpoint = pendingWaitingCheckpoint(record);
  if (checkpoint === undefined) return undefined;
  const path = checkpointApprovalBindings(record.id, checkpoint).find(gate => gate.id === id)?.waiting.path;
  return Array.isArray(path) && path.every((scope): scope is string => typeof scope === "string") ? path : undefined;
}

/**
 * Every pending approval across stored runs, oldest first. A request whose checkpoint was already
 * resumed into another run is left out.
 */
export function workflowApprovalQueue(records: readonly WorkflowRunRecord[]): readonly WorkflowApprovalRequest[] {
  const resumed = new Set(
    records.flatMap((record) => {
      const metadata = record.metadata;
      const runId = typeof metadata?.resumedFromRunId === "string" ? metadata.resumedFromRunId : undefined;
      const checkpointId = typeof metadata?.resumedFromCheckpointId === "string" ? metadata.resumedFromCheckpointId : undefined;
      // A run continued in place carries its own id here. It supersedes nothing:
      // suppressing it would hide a genuinely waiting approval from the queue.
      return runId && checkpointId && runId !== record.id ? [`${runId}:${checkpointId}`] : [];
    })
  );
  return records
    .flatMap((record) => workflowRunApprovalRequests(record))
    .filter((request) => !resumed.has(`${request.runId}:${request.checkpointId}`))
    .sort((left, right) => left.checkpointCreatedAt.localeCompare(right.checkpointCreatedAt));
}

/**
 * The earliest `expiresAt` of the waits and approvals a waiting run is stopped at, or undefined when the
 * run is not waiting or none of them expires. Nothing happens at that time by itself: resume the run
 * after it (for example from a scheduled sweep) and each expired step takes its `onExpire`.
 */
export function workflowRunExpiresAt(record: WorkflowRunRecord): string | undefined {
  const checkpoint = pendingWaitingCheckpoint(record);
  const steps = checkpoint?.state.steps;
  if (checkpoint === undefined || !Array.isArray(steps)) {
    return undefined;
  }
  const times = steps.flatMap((rawStep) => {
    if (!isJsonObject(rawStep) || rawStep.status !== "waiting" || rawStep.superstep !== checkpoint.superstep || !isJsonObject(rawStep.waiting)) {
      return [];
    }
    const pending = rawStep.waiting.pending;
    const states = Array.isArray(pending) ? pending.filter(isJsonObject) : [rawStep.waiting];
    return states.flatMap((state) => (typeof state.expiresAt === "string" ? [state.expiresAt] : []));
  });
  return times.sort()[0];
}

/** The waiting runs with a wait or approval whose `expiresAt` is at or before `now`, in the order given. */
export function workflowRunsPastExpiry(records: readonly WorkflowRunRecord[], now: Date = new Date()): readonly WorkflowRunRecord[] {
  return records.filter((record) => {
    const expiresAt = workflowRunExpiresAt(record);
    return expiresAt !== undefined && Date.parse(expiresAt) <= now.getTime();
  });
}

/** Finds a queued review by bound ID, or by an unambiguous native alias that has not identified a different gate. */
export function workflowApprovalRequest(
  records: readonly WorkflowRunRecord[],
  runId: string,
  approvalId: string
): WorkflowApprovalRequest | undefined {
  const pending = workflowApprovalQueue(records).filter((request) => request.runId === runId);
  const exact = pending.find((request) => request.id === approvalId);
  // A bound id that matches no pending request is refused here, not read again as an alias.
  if (exact !== undefined || approvalId.startsWith("approval:v1:")) return exact;
  const matching = pending.filter((request) => request.approvalId === approvalId);
  if (matching.length !== 1) return undefined;
  const request = matching[0]!;
  const record = records.find((candidate) => candidate.id === runId && pendingWaitingCheckpoint(candidate)?.id === request.checkpointId);
  if (record === undefined) return request;
  // Durable receipts survive a replay that truncates the checkpoint list. A legacy receipt without a binding requires the exact ID.
  const metadata = record.metadata;
  const receipts = metadata === undefined ? undefined : ownField(metadata, "workflowApprovalAliasReceipts");
  if (isJsonObject(receipts) && Object.hasOwn(receipts, approvalId)) {
    if (receipts[approvalId] !== request.id) return undefined;
  } else if (metadata !== undefined && ownField(metadata, "approvalId") === approvalId && typeof ownField(metadata, "approved") === "boolean") {
    return undefined;
  }
  const prior = record.input.metadata?.workflowApprovals;
  const decided = isJsonObject(prior) && Object.hasOwn(prior, approvalId);
  return workflowApprovalAliasReused(record.run.checkpoints, request, decided) ? undefined : request;
}

/** A JSON evidence view of a stored run: every step with its input, output and checkpoints. */
export function workflowRunEvidence(record: WorkflowRunRecord): WorkflowRunEvidence {
  return {
    id: record.id,
    workflowId: record.workflowId,
    traceId: record.traceId,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    input: workflowValueToJson(record.input.input),
    output: workflowValueToJson(record.run.output),
    supersteps: record.run.supersteps,
    agentRuns: workflowRunAgentRuns(record.run),
    steps: record.run.steps.map((step) => ({
      id: `${record.id}:${step.superstep}:${step.nodeId}`,
      runId: record.id,
      workflowId: record.workflowId,
      traceId: record.traceId,
      nodeId: step.nodeId,
      kind: step.kind,
      status: step.status,
      superstep: step.superstep,
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      input: workflowValueToJson(step.input),
      ...(step.output !== undefined ? { output: workflowValueToJson(step.output) } : {}),
      ...(step.runtimeRunId !== undefined ? { runtimeRunId: step.runtimeRunId } : {}),
      ...(step.runtimeTraceId !== undefined ? { runtimeTraceId: step.runtimeTraceId } : {}),
      ...(step.toolResult !== undefined ? { toolResult: workflowValueToJson(step.toolResult as unknown as JsonValue) } : {}),
      ...(step.attempts !== undefined ? { attempts: step.attempts } : {}),
      ...(step.waiting !== undefined ? { waiting: step.waiting } : {}),
      ...(step.error !== undefined ? { error: step.error } : {}),
      ...(step.childRuns !== undefined ? { childRuns: step.childRuns.map(workflowRunChildRunEvidence) } : {}),
      checkpointIds: record.run.checkpoints
        .filter((checkpoint) => checkpointReferencesStep(checkpoint, step.nodeId, step.superstep))
        .map((checkpoint) => checkpoint.id)
    })),
    checkpoints: record.run.checkpoints.map(workflowRunCheckpointEvidence),
    streamEvents: record.streamEvents.map(jsonObjectToJson),
    ...(record.metadata !== undefined ? { metadata: record.metadata } : {})
  };
}

/**
 * The waiting checkpoint a waiting run is parked on. A run paused at a breakpoint is parked on its
 * `after_superstep` checkpoint, so an older waiting checkpoint (an approval answered before the pause)
 * must not be read as pending again.
 */
function pendingWaitingCheckpoint(record: WorkflowRunRecord): AgentWorkflowCheckpoint | undefined {
  if (record.status !== "waiting" || workflowRunBreakpointPause(record.run) !== undefined) {
    return undefined;
  }
  return [...record.run.checkpoints].reverse().find((item) => item.phase === "waiting" && item.nextNodeIds.length > 0);
}

function workflowRunChildRunEvidence(run: AgentWorkflowChildRun): WorkflowRunChildRunEvidence {
  return {
    ...(run.index !== undefined ? { index: run.index } : {}),
    workflowId: run.workflowId,
    runId: run.runId,
    traceId: run.traceId,
    status: run.status,
    ...(run.output !== undefined ? { output: run.output } : {}),
    ...(run.agentRuns !== undefined ? { agentRuns: run.agentRuns } : {}),
    ...(run.checkpoint !== undefined ? { checkpointId: run.checkpoint.id } : {})
  };
}

/** Build the record `save` stores; `createdAt` is kept when given, `updatedAt` is now. */
export function workflowRunRecord(input: WorkflowRunCreate): WorkflowRunRecord {
  const timestamp = nowIso();
  return {
    id: input.run.id,
    workflowId: input.run.workflowId,
    traceId: input.run.traceId,
    status: input.run.status,
    createdAt: input.createdAt ?? timestamp,
    updatedAt: timestamp,
    startedAt: input.run.startedAt,
    endedAt: input.run.endedAt,
    workflow: input.workflow,
    input: persistedWorkflowInput(input.input),
    run: input.run,
    streamEvents: workflowStreamEventsToJson(input.streamEvents),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  };
}

// Signals (`signal` and `drain`) are process-local. Also discard serialized signals in records written by older versions.
function persistedWorkflowInput(input: AgentWorkflowRunInput): AgentWorkflowRunInput {
  const { signal: _signal, drain: _drain, ...persisted } = input;
  return persisted;
}

export function normalizeWorkflowRunRecord(record: WorkflowRunRecord): WorkflowRunRecord {
  const raw = (record as { readonly streamEvents?: unknown }).streamEvents;
  return {
    ...record,
    input: persistedWorkflowInput(record.input),
    streamEvents: Array.isArray(raw) ? workflowStreamEventsToJson(raw.filter(isJsonObject)) : []
  };
}

export function isWorkflowRunRecord(value: unknown): value is WorkflowRunRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<WorkflowRunRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.workflowId === "string" &&
    typeof record.traceId === "string" &&
    typeof record.status === "string" &&
    Boolean(record.workflow) &&
    Boolean(record.input) &&
    Boolean(record.run) &&
    Array.isArray(record.run?.steps) &&
    Array.isArray(record.run?.checkpoints)
  );
}

function workflowValueToJson(value: AgentWorkflowRunOutput["output"]): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function workflowStreamEventsToJson(events: readonly JsonObject[] | undefined): readonly JsonObject[] {
  return (events ?? []).map(jsonObjectToJson);
}

function jsonObjectToJson(value: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function checkpointReferencesStep(checkpoint: AgentWorkflowCheckpoint, nodeId: string, superstep: number): boolean {
  if (checkpoint.superstep !== superstep) {
    return false;
  }
  return (
    checkpoint.completedNodeIds.includes(nodeId) ||
    checkpoint.scheduledNodeIds.includes(nodeId) ||
    checkpoint.nextNodeIds.includes(nodeId)
  );
}

function workflowRunCheckpointEvidence(checkpoint: AgentWorkflowCheckpoint): WorkflowRunCheckpointEvidence {
  const waiting = checkpointWaitingState(checkpoint);
  return {
    id: checkpoint.id,
    phase: checkpoint.phase,
    superstep: checkpoint.superstep,
    createdAt: checkpoint.createdAt,
    completedNodeIds: [...checkpoint.completedNodeIds],
    scheduledNodeIds: [...checkpoint.scheduledNodeIds],
    matchedEdgeIds: [...checkpoint.matchedEdgeIds],
    nextNodeIds: [...checkpoint.nextNodeIds],
    ...(waiting !== undefined ? { waiting } : {})
  };
}

function checkpointWaitingState(checkpoint: AgentWorkflowCheckpoint): JsonObject | undefined {
  const steps = checkpoint.state.steps;
  if (!Array.isArray(steps)) {
    return undefined;
  }
  const waitingStep = [...steps].reverse().find((step) => isJsonObject(step) && isJsonObject(step.waiting));
  return isJsonObject(waitingStep) && isJsonObject(waitingStep.waiting) ? waitingStep.waiting : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * The tool journal a durable run store implies, for `AgentWorkflowRunner`'s `journal` option, filed under `runId`: a
 * file beside a `FileWorkflowRunStore`'s (`<file>.tool-journal.json`), or a table in the database of a
 * `SqliteWorkflowRunStore` opened on a file. Other stores, and an in-memory SQLite database, imply none: pass your
 * own `journal`, or `false`.
 */
export function workflowRunStoreToolJournal(store: WorkflowRunStore | undefined, runId: string): RuntimeJournalOptions | undefined {
  if (store instanceof FileWorkflowRunStore) {
    return fileWorkflowToolJournal((store as unknown as { readonly filePath: string }).filePath, runId);
  }
  const databasePath = store === undefined ? undefined : (store as unknown as Record<symbol, unknown>)[SQLITE_WORKFLOW_RUN_STORE_PATH];
  return typeof databasePath === "string" ? sqliteWorkflowToolJournal(databasePath, runId) : undefined;
}
