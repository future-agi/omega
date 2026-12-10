/**
 * Thread-scoped checkpoints for workflows run in this process: LangGraph's `compile({ checkpointer })`,
 * `invoke(input, { configurable: { thread_id } })`, `getState` and `getStateHistory`.
 *
 * A checkpointer saves every checkpoint of a run to a workflow run store as the runner takes it (write-through,
 * timed by the runner's `durability`), as one run record per run. With a thread id, the record carries
 * `metadata.threadId`, and the next `app.runWorkflow` on that thread continues from the thread's newest run:
 * - a `waiting` run is resumed in place, with the call's input as the answer to each wait and approval it waits on;
 * - a run whose process stopped mid-way (its record still marked running) is resumed from its last saved checkpoint;
 * - a finished run (`succeeded` or `failed`) seeds the declared state channels of a new run on the same thread;
 * - with no run yet, a new run starts.
 */
import { createId } from "./id.js";
import { ownField } from "./own-fields.js";
import { claimWaitingWorkflowRun, releaseWorkflowRunClaim, saveClaimedWorkflowRun } from "./workflow-run-claim.js";
import { continueWorkflowRunRecord } from "./workflow-run-lineage.js";
import {
  InMemoryWorkflowRunStore,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough, checkedWorkflowPruneKeep, type WorkflowThreadPruneQuery,
  type WorkflowRunCreate,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "./workflow-runs.js";
import { entryNodeIds } from "./workflow-scheduling.js";
import { workflowStateHistory, type WorkflowStateSnapshot } from "./workflow-state-history.js";
import { MAX_WORKFLOW_THREAD_RUNS, checkedWorkflowThreadId, workflowRunThreadId } from "./workflow-thread-index.js";
import type {
  AgentWorkflow,
  AgentWorkflowCheckpoint,
  AgentWorkflowResumeOptions,
  AgentWorkflowRunInput,
  AgentWorkflowRunner,
  AgentWorkflowRunnerOptions,
  AgentWorkflowRunOutput,
  AgentWorkflowStepResult,
  AgentWorkflowStreamEvent,
  AgentWorkflowStreamEventHandler
} from "./workflow.js";
import type { JsonObject, JsonValue } from "./types.js";

/** When the checkpointer writes: as `AgentWorkflowRunnerOptions.durability`. */
export type WorkflowCheckpointDurability = NonNullable<AgentWorkflowRunnerOptions["durability"]>;

/** Options of {@link createWorkflowCheckpointer}. Only own fields are read. */
export interface WorkflowCheckpointerOptions {
  /** The run store every checkpoint is written to: `InMemoryWorkflowRunStore`, `FileWorkflowRunStore`, `SqliteWorkflowRunStore` or your own. */
  readonly store: WorkflowRunStore;
  /**
   * `sync` waits for each write before the next round, `async` writes in order alongside the run, `exit` writes only
   * when the run ends (a run whose process stops mid-way then leaves nothing to resume). Every write ends before the run returns.
   *
   * @default "sync"
   */
  readonly durability?: WorkflowCheckpointDurability;
}

/** A checkpointer from {@link createWorkflowCheckpointer}: pass it as `checkpointer` to `app.runWorkflow`. */
export interface WorkflowCheckpointer {
  readonly store: WorkflowRunStore;
  readonly durability: WorkflowCheckpointDurability;
}

/** One checkpoint of a thread: a {@link WorkflowStateSnapshot} with the run it belongs to. */
export interface WorkflowThreadStateSnapshot extends WorkflowStateSnapshot {
  /** The stored run the checkpoint belongs to. */
  readonly runId: string;
  /** A copy of the declared state channels at this checkpoint, for a graph that declares `state`. */
  readonly values?: JsonObject;
}

/** Options of `app.getWorkflowState`. Only own fields are read. */
export interface WorkflowThreadStateOptions {
  /** The checkpointer the thread's runs used. Absent: the app's own in-memory one. */
  readonly checkpointer?: WorkflowCheckpointer;
}

/** Options of `app.getWorkflowStateHistory`. Only own fields are read. */
export interface WorkflowThreadStateHistoryOptions extends WorkflowThreadStateOptions {
  /** The most checkpoints returned: a positive safe integer. Absent: every checkpoint of the thread's newest 100 runs. */
  readonly limit?: number;
}

/** Why a thread cannot run now. */
export type WorkflowThreadBusyReason = "run_in_progress" | "run_taken_over";

/** Thrown when a thread's newest run is still running in this process, or another caller took it over first. */
export class WorkflowThreadBusyError extends Error {
  readonly code = "workflow_thread_busy";

  constructor(readonly reason: WorkflowThreadBusyReason) {
    super(reason === "run_in_progress"
      ? "The thread's newest run is still running in this process; call again once it returns."
      : "Another caller resumed the thread's newest run first; read the thread again.");
    this.name = "WorkflowThreadBusyError";
  }
}

/** The runner options a checkpointed run adds (`framework.ts` spreads them over its own). */
export interface WorkflowCheckpointHooks {
  readonly onEvent?: AgentWorkflowStreamEventHandler;
  readonly onCheckpoint?: NonNullable<AgentWorkflowRunnerOptions["onCheckpoint"]>;
  readonly durability?: WorkflowCheckpointDurability;
}

/** A checked `threadId` and `checkpointer` of one `app.runWorkflow` call. */
export interface WorkflowThreadRun {
  readonly checkpointer: WorkflowCheckpointer;
  readonly threadId?: string;
}

/** Metadata key of the marker a record carries while its run is between rounds; the value is the writer's token. */
export const WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY = "workflowCheckpointRunning";

const SOURCE = "workflow-checkpointer";
const DURABILITY: readonly WorkflowCheckpointDurability[] = ["sync", "async", "exit"];

/** What one checkpointer knows in this process: runs in flight, and each thread's run ids for stores without listByThread. */
interface CheckpointerBook {
  readonly live: Set<string>; readonly liveThreads: Map<string, number>;
  readonly threads: Map<string, string[]>;
}

const books = new WeakMap<WorkflowCheckpointer, CheckpointerBook>();

/**
 * A checkpointer over `store`: every checkpoint of a run is written to the store as the runner takes it, so a run
 * whose process stops mid-way resumes from its last round. `durability` times the writes as the runner's option does.
 * Throws `TypeError` for a store without `save`, `get` and `list`, or an unknown `durability`.
 */
export function createWorkflowCheckpointer(options: WorkflowCheckpointerOptions): WorkflowCheckpointer {
  if (options === null || typeof options !== "object") throw new TypeError("createWorkflowCheckpointer takes an options object with a store.");
  const store = ownField(options, "store");
  if (store === null || typeof store !== "object"
    || typeof ownField(store, "save") !== "function" || typeof ownField(store, "get") !== "function" || typeof ownField(store, "list") !== "function") {
    throw new TypeError("checkpointer store must be a workflow run store with save, get and list.");
  }
  const durability = ownField(options, "durability") ?? "sync";
  if (!DURABILITY.includes(durability)) throw new TypeError("checkpointer durability must be sync, async or exit.");
  const checkpointer: WorkflowCheckpointer = Object.freeze({ store, durability });
  books.set(checkpointer, { live: new Set(), liveThreads: new Map(), threads: new Map() });
  return checkpointer;
}

/** A checkpointer over a new `InMemoryWorkflowRunStore`: the one an app uses for a `threadId` given without a checkpointer. */
export function inMemoryWorkflowCheckpointer(): WorkflowCheckpointer {
  return createWorkflowCheckpointer({ store: new InMemoryWorkflowRunStore() });
}

function bookOf(checkpointer: unknown): CheckpointerBook {
  const book = checkpointer !== null && typeof checkpointer === "object" ? books.get(checkpointer as WorkflowCheckpointer) : undefined;
  if (book === undefined) throw new TypeError("checkpointer must come from createWorkflowCheckpointer.");
  return book;
}

/**
 * The checked `threadId` and `checkpointer` of `app.runWorkflow` options, or undefined when the call names neither
 * (the run is then exactly as without a checkpointer). A `threadId` alone uses `fallback()`.
 */
export function workflowThreadRun(options: object, fallback: () => WorkflowCheckpointer): WorkflowThreadRun | undefined {
  const threadId = ownField(options, "threadId");
  const given = ownField(options, "checkpointer");
  if (threadId === undefined && given === undefined) return undefined;
  const checkedThreadId = threadId === undefined ? undefined : checkedWorkflowThreadId(threadId);
  if (given !== undefined) bookOf(given);
  return {
    checkpointer: (given as WorkflowCheckpointer | undefined) ?? fallback(),
    ...(checkedThreadId !== undefined ? { threadId: checkedThreadId } : {})
  };
}

/** The checkpointer of `app.getWorkflowState` options, or `fallback()`. */
export function workflowThreadCheckpointer(options: object | undefined, fallback: () => WorkflowCheckpointer): WorkflowCheckpointer {
  if (options !== undefined && (options === null || typeof options !== "object")) throw new TypeError("Workflow state options must be an object.");
  const given = options === undefined ? undefined : ownField(options, "checkpointer");
  if (given === undefined) return fallback();
  bookOf(given);
  return given as WorkflowCheckpointer;
}

/** The thread's runs, newest first: through the store's `listByThread`, else the run ids saved in this process. */
async function threadRuns(checkpointer: WorkflowCheckpointer, threadId: string, limit: number): Promise<WorkflowRunRecord[]> {
  const { store } = checkpointer;
  const listByThread = ownField(store, "listByThread");
  if (typeof listByThread === "function") {
    const records = await (listByThread as NonNullable<WorkflowRunStore["listByThread"]>).call(store, threadId, { limit });
    return records.filter((record) => workflowRunThreadId(record) === threadId).slice(0, limit);
  }
  // Bounded: at most 100 run ids per thread are kept, and each is one get.
  const records: WorkflowRunRecord[] = [];
  for (const id of [...(bookOf(checkpointer).threads.get(threadId) ?? [])].reverse()) {
    if (records.length >= limit) break;
    const record = await store.get(id);
    if (record !== undefined && workflowRunThreadId(record) === threadId) records.push(record);
  }
  return records;
}

function rememberThreadRun(book: CheckpointerBook, threadId: string | undefined, runId: string): void {
  if (threadId === undefined) return;
  const ids = book.threads.get(threadId) ?? [];
  if (ids.includes(runId)) return;
  ids.push(runId);
  if (ids.length > MAX_WORKFLOW_THREAD_RUNS) ids.shift();
  book.threads.set(threadId, ids);
}

/**
 * The thread's newest checkpoint, or undefined for a thread with no saved run. `values` holds the state channels.
 */
export async function workflowThreadState(checkpointer: WorkflowCheckpointer, threadId: string): Promise<WorkflowThreadStateSnapshot | undefined> {
  return (await workflowThreadStateHistory(checkpointer, threadId, { limit: 1 }))[0];
}

/**
 * The thread's checkpoints newest first, run by run (the newest 100 runs), at most `limit` of them. Throws
 * `RangeError` for a `limit` that is not a positive safe integer.
 */
export async function workflowThreadStateHistory(
  checkpointer: WorkflowCheckpointer,
  threadId: string,
  options: { readonly limit?: number } = {}
): Promise<WorkflowThreadStateSnapshot[]> {
  bookOf(checkpointer);
  const checkedThreadId = checkedWorkflowThreadId(threadId);
  const limit = ownField(options, "limit");
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new RangeError("Workflow state history limit must be a positive safe integer.");
  }
  const snapshots: WorkflowThreadStateSnapshot[] = [];
  for (const record of await threadRuns(checkpointer, checkedThreadId, MAX_WORKFLOW_THREAD_RUNS)) {
    const remaining = limit === undefined ? undefined : limit - snapshots.length;
    if (remaining === 0) break;
    const history = await workflowStateHistory(checkpointer.store, record.id, remaining === undefined ? {} : { limit: remaining });
    for (const snapshot of history) {
      const values = ownField(snapshot.state, "state");
      snapshots.push({ ...snapshot, runId: record.id, ...(isJsonObject(values) ? { values: structuredClone(values) } : {}) });
    }
  }
  return snapshots;
}

/**
 * Runs `workflow` under a checkpointer, on a thread when `thread.threadId` is set (see the module comment). `start`
 * builds a runner with the given hooks; `scoped` runs a body with the run's tools in scope. Rejects before reading the
 * store when `input.signal` has already fired.
 */
async function runWorkflowOnThreadUnmarked(
  thread: WorkflowThreadRun,
  workflow: AgentWorkflow,
  input: AgentWorkflowRunInput,
  onEvent: AgentWorkflowStreamEventHandler | undefined,
  runner: (hooks: WorkflowCheckpointHooks) => AgentWorkflowRunner,
  scoped: <T>(body: () => Promise<T>) => Promise<T>
): Promise<AgentWorkflowRunOutput> {
  const signal = ownField(input, "signal");
  signal?.throwIfAborted();
  const { checkpointer, threadId } = thread;
  const book = bookOf(checkpointer);
  const head = threadId === undefined ? undefined : (await threadRuns(checkpointer, threadId, 1))[0];
  const context: RunContext = { checkpointer, book, threadId, workflow, onEvent, runner, scoped };
  if (head !== undefined && head.status === "failed" && runningToken(head) !== undefined) return resumeStoppedRun(context, head, input); // only mid-run saves mark, as failed
  if (head !== undefined && head.status === "waiting") return resumeWaitingRun(context, head, input);
  const seed = head === undefined ? undefined : seededState(workflow, head);
  const { run, createdAt } = await execute(context, input, undefined, (built) => seed === undefined
    ? built.run(workflow, input)
    : built.resume(workflow, input, seedResume(workflow, input, seed)));
  const saved = await checkpointer.store.save({
    workflow, input, run, ...(threadId !== undefined ? { metadata: { threadId } } : {}), ...(createdAt !== undefined ? { createdAt } : {})
  });
  rememberThreadRun(book, threadId, saved.id);
  return run;
}

interface RunContext {
  readonly checkpointer: WorkflowCheckpointer;
  readonly book: CheckpointerBook;
  readonly threadId: string | undefined;
  readonly workflow: AgentWorkflow;
  readonly onEvent: AgentWorkflowStreamEventHandler | undefined;
  readonly runner: (hooks: WorkflowCheckpointHooks) => AgentWorkflowRunner;
  readonly scoped: <T>(body: () => Promise<T>) => Promise<T>;
}

/** The stored record a run continues: its id, times, checkpoints so far and metadata. Absent for a new record. */
interface DurableRecord {
  readonly id: string;
  readonly createdAt: string;
  readonly startedAt: string;
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
  readonly metadata: JsonObject | undefined;
}

/**
 * Runs `start` with hooks that write each root checkpoint to the store as a record of the run so far: `waiting`,
 * `failed` or `succeeded` at a terminal phase, else `failed` with the running marker. Child runs' checkpoints are
 * part of their parent's, and are not written on their own.
 */
async function execute(
  context: RunContext,
  input: AgentWorkflowRunInput,
  durable: DurableRecord | undefined,
  start: (runner: AgentWorkflowRunner) => Promise<AgentWorkflowRunOutput>
): Promise<{ readonly run: AgentWorkflowRunOutput; readonly createdAt: string | undefined }> {
  const { checkpointer, book, threadId, workflow } = context;
  const token = createId("workflow_checkpoint_run");
  const seen: AgentWorkflowCheckpoint[] = [];
  let rootRunId: string | undefined;
  let recordId: string | undefined;
  let startedAt = durable?.startedAt;
  let createdAt = durable?.createdAt;
  const onEvent = async (event: AgentWorkflowStreamEvent) => {
    // The first started event is the root run's: a child starts only inside a round, and its events carry a path.
    if (rootRunId === undefined && event.kind === "workflow.started" && (event.path === undefined || event.path.length === 0)) {
      rootRunId = event.workflowRunId;
      recordId = durable?.id ?? rootRunId;
      startedAt ??= event.timestamp;
      book.live.add(recordId);
    }
    await context.onEvent?.(event);
  };
  const onCheckpoint = async (checkpoint: AgentWorkflowCheckpoint, at: Readonly<Pick<AgentWorkflowStreamEvent, "workflowId" | "workflowRunId" | "traceId">>) => {
    if (rootRunId === undefined || at.workflowRunId !== rootRunId) return;
    seen.push(checkpoint);
    const running = checkpoint.phase === "after_superstep";
    const steps = ownField(checkpoint.state, "steps");
    const shared = ownField(checkpoint.state, "state");
    const run: AgentWorkflowRunOutput = {
      id: recordId!, workflowId: at.workflowId, traceId: at.traceId,
      status: checkpoint.phase === "finished" ? "succeeded" : checkpoint.phase === "waiting" ? "waiting" : "failed",
      startedAt: startedAt ?? checkpoint.createdAt, endedAt: checkpoint.createdAt,
      supersteps: Math.max(0, checkpoint.superstep + 1), output: null,
      steps: (Array.isArray(steps) ? steps : []) as unknown as AgentWorkflowStepResult[],
      checkpoints: [...(durable?.checkpoints ?? []), ...seen],
      ...(isJsonObject(shared) ? { state: shared } : {})
    };
    const metadata: JsonObject = { ...withoutRunning(durable?.metadata), ...(threadId !== undefined ? { threadId } : {}),
      ...(running ? { [WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]: token } : {}) };
    const saved = await checkpointer.store.save({ workflow, input, run, metadata, ...(createdAt !== undefined ? { createdAt } : {}) });
    createdAt ??= saved.createdAt;
    rememberThreadRun(book, threadId, saved.id);
  };
  const runner = context.runner({ onEvent, onCheckpoint, durability: checkpointer.durability });
  try {
    return { run: await context.scoped(() => start(runner)), createdAt };
  } finally {
    if (recordId !== undefined) book.live.delete(recordId);
  }
}

/** Resume a waiting run in place, under a claim, with the call's input as the answer to what it waits on. */
async function resumeWaitingRun(context: RunContext, head: WorkflowRunRecord, input: AgentWorkflowRunInput): Promise<AgentWorkflowRunOutput> {
  const { checkpointer } = context;
  const latest = head.run.checkpoints.at(-1)?.id;
  const claim = await claimWaitingWorkflowRun(checkpointer.store, head.id, { source: SOURCE, ...(latest !== undefined ? { expectedCheckpointId: latest } : {}) });
  try {
    const record = claim.record;
    const checkpoint = workflowRunCheckpoint(record, "latest");
    const previousCheckpoints = workflowRunCheckpointsThrough(record, checkpoint);
    const resumeInput = storedRunInput(record, input, waitingAnswers(checkpoint, input.input));
    const { run } = await execute(context, resumeInput, durableRecord(record, previousCheckpoints), (runner) => runner.resume(context.workflow, resumeInput, {
      checkpoint, previousSteps: record.run.steps, previousCheckpoints
    }));
    const saved = await saveClaimedWorkflowRun(checkpointer.store, continueWorkflowRunRecord({
      record: { ...record, ...(record.metadata !== undefined ? { metadata: withoutRunning(record.metadata) } : {}) }, workflow: context.workflow, input: resumeInput, run, checkpointId: checkpoint.id, source: SOURCE,
      ...(context.threadId !== undefined ? { metadata: { threadId: context.threadId } } : {})
    }), claim.claimId);
    return saved.run;
  } catch (error) {
    await releaseWorkflowRunClaim(checkpointer.store, head.id, claim.claimId).catch(() => false);
    throw error;
  }
}

/** Resume a run whose process stopped between rounds, from its last saved checkpoint, with the input it started with. */
async function resumeStoppedRun(context: RunContext, head: WorkflowRunRecord, input: AgentWorkflowRunInput): Promise<AgentWorkflowRunOutput> {
  const { checkpointer, book } = context;
  if (book.live.has(head.id)) throw new WorkflowThreadBusyError("run_in_progress");
  const record = await takeOver(checkpointer.store, head);
  const checkpoint = workflowRunCheckpoint(record, "latest");
  const previousCheckpoints = workflowRunCheckpointsThrough(record, checkpoint);
  const resumeInput = storedRunInput(record, input, undefined);
  const { run } = await execute(context, resumeInput, durableRecord(record, previousCheckpoints), (runner) => runner.resume(context.workflow, resumeInput, {
    checkpoint, previousCheckpoints
  }));
  const saved = await checkpointer.store.save(continueWorkflowRunRecord({
    record: { ...record, ...(record.metadata !== undefined ? { metadata: withoutRunning(record.metadata) } : {}) },
    workflow: context.workflow, input: resumeInput, run, checkpointId: checkpoint.id, source: SOURCE,
    ...(context.threadId !== undefined ? { metadata: { threadId: context.threadId } } : {})
  }));
  return saved.run;
}

/** With `saveIf`, the stopped run is marked with a fresh token only while it still carries the token read: one caller wins. */
async function takeOver(store: WorkflowRunStore, head: WorkflowRunRecord): Promise<WorkflowRunRecord> {
  const saveIf = ownField(store, "saveIf");
  if (typeof saveIf !== "function") return head;
  const read = runningToken(head);
  const token = createId("workflow_checkpoint_run");
  const taken = await (saveIf as NonNullable<WorkflowRunStore["saveIf"]>).call(store, head.id, (current) => current === undefined || runningToken(current) !== read
    ? undefined
    : recordCreate(current, { ...current.metadata, [WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]: token }));
  if (taken === undefined) throw new WorkflowThreadBusyError("run_taken_over");
  return taken;
}

function recordCreate(record: WorkflowRunRecord, metadata: JsonObject): WorkflowRunCreate {
  return { workflow: record.workflow, input: record.input, run: record.run, streamEvents: record.streamEvents, createdAt: record.createdAt, metadata };
}

function durableRecord(record: WorkflowRunRecord, checkpoints: readonly AgentWorkflowCheckpoint[]): DurableRecord {
  return { id: record.id, createdAt: record.createdAt, startedAt: record.startedAt, checkpoints, metadata: record.metadata };
}

/**
 * The stored run's input and identity, with the call's identity, signal and metadata over them. `answers` go under
 * `workflowResumes` and `workflowApprovals`, below any the call's own metadata names.
 */
function storedRunInput(record: WorkflowRunRecord, call: AgentWorkflowRunInput, answers: WaitingAnswers | undefined): AgentWorkflowRunInput {
  const { input: _input, metadata: callMetadata, ...identity } = call;
  const metadata: JsonObject = { ...(record.input.metadata ?? {}), ...(callMetadata ?? {}) };
  for (const bag of ["workflowResumes", "workflowApprovals"] as const) {
    const given = callMetadata === undefined ? undefined : ownField(callMetadata, bag);
    const merged: JsonObject = { ...(answers?.[bag] ?? {}), ...(isJsonObject(given) ? given : {}) };
    if (Object.keys(merged).length > 0) metadata[bag] = merged;
  }
  return { ...record.input, ...identity, input: record.input.input, ...(Object.keys(metadata).length > 0 ? { metadata } : {}) };
}

interface WaitingAnswers {
  readonly workflowResumes: JsonObject;
  readonly workflowApprovals: JsonObject;
}

/** `value` under the resume key of each wait, and the approval id of each approval, the checkpoint waits on. */
function waitingAnswers(checkpoint: AgentWorkflowCheckpoint, value: AgentWorkflowRunInput["input"]): WaitingAnswers {
  const answer = JSON.parse(JSON.stringify(value)) as JsonValue;
  const answers: WaitingAnswers = { workflowResumes: {}, workflowApprovals: {} };
  const steps = ownField(checkpoint.state, "steps");
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!isJsonObject(step) || ownField(step, "status") !== "waiting" || ownField(step, "superstep") !== checkpoint.superstep) continue;
    const stepWaiting = ownField(step, "waiting");
    if (!isJsonObject(stepWaiting)) continue;
    const pending = ownField(stepWaiting, "pending");
    for (const waiting of Array.isArray(pending) ? pending.filter(isJsonObject) : [stepWaiting]) {
      const kind = ownField(waiting, "kind"), resumeKey = ownField(waiting, "resumeKey"), approvalId = ownField(waiting, "approvalId");
      if (kind === "wait" && typeof resumeKey === "string") (answers.workflowResumes as Record<string, JsonValue>)[resumeKey] = answer;
      if (kind === "approval" && typeof approvalId === "string") (answers.workflowApprovals as Record<string, JsonValue>)[approvalId] = answer;
    }
  }
  return answers;
}

/**
 * The state a new run on the thread starts from: each declared channel's value at the end of the previous run, or
 * its default when the previous run did not have it. Undefined for a graph that declares no channels.
 */
function seededState(workflow: AgentWorkflow, previous: WorkflowRunRecord): JsonObject | undefined {
  const declaration = ownField(workflow, "state");
  const channels = declaration === undefined ? undefined : ownField(declaration, "channels");
  if (channels === undefined) return undefined;
  const last = ownField(previous.run, "state") ?? ownField(previous.run.checkpoints.at(-1)?.state ?? {}, "state");
  if (!isJsonObject(last)) return undefined;
  const seeded: JsonObject = {};
  for (const [key, channel] of Object.entries(channels)) {
    if (Object.hasOwn(last, key)) seeded[key] = structuredClone(last[key]!);
    else if (Object.hasOwn(channel, "default")) seeded[key] = structuredClone(ownField(channel, "default")!);
  }
  return seeded;
}

/**
 * A resume that starts the graph from its entry nodes with `state` in its channels: the boundary before superstep 0,
 * the same shape a before-entry breakpoint records, with no node run yet.
 */
function seedResume(workflow: AgentWorkflow, input: AgentWorkflowRunInput, state: JsonObject): AgentWorkflowResumeOptions {
  const checkpoint: AgentWorkflowCheckpoint = {
    id: createId("workflow_checkpoint"),
    phase: "after_superstep",
    superstep: -1,
    createdAt: new Date().toISOString(),
    completedNodeIds: [],
    scheduledNodeIds: [],
    matchedEdgeIds: [],
    nextNodeIds: entryNodeIds(workflow), ...graphFingerprintField(workflow), // the live graph's, as runGraph stamps a new run
    state: { input: JSON.parse(JSON.stringify(input.input)) as JsonValue, nodes: {}, steps: [], state }
  };
  return { checkpoint, previousSteps: [], previousCheckpoints: [] };
}

function runningToken(record: WorkflowRunRecord): string | undefined {
  const token = record.metadata === undefined ? undefined : ownField(record.metadata, WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY);
  return typeof token === "string" ? token : undefined;
}

function withoutRunning(metadata: JsonObject | undefined): JsonObject {
  if (metadata === undefined) return {};
  const { [WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]: _running, ...rest } = metadata;
  return rest;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What `deleteWorkflowThread` and `pruneWorkflowThread` report. */
export interface WorkflowThreadLifecycleReceipt {
  /** The thread acted on. */
  readonly threadId: string;
  /** The runs removed: every run of the thread for a delete, 0 for a prune. */
  readonly runsDeleted: number;
  /** The checkpoints removed. */
  readonly checkpointsDeleted: number;
}

/** Thrown when the checkpointer's run store has no `deleteByThread` or `pruneThread`. */
export class WorkflowThreadLifecycleUnsupportedError extends Error {
  readonly code = "workflow_thread_lifecycle_unsupported";

  constructor(readonly operation: "delete" | "prune") {
    super(operation === "delete" ? "This run store cannot delete a thread." : "This run store cannot prune a thread.");
    this.name = "WorkflowThreadLifecycleUnsupportedError";
  }
}

/** Options of `app.pruneWorkflowThread`. Only own fields are read. */
export interface WorkflowThreadPruneOptions extends WorkflowThreadStateOptions {
  /** `"latest"` keeps one checkpoint per run; a positive safe integer keeps that many of the newest. A waiting or stopped run also keeps the checkpoint it resumes from. */
  readonly keep: "latest" | number;
}

/**
 * Refuses while a call on the thread is going in this process, from before it reads the thread's head until it
 * returns, so a run with no saved round yet (any `durability`, `exit` for the whole run) counts too. Synchronous: no
 * run can start between this check and the store call that follows it.
 */
function assertThreadIdle(book: CheckpointerBook, threadId: string): void {
  if ((book.liveThreads.get(threadId) ?? 0) > 0) throw new WorkflowThreadBusyError("run_in_progress");
}

/**
 * Removes every run of the thread from the checkpointer's store (LangGraph's `delete_thread`): `getWorkflowState` then
 * returns undefined for it. The store must have `deleteByThread` (the in-memory, file and SQLite run stores do, as does `encryptedWorkflowRunStore` over a store that does); a store
 * without it throws {@link WorkflowThreadLifecycleUnsupportedError} rather than fall back to the run ids saved in this
 * process, which would leave rows written by another process. Throws {@link WorkflowThreadBusyError} when a call on the
 * thread is going in this process, saved round or not; that check does not see a run in another process. The tool-step
 * journal (`<file>.tool-journal.json`, the SQLite task journal) is left as it is. Over an encrypted store it rejects with
 * `WorkflowCheckpointEncryptionError`: `unknown_key` with `undeletableRuns` when runs sealed under a missing key remain (the rest are removed first), and
 * `unattributed_record` with `undeletableRuns` when a sealed run without a thread token that decides its thread may belong to the thread: before anything is removed when the run
 * opens to the thread, and after the rest is removed when it cannot be opened. It also rejects with `unattributed_record` before anything is removed when a
 * run the thread's token selects opens to another thread, or does not open and carries a token under another key than the one that sealed it. When runs
 * under a missing key and sealed runs that cannot be opened both remain, `unknown_key` takes precedence and `undeletableRuns` is the sum of both counts; a
 * refusal before anything is removed comes first, with `unattributed_record`, and its count leaves out runs under a missing key.
 */
export async function deleteWorkflowThread(checkpointer: WorkflowCheckpointer, threadId: string): Promise<WorkflowThreadLifecycleReceipt> {
  const book = bookOf(checkpointer);
  const checkedThreadId = checkedWorkflowThreadId(threadId);
  const { store } = checkpointer;
  const method = ownField(store, "deleteByThread");
  if (typeof method !== "function") throw new WorkflowThreadLifecycleUnsupportedError("delete");
  assertThreadIdle(book, checkedThreadId);
  const deleted = await (method as NonNullable<WorkflowRunStore["deleteByThread"]>).call(store, checkedThreadId);
  book.threads.delete(checkedThreadId);
  return { threadId: checkedThreadId, runsDeleted: deleted.runs, checkpointsDeleted: deleted.checkpoints };
}

/**
 * Trims each run of the thread to its newest `options.keep` checkpoints (LangGraph's `prune` with `keep_latest`); a
 * waiting or stopped run also keeps the checkpoint it resumes from. Pruned
 * checkpoints leave the state history and cannot be forked from. Same store, busy and unsupported rules as
 * {@link deleteWorkflowThread}, including the `unknown_key` and `unattributed_record` errors with `undeletableRuns` of an encrypted store: it raises `unknown_key`, and `unattributed_record` for a run that opens to the thread, before it trims, and `unattributed_record` for a run that cannot be opened after it trims the rest. Throws `RangeError` for a `keep` that is neither `"latest"` nor a positive safe integer.
 */
export async function pruneWorkflowThread(
  checkpointer: WorkflowCheckpointer,
  threadId: string,
  options: WorkflowThreadPruneQuery
): Promise<WorkflowThreadLifecycleReceipt> {
  const book = bookOf(checkpointer);
  const checkedThreadId = checkedWorkflowThreadId(threadId);
  if (options === null || typeof options !== "object") throw new TypeError("pruneThread options must be an object.");
  const keep = ownField(options, "keep");
  checkedWorkflowPruneKeep(keep);
  const { store } = checkpointer;
  const method = ownField(store, "pruneThread");
  if (typeof method !== "function") throw new WorkflowThreadLifecycleUnsupportedError("prune");
  assertThreadIdle(book, checkedThreadId);
  const removed = await (method as NonNullable<WorkflowRunStore["pruneThread"]>).call(store, checkedThreadId, { keep: keep as WorkflowThreadPruneQuery["keep"] });
  return { threadId: checkedThreadId, runsDeleted: 0, checkpointsDeleted: removed };
}

/**
 * {@link runWorkflowOnThreadUnmarked} with the thread marked busy in the checkpointer's book from before the head is
 * read until the call returns, so `deleteWorkflowThread` and `pruneWorkflowThread` refuse while it runs. Defined here,
 * at the end, so that no line above it moves (the docs cite this file by line number).
 */
export async function runWorkflowOnThread(
  thread: WorkflowThreadRun,
  workflow: AgentWorkflow,
  input: AgentWorkflowRunInput,
  onEvent: AgentWorkflowStreamEventHandler | undefined,
  runner: (hooks: WorkflowCheckpointHooks) => AgentWorkflowRunner,
  scoped: <T>(body: () => Promise<T>) => Promise<T>
): Promise<AgentWorkflowRunOutput> {
  const { threadId } = thread;
  if (threadId === undefined) return runWorkflowOnThreadUnmarked(thread, workflow, input, onEvent, runner, scoped);
  const { liveThreads } = bookOf(thread.checkpointer);
  liveThreads.set(threadId, (liveThreads.get(threadId) ?? 0) + 1);
  try {
    return await runWorkflowOnThreadUnmarked(thread, workflow, input, onEvent, runner, scoped);
  } finally {
    const left = (liveThreads.get(threadId) ?? 1) - 1;
    if (left > 0) liveThreads.set(threadId, left);
    else liveThreads.delete(threadId);
  }
}

// Imported here, at the end, so that no line above moves (the docs cite this file by line number).
import { graphFingerprintField } from "./workflow-graph-fingerprint.js";
