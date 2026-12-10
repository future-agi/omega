import { AsyncLocalStorage } from "node:async_hooks";
import { createOneKeyGatewayAttemptRecord, isOneKeyReplayForbidden, isOneKeyResendForbidden } from "./one-key-gateway-evidence.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import {
  InMemoryOmegaDurableTaskJournalStore,
  type OmegaDurableTaskJournalStatus,
  type OmegaDurableTaskJournalStore
} from "./durable-task-journal-store.js";
import {
  assertFunctionalTaskJournalTenancy, isFunctionalInterruptSignal, runInFunctionalTask,
  runWithFunctionalInterrupts, saveFunctionalTaskRecord, trackFunctionalTask,
  type FunctionalInvokeOptions, type FunctionalInvokeResult
} from "./functional-interrupt.js";
import { maskedEventErrorText } from "./known-value-error-text.js";
import { holdsField, ownField, ownJsonCopy } from "./own-fields.js";
import { restrictingField } from "./declared-field.js";
import { bindWorkflowStore, type WorkflowStore } from "./workflow-store.js";
import { resolveDefaultTraceSink } from "./default-trace-sink.js";
import { traceEvent } from "./tracing.js";
import type { JsonObject, JsonValue, TraceSink } from "./types.js";

/** The public context shared by an entrypoint and its nested tasks. */
export interface WorkflowContext {
  readonly threadId: string;
  readonly signal?: AbortSignal;
  /** Present only when configured; bound to this invoke's checked orgId/workspaceId. */
  readonly store?: WorkflowStore;
}

/** Store-enabled invocations require both tenant ids, authenticated by the host. */
export interface WorkflowInvokeOptions {
  readonly threadId: string;
  readonly signal?: AbortSignal;
  readonly orgId?: string;
  readonly workspaceId?: string;
}

interface TaskContext extends WorkflowContext {
  name: string;
  journal: OmegaDurableTaskJournalStore;
  epochId: string;
  calls: Map<string, number>;
  inFlight: Map<string, Promise<unknown>>;
  suspended: Map<string, Error>;
  parentStepId?: string;
  previous?: JsonValue;
  storeScope?:{ readonly orgId: string; readonly workspaceId: string; readonly threadId: string };
}
const contexts = new AsyncLocalStorage<TaskContext>();

/** Read the current entrypoint/task context without changing a task's argument list; absent outside a run. */
export function getWorkflowContext(): WorkflowContext | undefined {
  const context = contexts.getStore();
  if (context === undefined) return undefined;
  const signal = ownField(context, "signal"), store = ownField(context, "store");
  return { threadId: context.threadId, ...(signal === undefined ? {} : { signal }), ...(store === undefined ? {} : { store }) };
}

function identity(value: string): string {
  if (!value || value.trim() !== value) {
    throw new TypeError("Entrypoint names and threadId must be non-empty without surrounding whitespace");
  }
  return value;
}

function jsonResult(value: unknown, parents = new Set<object>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || parents.has(value)
    || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    || Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError("Functional task results must contain only JSON values");
  }
  parents.add(value);
  const result = Array.isArray(value)
    ? Array.from(value, (item) => jsonResult(item, parents))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonResult(item, parents)]));
  parents.delete(value);
  return result;
}

/** Bounded, task-local retries within one entrypoint invocation. */
export interface FunctionalTaskRetryPolicy {
  /** Total attempts including the initial call; an integer from 1 through 10. */
  readonly maxAttempts: number;
  /** First backoff interval in milliseconds, capped by maxIntervalMs. Default: 500. */
  readonly initialIntervalMs?: number;
  /** Finite multiplier, at least 1. Default: 2. */
  readonly backoffFactor?: number;
  /** Maximum interval in milliseconds. Default: 128000. Intervals must be in [0, 2147483647]. */
  readonly maxIntervalMs?: number;
  /** Full jitter: uniformly scale each capped interval from zero to its bound. Default: true. */
  readonly jitter?: boolean;
  /** Synchronous eligibility predicate; only true retries. A thrown error stops retries. Default: retry all. */
  readonly retryOn?: (error: unknown) => boolean;
}

/** Options for a journaled {@link task}; omitting retry preserves the single-attempt path. */
export interface FunctionalTaskOptions {
  readonly retry?: FunctionalTaskRetryPolicy;
  /** Receives value-free workflow.step.retrying events. Defaults to the configured trace sink. */
  readonly trace?: TraceSink;
}

function taskRetryPolicy(options: FunctionalTaskOptions | undefined) {
  const policy = options === undefined ? undefined : ownField(options, "retry");
  if (policy === undefined) return undefined;
  if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
    throw new TypeError("Functional task retry policy must be an object");
  }
  const number = (key: string, fallback: number | undefined, min: number, max: number): number => {
    const field = ownField(policy, key);
    const value = field === undefined ? fallback : field;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
      throw new TypeError(`Invalid functional task retry ${key}`);
    }
    return value;
  };
  const maxAttempts = number("maxAttempts", undefined, 1, 10);
  if (!Number.isInteger(maxAttempts)) throw new TypeError("Invalid functional task retry maxAttempts");
  const initialIntervalMs = number("initialIntervalMs", 500, 0, 2 ** 31 - 1);
  const backoffFactor = number("backoffFactor", 2, 1, Number.MAX_VALUE);
  const maxIntervalMs = number("maxIntervalMs", 128_000, 0, 2 ** 31 - 1);
  const jitter = ownField(policy, "jitter");
  const retryOn = ownField(policy, "retryOn");
  if (jitter !== undefined && typeof jitter !== "boolean") throw new TypeError("Invalid functional task retry jitter");
  if (retryOn !== undefined && typeof retryOn !== "function") throw new TypeError("Invalid functional task retry retryOn");
  return { maxAttempts, initialIntervalMs, backoffFactor, maxIntervalMs, jitter: jitter === undefined ? true : jitter, retryOn };
}

function taskRetryDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runTrackedTask<Result>(context: TaskContext, stepId: string, run: () => Promise<Result>): Promise<Result> {
  // A suspended identity cannot execute again until a fresh invocation resumes it.
  const suspension = context.suspended.get(stepId);
  if (suspension) throw suspension;
  // Reserve the stable identity through journal completion, including the initial lookup.
  const running = context.inFlight.get(stepId);
  if (running) return jsonResult(await running) as Result;
  const pending = run();
  context.inFlight.set(stepId, pending);
  try {
    return await pending;
  } catch (error) {
    if (isFunctionalInterruptSignal(error)) context.suspended.set(stepId, error);
    throw error;
  } finally {
    context.inFlight.delete(stepId);
  }
}

/**
 * A failed one-key model request that may have been sent, anywhere in the error's `cause` chain or `errors` or in an earlier
 * attempt's error: another attempt could send it again. As withStepRetry asks before `retryIf`.
 */
function oneKeyRequestMayHaveBeenSent(error: unknown, errors: readonly unknown[]): boolean {
  if (isOneKeyReplayForbidden(error) || isOneKeyResendForbidden(...errors)) return true;
  const dispatched = modelRequestDispatchState(error, true);
  return dispatched === true || dispatched === "unknown";
}

function taskRetryErrorClass(error: unknown): string {
  try {
    if (!(error instanceof Error)) return "UnknownError";
    const prototype: unknown = Object.getPrototypeOf(error);
    const constructor = prototype === null ? undefined : ownField(prototype, "constructor");
    const name = typeof constructor === "function" ? ownField(constructor, "name") : undefined;
    return typeof name === "string" ? name : "Error";
  } catch {
    return "UnknownError";
  }
}

/**
 * Wraps a function as a journaled activity inside an {@link entrypoint}; outside one it runs normally.
 * Within a run, the task name and its zero-based call index identify each JSON result for replay.
 * Nested tasks have their own call sequence scoped under their parent task's key.
 * Keep names and call order stable when resuming a thread; completed activities are not re-executed.
 * Non-JSON results fail with a TypeError. Final failures are retained and retried on the next invoke.
 * With retry configured, intermediate failures back off within this invoke and only the final outcome is journaled.
 * Retries never join background descendants: still-running task identities are reused across attempts
 * rather than executed again. A reused suspension propagates without retrying the interrupted body;
 * a descendant that suspends during backoff prevents the next parent attempt from starting.
 * A shared interrupt scope across attempts prevents further retries and parent success or failure
 * after a detached descendant suspends, even before that descendant's promise finishes unwinding.
 * Descendants not called by the next attempt, or still running after the parent's final outcome,
 * continue under their own journal records; ordinary errors do not replace the parent's outcome.
 * Invalid policies throw TypeError at definition. Backoff is abortable without cancelling running
 * functions, which handle their own signal.
 * interrupt() suspends without failing the task or consuming retries; a resumed invoke replays its completed children.
 * Catching interrupt control flow is unsupported, including from an awaited sibling task promise;
 * rethrow signals identified by isFunctionalInterrupt(error) instead of returning a fallback result.
 * Best-effort swallowed-rejection detection covers task promises and native promises (Promise.resolve,
 * Promise.all/race) passed as task arguments or array elements; one captured by a closure can bypass it.
 * Cancellation is checked at task boundaries; an already running function must handle its own signal.
 */
export function task<Args extends unknown[], Result>(
  name: string,
  fn: (...args: Args) => Result | Promise<Result>,
  options?: FunctionalTaskOptions
): (...args: Args) => Promise<Result> {
  const retry = taskRetryPolicy(options);
  let trace = retry === undefined || options === undefined ? undefined : ownField(options, "trace");
  return (...args) => {
    const context = contexts.getStore();
    if (!context) return (async () => fn(...args))();
    if (context.signal?.aborted) return trackFunctionalTask(Promise.reject(context.signal.reason));
    const index = context.calls.get(name) ?? 0;
    context.calls.set(name, index + 1);
    const storeScope = ownField(context, "storeScope");
    const key = JSON.stringify(ownJsonCopy([name, index]));
    const parentStepId = ownField(context, "parentStepId");
    // Legacy root step IDs are JSON. This non-JSON prefix creates a disjoint list/filter domain,
    // even when a legacy threadId is literally the encoded tenant/thread tuple.
    const rootKey = storeScope === undefined ? key : `workflow-store/${key}`;
    const step = {
      taskId: context.name, epochId: context.epochId,
      stepId: parentStepId === undefined ? rootKey : `${parentStepId}/${key}`,
      stepKind: "activity" as const
    };
    return trackFunctionalTask(runTrackedTask(context, step.stepId, async () => {
      const records = await context.journal.list(step);
      context.signal?.throwIfAborted();
      assertFunctionalTaskJournalTenancy(records, storeScope);
      const completed = records.find((record) => record.status === "succeeded");
      if (completed) return jsonResult(completed.result) as Result;
      // Failed records are terminal in the durable store: each retry gets its own attempt key.
      const record = {
        ...step,
        ...(storeScope === undefined ? {} : { metadata: { ...storeScope } }),
        idempotencyKey: storeScope === undefined
          ? JSON.stringify(ownJsonCopy(["functional", step.taskId, step.epochId, step.stepId, records.length]))
          : `workflow-store/${JSON.stringify(ownJsonCopy(["functional", step.taskId, step.epochId, step.stepId, records.length]))}`
      };
      await saveFunctionalTaskRecord(context.journal, { ...record, status: "started" }); notifyEntrypointStream(context.name, { name, stepId: step.stepId, status: "started" });
      const execute = async (assertNotSuspended: () => void) => {
        let interval = retry === undefined ? 0 : Math.min(retry.initialIntervalMs, retry.maxIntervalMs);
        // One record of the one-key model requests every attempt starts, as withStepRetry keeps: an attempt that may have
        // sent one (dispatched, unknown or final, or no answer yet) ends the retrying, even when that request succeeded.
        const oneKeyAttempts = createOneKeyGatewayAttemptRecord();
        const attemptErrors: unknown[] = [];
        for (let attempt = 1; ; attempt += 1) {
          context.signal?.throwIfAborted();
          assertNotSuspended();
          // Observe settled suspensions without waiting for any running descendant.
          for (const [id, suspension] of context.suspended) {
            if (id.startsWith(`${step.stepId}/`)) throw suspension;
          }
          try {
            // Each attempt replays nested tasks at the same keys without shifting siblings.
            const result = await oneKeyAttempts.run(() => contexts.run(
              { ...context, parentStepId: step.stepId, calls: new Map() },
              () => runInFunctionalTask(step.stepId, () => withEntrypointTaskNode(name, () => fn(...args)), args)
            ));
            assertNotSuspended();
            return { result, snapshot: jsonResult(result) };
          } catch (error) {
            if (isFunctionalInterruptSignal(error)) throw error;
            assertNotSuspended();
            if (retry === undefined) throw error;
            context.signal?.throwIfAborted();
            if (attempt >= retry.maxAttempts) throw error;
            attemptErrors.push(error);
            // Asked before `retryOn`, which can only narrow it.
            if (oneKeyAttempts.forbidden() || oneKeyRequestMayHaveBeenSent(error, attemptErrors)) throw error;
            let eligible = true;
            try {
              if (retry.retryOn !== undefined) eligible = retry.retryOn(error) === true;
            } catch {
              eligible = false;
            }
            context.signal?.throwIfAborted();
            assertNotSuspended();
            if (!eligible) throw error;
            // Telemetry cannot replace the task outcome or delay cancellation.
            try {
              trace ??= resolveDefaultTraceSink();
              void Promise.resolve(trace.record(traceEvent(context.threadId, record.idempotencyKey, "workflow.step.retrying", {
                attempt, errorClass: taskRetryErrorClass(error)
              }))).catch(() => {});
            } catch { /* A failing sink must not change retry eligibility. */ }
            await taskRetryDelay(retry.jitter ? interval * Math.random() : interval, context.signal);
            assertNotSuspended();
            // A child of the failed attempt can send a one-key request during the wait: read the record again.
            if (oneKeyAttempts.forbidden()) throw error;
            interval = Math.min(retry.maxIntervalMs, interval * retry.backoffFactor);
          }
        }
      };
      // Keep every attempt and terminal write under the same nonblocking suspension guard.
      return runInFunctionalTask(step.stepId, async (assertNotSuspended) => {
        let outcome: { result: Result; snapshot: JsonValue };
        try {
          outcome = await execute(assertNotSuspended);
        } catch (error) {
          if (isFunctionalInterruptSignal(error)) throw error;
          assertNotSuspended();
          await saveFunctionalTaskRecord(context.journal, {
            ...record, status: "failed", error: maskedEventErrorText(error instanceof Error ? error.message : String(error))
          }); notifyEntrypointStream(context.name, { name, stepId: step.stepId, status: "failed" });
          throw error;
        }
        assertNotSuspended();
        await saveFunctionalTaskRecord(context.journal, { ...record, status: "succeeded", result: outcome.snapshot }); notifyEntrypointStream(context.name, { name, stepId: step.stepId, status: "succeeded", result: outcome.snapshot });
        return outcome.result;
      });
    }));
  };
}


/**
 * Read the value the current entrypoint thread saved as its previous result: the last successful
 * invoke's JSON return, or the `save` of its {@link entrypointFinal}. Available in the entrypoint body
 * and in nested tasks. Returns undefined outside an entrypoint and on a thread's first invoke.
 * Each call returns a new detached copy of the saved snapshot; it is not checked against `State`.
 */
export function getPreviousState<State extends JsonValue = JsonValue>(): State | undefined {
  const context = contexts.getStore();
  const previous = context === undefined ? undefined : ownField(context, "previous");
  return previous === undefined ? undefined : jsonResult(previous) as State;
}

/** A return value paired with the separate JSON value saved as the thread's next previous state. */
export interface EntrypointFinal<Value, Save extends JsonValue = JsonValue> {
  readonly value: Value;
  readonly save: Save;
}

class EntrypointFinalResult<Value, Save extends JsonValue> implements EntrypointFinal<Value, Save> {
  readonly value: Value;
  readonly save: Save;
  constructor(value: Value, save: Save) {
    this.value = value;
    this.save = save;
    Object.freeze(this);
  }
}

/**
 * Return `value` to the caller of invoke and save `save` (a JSON snapshot) as the next previous state.
 * Also available as `entrypoint.final`. Both fields must be present; `save` must contain only JSON values.
 */
export function entrypointFinal<Value, Save extends JsonValue>(final: { value: Value; save: Save }): EntrypointFinal<Value, Save> {
  if (!holdsField(final, "value") || !holdsField(final, "save")) {
    throw new TypeError("entrypointFinal needs own value and save fields");
  }
  let save: Save;
  try {
    save = jsonResult(ownField(final, "save")) as Save;
  } catch {
    throw new TypeError("entrypointFinal save must contain only JSON values");
  }
  return new EntrypointFinalResult(ownField(final, "value") as Value, save);
}

/** One task step of an entrypoint thread, with its latest status. */
export interface EntrypointTaskState {
  readonly stepId: string;
  readonly status: OmegaDurableTaskJournalStatus;
  /** Present only when the step succeeded. */
  readonly result?: JsonValue;
}

/** What {@link entrypoint}'s getState reports for a thread without running anything. */
export interface EntrypointState {
  readonly previous?: JsonValue;
  readonly tasks: readonly EntrypointTaskState[];
}

const previousStepId = "entrypoint-previous";
const taskStatusRank: Record<OmegaDurableTaskJournalStatus, number> = { failed: 0, started: 1, succeeded: 2, compensated: 3 };

interface PreviousDomain {
  readonly name: string;
  readonly epochId: string;
  readonly threadId: string;
  readonly storeScope: TaskContext["storeScope"];
}

function previousMetadata(domain: PreviousDomain): JsonObject {
  return {
    entrypointPrevious: 1, domain: domain.storeScope === undefined ? "unscoped" : "workflow-store",
    threadId: domain.threadId, ...(domain.storeScope === undefined ? {} : domain.storeScope)
  };
}

/** Load the thread's current previous record: records of other domains or tenants are ignored. */
async function loadPrevious(
  stateJournal: OmegaDurableTaskJournalStore, domain: PreviousDomain, signal: AbortSignal | undefined
): Promise<{ previous?: JsonValue; next: number }> {
  const records = await stateJournal.list({ taskId: domain.name, epochId: domain.epochId, stepId: previousStepId });
  signal?.throwIfAborted();
  const expected = previousMetadata(domain);
  let latest: { sequence: number; result: JsonValue | undefined } | undefined;
  for (const record of records) {
    const metadata = ownField(record, "metadata");
    if (metadata === undefined || metadata === null || !Object.keys(expected).every((key) => ownField(metadata, key) === ownField(expected, key))) continue;
    const sequence = ownField(metadata, "sequence");
    if (typeof sequence !== "number" || !Number.isInteger(sequence) || sequence < 0) continue;
    if (latest === undefined || sequence > latest.sequence) latest = { sequence, result: ownField(record, "result") };
  }
  if (latest === undefined) return { next: 0 };
  return { next: latest.sequence + 1, ...(latest.result === undefined ? {} : { previous: jsonResult(latest.result) }) };
}

/**
 * The default previous-state holder when no `stateJournal` is passed: only the latest snapshot of each
 * thread domain, read by key, so memory and per-invoke cost do not grow with the number of invokes.
 */
class LatestPreviousHolder {
  private readonly latest = new Map<string, { readonly sequence: number; readonly previous: JsonValue }>();

  load(domain: PreviousDomain): { previous?: JsonValue; next: number } {
    const held = this.latest.get(latestPreviousKey(domain));
    return held === undefined ? { next: 0 } : { next: held.sequence + 1, previous: jsonResult(held.previous) };
  }

  save(domain: PreviousDomain, sequence: number, snapshot: JsonValue): void {
    const key = latestPreviousKey(domain);
    const held = this.latest.get(key);
    if (held === undefined || sequence >= held.sequence) this.latest.set(key, { sequence, previous: snapshot });
  }
}

function latestPreviousKey(domain: PreviousDomain): string {
  return JSON.stringify(ownJsonCopy([domain.storeScope === undefined ? "unscoped" : "workflow-store", domain.epochId]));
}

/**
 * Creates an invokable function whose named tasks replay completed results for the same threadId.
 * The entrypoint body runs anew on every invoke. A journal defaults to an in-memory store owned by
 * this entrypoint; supply a durable store to resume across instances. Names and thread IDs must be
 * non-empty without surrounding whitespace. Invoke a given name/thread pair sequentially, not concurrently.
 * The callback receives threadId and the optional signal; aborted invocations stop before the next task.
 * With a store, both invoke tenant ids are required and scope the store and task replay independently of
 * threadId. Tasks access the same bound store through getWorkflowContext(); replay does not repeat writes.
 * Store-enabled tasks use a separate step/idempotency domain and verify recorded tenant/thread metadata.
 * Legacy unscoped activity identities are unchanged; records from the earlier, unseparated store-enabled
 * domain are not replayed and their activities run anew.
 * Interrupt identities and loaded records also enforce the replay domain and checked tenant/thread ids.
 * Older interrupt records without that metadata are not imported; invoke without resume to suspend anew.
 * A callsite interrupt returns FunctionalSuspended instead of Result; supply resume on a later invoke.
 * Suspension waits for started tasks and their journal writes without promoting ordinary sibling errors
 * the callback handled. Task journal tenancy mismatches and write failures reject instead of reporting
 * a resumable suspension; activity records loaded during interrupt preload are checked before resume.
 * Errors propagated by the callback still reject invoke, even when another task interrupted.
 * A successful invoke saves its JSON return (or the `save` of {@link entrypointFinal}) as the thread's
 * previous state; read it with {@link getPreviousState}. Suspended, failed or non-JSON outcomes leave it
 * unchanged. Without `stateJournal`, this entrypoint keeps only the latest previous state of each thread in
 * memory. A passed `stateJournal` gains one record per successful invoke; pass a durable store to keep
 * previous state across restarts. `getState` reports the previous state and the thread's task steps and
 * runs nothing.
 */
export function entrypoint<Input, Result>(
  options: { name: string; journal?: OmegaDurableTaskJournalStore; store?: WorkflowStore; stateJournal?: OmegaDurableTaskJournalStore },
  fn: (input: Input, context: WorkflowContext) => Result | EntrypointFinal<Result> | Promise<Result | EntrypointFinal<Result>>
) {
  const name = identity(ownField(options, "name")!);
  const journal = ownField(options, "journal") ?? new InMemoryOmegaDurableTaskJournalStore();
  const stateJournal = ownField(options, "stateJournal") ?? undefined;
  const latestPrevious = stateJournal === undefined ? new LatestPreviousHolder() : undefined;
  const loadThreadPrevious = async (domain: PreviousDomain, signal: AbortSignal | undefined) => {
    if (latestPrevious === undefined) return loadPrevious(stateJournal!, domain, signal);
    signal?.throwIfAborted();
    return latestPrevious.load(domain);
  };
  const configuredStore = ownField(options, "store");
  /** Validate invoke options in a fixed order and derive the thread's replay identity. */
  const prepare = (invokeOptions: WorkflowInvokeOptions) => {
    const threadId = identity(ownField(invokeOptions, "threadId")!);
    const signal = ownField(invokeOptions, "signal");
    signal?.throwIfAborted();
    const scope = configuredStore === undefined ? undefined : {
      orgId: restrictingField(invokeOptions, "orgId", "The workflow invoke options"),
      workspaceId: restrictingField(invokeOptions, "workspaceId", "The workflow invoke options")
    };
    const store = configuredStore === undefined ? undefined : bindWorkflowStore(configuredStore, scope!);
    const context: WorkflowContext = { threadId, ...(signal === undefined ? {} : { signal }), ...(store === undefined ? {} : { store }) };
    // bindWorkflowStore validated both captured ids before they enter the journal scope.
    const storeScope = scope === undefined ? undefined : { orgId: scope.orgId!, workspaceId: scope.workspaceId!, threadId };
    const epochId = storeScope === undefined ? threadId : JSON.stringify(ownJsonCopy([storeScope.orgId, storeScope.workspaceId, threadId]));
    return { threadId, signal, context, storeScope, epochId };
  };
  const handle = {
    /** Replays completed tasks; a suspension exposes pending ids for a later invoke with resume. */
    async invoke(input: Input, invokeOptions: WorkflowInvokeOptions & FunctionalInvokeOptions): Promise<FunctionalInvokeResult<Result>> {
      const { threadId, signal, context, storeScope, epochId } = prepare(invokeOptions);
      const domain: PreviousDomain = { name, epochId, threadId, storeScope };
      let finished = false;
      let returned: unknown;
      let toSave: unknown;
      let sequence = 0;
      const outcome = await runWithFunctionalInterrupts({ ...context, name, journal, epochId,
        ...(storeScope === undefined ? {} : { storeScope }) }, invokeOptions, async () => {
        // Read inside the callback: invoke must not await before the resume snapshot is taken.
        const current = await loadThreadPrevious(domain, signal);
        sequence = current.next;
        return contexts.run({ ...context, name, journal, epochId, calls: new Map(), inFlight: new Map(), suspended: new Map(),
          ...(storeScope === undefined ? {} : { storeScope }),
          ...(current.previous === undefined ? {} : { previous: current.previous }) }, async () => {
          const raw = await fn(input, context);
          if (raw instanceof EntrypointFinalResult) {
            returned = raw.value;
            toSave = raw.save;
          } else {
            returned = raw;
            toSave = raw;
          }
          finished = true;
          return returned as Result;
        });
      });
      // A suspension envelope is a new object, so only a finished body whose value came back is saved.
      if (finished && Object.is(outcome, returned)) {
        let snapshot: JsonValue | undefined;
        try {
          snapshot = jsonResult(toSave);
        } catch { /* A non-JSON return is handed back unchanged and not saved. */ }
        if (snapshot !== undefined && latestPrevious !== undefined) {
          latestPrevious.save(domain, sequence, snapshot); notifyEntrypointSaved(name);
        } else if (snapshot !== undefined) {
          const domainName = storeScope === undefined ? "unscoped" : "workflow-store";
          await saveFunctionalTaskRecord(stateJournal!, {
            taskId: name, epochId, stepId: previousStepId, stepKind: "compute", status: "succeeded", result: snapshot,
            metadata: { ...previousMetadata(domain), sequence },
            idempotencyKey: JSON.stringify(ownJsonCopy(["entrypoint-previous", name, epochId, domainName, sequence]))
          }); notifyEntrypointSaved(name);
        }
      }
      return outcome;
    },
    /** Reports the thread's previous state and one entry per task step; runs and writes nothing. */
    async getState(invokeOptions: WorkflowInvokeOptions): Promise<EntrypointState> {
      const { threadId, signal, storeScope, epochId } = prepare(invokeOptions);
      const { previous } = await loadThreadPrevious({ name, epochId, threadId, storeScope }, signal);
      const records = await journal.list({ taskId: name, epochId, stepKind: "activity" });
      signal?.throwIfAborted();
      const kept = records.filter((record) => storeScope === undefined
        ? !record.stepId.startsWith("workflow-store/") : record.stepId.startsWith("workflow-store/"));
      assertFunctionalTaskJournalTenancy(kept, storeScope);
      const steps = new Map<string, { status: OmegaDurableTaskJournalStatus; result: JsonValue | undefined }>();
      for (const record of kept) {
        const seen = steps.get(record.stepId);
        if (seen !== undefined && taskStatusRank[seen.status] >= taskStatusRank[record.status]) continue;
        steps.set(record.stepId, { status: record.status, result: record.status === "succeeded" ? ownField(record, "result") : undefined });
      }
      const tasks = [...steps].map(([stepId, step]): EntrypointTaskState => ({
        stepId, status: step.status, ...(step.result === undefined ? {} : { result: jsonResult(step.result) })
      }));
      return { ...(previous === undefined ? {} : { previous }), tasks };
    }
  }; return withEntrypointStream<Input, Result, typeof handle>(name, handle);
}

entrypoint.final = entrypointFinal;

// After every line the docs cite: task events and stream() for an entrypoint stream (functional-stream.ts).
import { notifyEntrypointSaved, notifyEntrypointStream, withEntrypointStream, withEntrypointTaskNode } from "./functional-stream.js";
