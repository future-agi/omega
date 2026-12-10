import { createHash, randomUUID } from "node:crypto";
import { maskedEventErrorText } from "../../../known-value-error-text.js";

import {
  isOmegaDurableTaskJournalRecord,
  normalizeOmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalStore
} from "../../../durable-task-journal-store.js";
import type { JsonObject, JsonValue, RunOutput } from "../../../types.js";

export const OMEGA_MANAGED_NESTED_RUNTIME_CAPABILITIES_PROTOCOL =
  "omega-managed-nested-runtime-capabilities/v0" as const;
export const OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL =
  "omega-managed-nested-run-receipt/v0" as const;

const MANAGED_NESTED_RECOVERY_EPOCH = "managed-nested-agent-run/v0";
const MANAGED_NESTED_RECOVERY_MAX_ID_BYTES = 1_024;
const MANAGED_NESTED_RECOVERY_MAX_REQUEST_BYTES = 1024 * 1024;
const MANAGED_NESTED_RECOVERY_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MANAGED_NESTED_RECOVERY_MAX_ERROR_BYTES = 4_096;
const MANAGED_NESTED_RECOVERY_MAX_JSON_DEPTH = 32;
const MANAGED_NESTED_RECOVERY_MAX_JSON_NODES = 20_000;

/** One bounded nested agent run requested by a governed tool such as `delegate_to_society`. */
export interface ManagedNestedAgentRunInput {
  readonly agentId: string;
  readonly name: string;
  readonly instructions: string;
  readonly input: string;
  readonly toolNames: readonly string[];
  readonly sessionId: string;
  readonly metadata?: JsonObject;
  readonly signal?: AbortSignal;
  /**
   * The canonical model ref the member runs on, set ONLY by the scheduler from
   * {@link BoundedManagedNestedAgentRuntimeOptions.model} (the task's per-subagent model choice). A
   * caller-supplied value is dropped. Absent = the member runs on the task's own model.
   */
  readonly model?: ManagedNestedAgentModel;
}

/** The canonical model ref one nested member run is pinned to. */
export interface ManagedNestedAgentModel {
  readonly providerId: string;
  readonly modelId: string;
}

/** Host-proven scheduling capacity for one task-scoped nested runtime. */
export interface ManagedNestedAgentRuntimeCapabilities {
  readonly protocol: typeof OMEGA_MANAGED_NESTED_RUNTIME_CAPABILITIES_PROTOCOL;
  readonly maxConcurrentRuns: number;
  readonly scheduling: "bounded";
  readonly activeAbortPolicy: "quarantine";
}

/**
 * Attach-later bridge into the current managed runtime. Capability metadata is optional for older or
 * injected implementations; consumers must conservatively treat an absent/invalid capability as one lane.
 */
export interface ManagedNestedAgentRuntime {
  readonly capabilities?: ManagedNestedAgentRuntimeCapabilities;
  run(input: ManagedNestedAgentRunInput): Promise<RunOutput>;
}

/** Exact host-bound identity of one unfinished child claim presented to checkpoint authority. */
export interface ManagedNestedRuntimeUnfinishedCheckpoint {
  readonly protocol: typeof OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL;
  readonly tenantId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly requestFingerprint: string;
  readonly status: "started";
}

/**
 * Durable authority for child completion receipts. `runId` must remain stable across parent re-drives.
 * `decideUnfinished` may return `resume` only when the host's existing task/checkpoint lease proves that
 * this process owns recovery; absent, thrown, or invalid decisions fail closed.
 */
export interface ManagedNestedRuntimeCheckpointAuthority {
  readonly store: OmegaDurableTaskJournalStore;
  readonly tenantId: string;
  readonly runId: string;
  readonly decideUnfinished?: (
    input: ManagedNestedAgentRunInput,
    checkpoint: ManagedNestedRuntimeUnfinishedCheckpoint
  ) => "resume" | "fail_closed" | Promise<"resume" | "fail_closed">;
}

interface QueuedNestedRun {
  readonly input: ManagedNestedAgentRunInput;
  /** Monotonic clock reading taken when the run entered the queue; the source of `queuedMs`. */
  readonly queuedAt: number;
  readonly resolve: (output: RunOutput) => void;
  readonly reject: (error: unknown) => void;
  removeQueuedAbortListener(): void;
}

/** A prior active run was aborted, so physical provider settlement can no longer be proven at this boundary. */
export class ManagedNestedRuntimeQuarantinedError extends Error {
  readonly code = "MANAGED_NESTED_RUNTIME_QUARANTINED" as const;

  constructor() {
    super(
      "Managed nested runtime stopped dispatching after an active run was canceled; " +
      "the shared provider's physical settlement is ambiguous."
    );
    this.name = "ManagedNestedRuntimeQuarantinedError";
  }
}

/** Durable child state exists but cannot be replayed or resumed safely. */
export class ManagedNestedRuntimeRecoveryBlockedError extends Error {
  readonly code = "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED" as const;

  constructor(detail: string) {
    super(`Managed nested runtime recovery blocked: ${detail}`);
    this.name = "ManagedNestedRuntimeRecoveryBlockedError";
  }
}

/**
 * Lifecycle hook for the ONE place every nested agent run passes through.
 *
 * A society delegation is N of these. Before this hook existed a delegation was a single silent tool call:
 * the ten declared `subagent.*` / `agent.society.*` trace kinds fired ZERO times during a real delegation,
 * so a surface had literally nothing to narrate members from — the user waited, then received one block.
 * Every callback is invoked fail-soft by the runtime; an observer that throws cannot affect a run.
 *
 * `queued` and `started` are deliberately SEPARATE. With serial fan-out a member can sit behind another for
 * tens of seconds, and reporting it as "working" while it waits is a fabricated progress line. `queued`
 * lets every member APPEAR immediately and honestly; `started` is when it actually got a lane.
 */
export interface ManagedNestedRunLifecycleObserver {
  /** The run was admitted to the queue and has NOT begun. */
  queued(input: ManagedNestedAgentRunInput): void;
  /** The run left the queue and is now executing. */
  started(input: ManagedNestedAgentRunInput, detail: { readonly queuedMs: number; readonly activeRuns: number }): void;
  /** The run settled successfully. */
  finished(input: ManagedNestedAgentRunInput, output: RunOutput, detail: { readonly durationMs: number }): void;
  /**
   * The run settled with a failure. `cancelled` distinguishes an abort from a genuine failure — a surface
   * must never render a cancellation as an error, and must never invent a timeout it cannot observe.
   */
  failed(
    input: ManagedNestedAgentRunInput,
    error: unknown,
    detail: { readonly durationMs: number; readonly cancelled: boolean }
  ): void;
}

export interface BoundedManagedNestedAgentRuntimeOptions {
  readonly maxConcurrentRuns: number;
  readonly execute: (input: ManagedNestedAgentRunInput) => Promise<RunOutput>;
  readonly checkpointAuthority?: ManagedNestedRuntimeCheckpointAuthority;
  /**
   * Optional per-run lifecycle observer. Absent ⇒ nothing is allocated and the scheduler is byte-identical
   * to the unobserved path.
   */
  readonly observer?: ManagedNestedRunLifecycleObserver;
  /**
   * The task's resolved per-subagent model. Present ⇒ every run carries it as `input.model` (observed,
   * fingerprinted, and executed with it); absent ⇒ the scheduler is byte-identical and any
   * caller-supplied `model` is dropped.
   */
  readonly model?: ManagedNestedAgentModel;
}

interface ManagedNestedRecoveryDescriptor {
  readonly checkpoint: ManagedNestedRuntimeUnfinishedCheckpoint;
  readonly checkpointJson: JsonObject;
  readonly taskId: string;
  readonly epochId: string;
  readonly stepId: string;
  readonly idempotencyKey: string;
}

interface NormalizedManagedNestedRuntimeCheckpointAuthority {
  readonly store: OmegaDurableTaskJournalStore;
  readonly tenantId: string;
  readonly runId: string;
  readonly decideUnfinished?: ManagedNestedRuntimeCheckpointAuthority["decideUnfinished"];
}

/**
 * Bound nested runs independently of the caller's fan-out implementation. An active abort quarantines the
 * scheduler instead of reusing its slot: the logical runtime may reject promptly while a non-cooperative
 * provider request is still physically in flight. Ordinary settled failures release the slot and let queued
 * work continue; no run is retried here.
 */
export function createBoundedManagedNestedAgentRuntime(
  options: BoundedManagedNestedAgentRuntimeOptions
): ManagedNestedAgentRuntime {
  const maxConcurrentRuns = options.maxConcurrentRuns;
  if (!Number.isSafeInteger(maxConcurrentRuns) || maxConcurrentRuns < 1) {
    throw new TypeError("maxConcurrentRuns must be a positive safe integer");
  }
  const checkpointAuthority = options.checkpointAuthority === undefined
    ? undefined
    : normalizeCheckpointAuthority(options.checkpointAuthority);

  const queue: QueuedNestedRun[] = [];
  const activeRecoveries = new Map<string, Promise<RunOutput>>();
  let activeRuns = 0;
  let quarantined = false;

  // Invariant: observation never alters a governed outcome. Every notification is swallowed, so a broken
  // observer degrades narration and nothing else.
  const observe = (notify: (observer: ManagedNestedRunLifecycleObserver) => void): void => {
    if (options.observer === undefined) return;
    try {
      notify(options.observer);
    } catch {
      /* telemetry must never fail a nested run. */
    }
  };

  const quarantineError = (): ManagedNestedRuntimeQuarantinedError =>
    new ManagedNestedRuntimeQuarantinedError();

  const rejectQueuedAfterQuarantine = (): void => {
    while (queue.length > 0) {
      const queued = queue.shift()!;
      queued.removeQueuedAbortListener();
      const error = quarantineError();
      // Announced-then-abandoned is a dangling card. Every run that emitted `queued` emits exactly one
      // terminal notification, including the ones that never got a lane.
      observe((observer) => observer.failed(queued.input, error, { durationMs: 0, cancelled: false }));
      queued.reject(error);
    }
  };

  const drain = (): void => {
    if (quarantined) {
      rejectQueuedAfterQuarantine();
      return;
    }
    while (activeRuns < maxConcurrentRuns && queue.length > 0) {
      const queued = queue.shift()!;
      queued.removeQueuedAbortListener();
      if (queued.input.signal?.aborted === true) {
        const reason = abortReason(queued.input.signal);
        observe((observer) => observer.failed(queued.input, reason, { durationMs: 0, cancelled: true }));
        queued.reject(reason);
        continue;
      }

      activeRuns += 1;
      const startedAt = Date.now();
      observe((observer) => observer.started(queued.input, {
        queuedMs: Math.max(0, startedAt - queued.queuedAt),
        activeRuns
      }));
      void (async (): Promise<void> => {
        try {
          const execution = checkpointAuthority === undefined
            ? options.execute(queued.input)
            : recoverNestedRun(
                queued.input,
                options.execute,
                checkpointAuthority,
                activeRecoveries
              );
          const output = await activeExecutionWithAbort(execution, queued.input.signal);
          if (queued.input.signal?.aborted === true) {
            quarantined = true;
            const reason = abortReason(queued.input.signal);
            observe((observer) => observer.failed(queued.input, reason, {
              durationMs: Math.max(0, Date.now() - startedAt),
              cancelled: true
            }));
            queued.reject(reason);
          } else {
            observe((observer) => observer.finished(queued.input, output, {
              durationMs: Math.max(0, Date.now() - startedAt)
            }));
            queued.resolve(output);
          }
        } catch (error) {
          const cancelled = queued.input.signal?.aborted === true;
          if (cancelled) quarantined = true;
          observe((observer) => observer.failed(queued.input, error, {
            durationMs: Math.max(0, Date.now() - startedAt),
            cancelled
          }));
          queued.reject(error);
        } finally {
          activeRuns -= 1;
          drain();
        }
      })();
    }
  };

  return {
    capabilities: {
      protocol: OMEGA_MANAGED_NESTED_RUNTIME_CAPABILITIES_PROTOCOL,
      maxConcurrentRuns,
      scheduling: "bounded",
      activeAbortPolicy: "quarantine"
    },
    run(requested): Promise<RunOutput> {
      const input = withSchedulerModel(requested, options.model);
      if (input.signal?.aborted === true) return Promise.reject(abortReason(input.signal));
      if (quarantined) return Promise.reject(quarantineError());

      return new Promise<RunOutput>((resolve, reject) => {
        let queued: QueuedNestedRun;
        const abortWhileQueued = (): void => {
          const index = queue.indexOf(queued);
          if (index < 0) return;
          queue.splice(index, 1);
          queued.removeQueuedAbortListener();
          const reason = abortReason(input.signal!);
          observe((observer) => observer.failed(input, reason, { durationMs: 0, cancelled: true }));
          reject(reason);
        };
        queued = {
          input,
          queuedAt: Date.now(),
          resolve,
          reject,
          removeQueuedAbortListener: () => input.signal?.removeEventListener("abort", abortWhileQueued)
        };
        input.signal?.addEventListener("abort", abortWhileQueued, { once: true });
        queue.push(queued);
        observe((observer) => observer.queued(input));
        drain();
      });
    }
  };
}

function normalizeCheckpointAuthority(
  authority: ManagedNestedRuntimeCheckpointAuthority
): NormalizedManagedNestedRuntimeCheckpointAuthority {
  if (
    authority.store === null ||
    typeof authority.store !== "object" ||
    typeof authority.store.get !== "function" ||
    typeof authority.store.save !== "function"
  ) {
    throw new TypeError("checkpointAuthority.store must be a durable task journal store");
  }
  if (
    authority.decideUnfinished !== undefined &&
    typeof authority.decideUnfinished !== "function"
  ) {
    throw new TypeError("checkpointAuthority.decideUnfinished must be a function");
  }
  return {
    store: authority.store,
    tenantId: boundedRecoveryId(authority.tenantId, "checkpointAuthority.tenantId"),
    runId: boundedRecoveryId(authority.runId, "checkpointAuthority.runId"),
    ...(authority.decideUnfinished !== undefined
      ? { decideUnfinished: authority.decideUnfinished }
      : {})
  };
}

function recoverNestedRun(
  input: ManagedNestedAgentRunInput,
  execute: (input: ManagedNestedAgentRunInput) => Promise<RunOutput>,
  authority: NormalizedManagedNestedRuntimeCheckpointAuthority,
  activeRecoveries: Map<string, Promise<RunOutput>>
): Promise<RunOutput> {
  const descriptor = managedNestedRecoveryDescriptor(input, authority);
  const active = activeRecoveries.get(descriptor.idempotencyKey);
  if (active !== undefined) return active;

  const recovery = recoverNestedRunFromCheckpoint(input, execute, authority, descriptor);
  activeRecoveries.set(descriptor.idempotencyKey, recovery);
  const clear = (): void => {
    if (activeRecoveries.get(descriptor.idempotencyKey) === recovery) {
      activeRecoveries.delete(descriptor.idempotencyKey);
    }
  };
  recovery.then(clear, clear);
  return recovery;
}

async function recoverNestedRunFromCheckpoint(
  input: ManagedNestedAgentRunInput,
  execute: (input: ManagedNestedAgentRunInput) => Promise<RunOutput>,
  authority: NormalizedManagedNestedRuntimeCheckpointAuthority,
  descriptor: ManagedNestedRecoveryDescriptor
): Promise<RunOutput> {
  throwIfNestedRunAborted(input.signal);
  const existing = await readNestedCheckpoint(authority.store, descriptor);
  throwIfNestedRunAborted(input.signal);
  if (existing !== undefined) {
    return settleExistingNestedCheckpoint(input, execute, authority, descriptor, existing);
  }

  const claimId = randomUUID();
  let claim: OmegaDurableTaskJournalRecord;
  try {
    claim = await authority.store.save({
      taskId: descriptor.taskId,
      epochId: descriptor.epochId,
      stepId: descriptor.stepId,
      idempotencyKey: descriptor.idempotencyKey,
      stepKind: "activity",
      status: "started",
      input: descriptor.checkpointJson,
      metadata: {
        receiptProtocol: OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL,
        claimId
      }
    });
  } catch {
    const raced = await readNestedCheckpoint(authority.store, descriptor);
    if (raced !== undefined) {
      return settleExistingNestedCheckpoint(input, execute, authority, descriptor, raced);
    }
    throw recoveryBlocked("the durable child claim could not be committed");
  }
  const normalizedClaim = validateNestedCheckpointRecord(claim, descriptor);
  if (
    normalizedClaim.status !== "started" ||
    normalizedClaim.metadata?.["claimId"] !== claimId
  ) {
    return settleExistingNestedCheckpoint(input, execute, authority, descriptor, normalizedClaim);
  }
  throwIfNestedRunAborted(input.signal);
  return executeAndCommitNestedRun(input, execute, authority.store, descriptor, claimId, false);
}

async function settleExistingNestedCheckpoint(
  input: ManagedNestedAgentRunInput,
  execute: (input: ManagedNestedAgentRunInput) => Promise<RunOutput>,
  authority: NormalizedManagedNestedRuntimeCheckpointAuthority,
  descriptor: ManagedNestedRecoveryDescriptor,
  existing: OmegaDurableTaskJournalRecord
): Promise<RunOutput> {
  const checkpoint = validateNestedCheckpointRecord(existing, descriptor);
  if (checkpoint.status === "succeeded") {
    return runOutputFromNestedReceipt(checkpoint.result, descriptor.checkpoint);
  }
  if (checkpoint.status === "failed") {
    const priorError = boundedRecoveryError(checkpoint.error ?? "unknown failure");
    throw recoveryBlocked(`the prior child attempt is durably failed (${priorError})`);
  }
  if (checkpoint.status !== "started") {
    throw recoveryBlocked(`the child checkpoint has unsupported status ${checkpoint.status}`);
  }

  throwIfNestedRunAborted(input.signal);
  let decision: "resume" | "fail_closed" = "fail_closed";
  if (authority.decideUnfinished !== undefined) {
    try {
      const proposed = await authority.decideUnfinished(input, descriptor.checkpoint);
      if (proposed === "resume" || proposed === "fail_closed") decision = proposed;
    } catch {
      decision = "fail_closed";
    }
  }
  throwIfNestedRunAborted(input.signal);
  if (decision !== "resume") {
    throw recoveryBlocked("the child has an unfinished durable claim and checkpoint authority did not authorize resume");
  }
  const priorClaimId = typeof checkpoint.metadata?.["claimId"] === "string"
    ? checkpoint.metadata["claimId"]
    : "checkpoint-authorized-resume";
  return executeAndCommitNestedRun(
    input,
    execute,
    authority.store,
    descriptor,
    priorClaimId,
    true
  );
}

async function executeAndCommitNestedRun(
  input: ManagedNestedAgentRunInput,
  execute: (input: ManagedNestedAgentRunInput) => Promise<RunOutput>,
  store: OmegaDurableTaskJournalStore,
  descriptor: ManagedNestedRecoveryDescriptor,
  claimId: string,
  resumed: boolean
): Promise<RunOutput> {
  throwIfNestedRunAborted(input.signal);
  let output: RunOutput;
  try {
    output = await execute(input);
  } catch (error) {
    if (input.signal?.aborted === true) throw error;
    try {
      await store.save({
        taskId: descriptor.taskId,
        epochId: descriptor.epochId,
        stepId: descriptor.stepId,
        idempotencyKey: descriptor.idempotencyKey,
        stepKind: "activity",
        status: "failed",
        input: descriptor.checkpointJson,
        error: maskedEventErrorText(boundedRecoveryError(error instanceof Error ? error.message : String(error))),
        metadata: {
          receiptProtocol: OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL,
          claimId,
          ...(resumed ? { resumed: true } : {})
        }
      });
    } catch {
      throw recoveryBlocked("the failed child attempt could not be durably terminalized");
    }
    throw error;
  }
  throwIfNestedRunAborted(input.signal);

  const receipt = nestedRunReceipt(output, descriptor.checkpoint);
  let committed: OmegaDurableTaskJournalRecord;
  try {
    committed = await store.save({
      taskId: descriptor.taskId,
      epochId: descriptor.epochId,
      stepId: descriptor.stepId,
      idempotencyKey: descriptor.idempotencyKey,
      stepKind: "activity",
      status: "succeeded",
      input: descriptor.checkpointJson,
      result: receipt,
      metadata: {
        receiptProtocol: OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL,
        claimId,
        ...(resumed ? { resumed: true } : {})
      }
    });
  } catch {
    throw recoveryBlocked("the completed child receipt could not be durably committed");
  }
  const normalized = validateNestedCheckpointRecord(committed, descriptor);
  if (normalized.status !== "succeeded") {
    throw recoveryBlocked("the durable store did not accept the completed child receipt");
  }
  return runOutputFromNestedReceipt(normalized.result, descriptor.checkpoint);
}

async function readNestedCheckpoint(
  store: OmegaDurableTaskJournalStore,
  descriptor: ManagedNestedRecoveryDescriptor
): Promise<OmegaDurableTaskJournalRecord | undefined> {
  try {
    const record = await store.get(descriptor.idempotencyKey);
    return record === undefined ? undefined : validateNestedCheckpointRecord(record, descriptor);
  } catch (error) {
    if (error instanceof ManagedNestedRuntimeRecoveryBlockedError) throw error;
    throw recoveryBlocked("the durable child checkpoint is unreadable or corrupt");
  }
}

function validateNestedCheckpointRecord(
  value: unknown,
  descriptor: ManagedNestedRecoveryDescriptor
): OmegaDurableTaskJournalRecord {
  if (!isOmegaDurableTaskJournalRecord(value)) {
    throw recoveryBlocked("the durable child checkpoint has an invalid record shape");
  }
  let record: OmegaDurableTaskJournalRecord;
  try {
    record = normalizeOmegaDurableTaskJournalRecord(value);
  } catch {
    throw recoveryBlocked("the durable child checkpoint fingerprint is invalid");
  }
  if (
    record.taskId !== descriptor.taskId ||
    record.epochId !== descriptor.epochId ||
    record.stepId !== descriptor.stepId ||
    record.idempotencyKey !== descriptor.idempotencyKey ||
    record.stepKind !== "activity" ||
    record.input === undefined ||
    canonicalJson(record.input, MANAGED_NESTED_RECOVERY_MAX_REQUEST_BYTES) !==
      canonicalJson(descriptor.checkpointJson, MANAGED_NESTED_RECOVERY_MAX_REQUEST_BYTES)
  ) {
    throw recoveryBlocked("the durable child checkpoint does not match tenant/run/task/request identity");
  }
  return record;
}

/** The scheduler's model is authoritative: drop a caller-supplied one, attach the configured one. */
function withSchedulerModel(
  input: ManagedNestedAgentRunInput,
  model: ManagedNestedAgentModel | undefined
): ManagedNestedAgentRunInput {
  if (model === undefined && !Object.hasOwn(input, "model")) return input;
  const { model: _dropped, ...rest } = input;
  return model === undefined
    ? rest
    : { ...rest, model: { providerId: model.providerId, modelId: model.modelId } };
}

function managedNestedRecoveryDescriptor(
  input: ManagedNestedAgentRunInput,
  authority: NormalizedManagedNestedRuntimeCheckpointAuthority
): ManagedNestedRecoveryDescriptor {
  const taskId = boundedRecoveryId(input.sessionId, "nested run sessionId");
  const agentId = boundedRecoveryId(input.agentId, "nested run agentId");
  const requestJson = canonicalJson({
    agentId,
    name: input.name,
    instructions: input.instructions,
    input: input.input,
    toolNames: [...input.toolNames],
    sessionId: taskId,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    ...(input.model !== undefined ? { model: { providerId: input.model.providerId, modelId: input.model.modelId } } : {})
  }, MANAGED_NESTED_RECOVERY_MAX_REQUEST_BYTES);
  const requestFingerprint = sha256(requestJson);
  const checkpoint: ManagedNestedRuntimeUnfinishedCheckpoint = {
    protocol: OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL,
    tenantId: authority.tenantId,
    runId: authority.runId,
    taskId,
    agentId,
    requestFingerprint,
    status: "started"
  };
  const checkpointJson = unfinishedCheckpointToJson(checkpoint);
  const identityFingerprint = sha256(canonicalJson(checkpointJson, MANAGED_NESTED_RECOVERY_MAX_REQUEST_BYTES));
  return {
    checkpoint,
    checkpointJson,
    taskId: authority.runId,
    epochId: MANAGED_NESTED_RECOVERY_EPOCH,
    stepId: `nested-child-${identityFingerprint}`,
    idempotencyKey: `mnested-${identityFingerprint}`
  };
}

function unfinishedCheckpointToJson(checkpoint: ManagedNestedRuntimeUnfinishedCheckpoint): JsonObject {
  return {
    protocol: checkpoint.protocol,
    tenantId: checkpoint.tenantId,
    runId: checkpoint.runId,
    taskId: checkpoint.taskId,
    agentId: checkpoint.agentId,
    requestFingerprint: checkpoint.requestFingerprint,
    status: checkpoint.status
  };
}

function nestedRunReceipt(
  output: RunOutput,
  checkpoint: ManagedNestedRuntimeUnfinishedCheckpoint
): JsonObject {
  return {
    protocol: OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL,
    tenantId: checkpoint.tenantId,
    runId: checkpoint.runId,
    taskId: checkpoint.taskId,
    agentId: checkpoint.agentId,
    requestFingerprint: checkpoint.requestFingerprint,
    output: runOutputToJson(output)
  };
}

function runOutputFromNestedReceipt(
  value: JsonValue | undefined,
  checkpoint: ManagedNestedRuntimeUnfinishedCheckpoint
): RunOutput {
  if (!isJsonRecord(value)) {
    throw recoveryBlocked("the completed child receipt has an invalid shape");
  }
  if (
    value["protocol"] !== OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL ||
    value["tenantId"] !== checkpoint.tenantId ||
    value["runId"] !== checkpoint.runId ||
    value["taskId"] !== checkpoint.taskId ||
    value["agentId"] !== checkpoint.agentId ||
    value["requestFingerprint"] !== checkpoint.requestFingerprint
  ) {
    throw recoveryBlocked("the completed child receipt does not match tenant/run/task/request identity");
  }
  const output = value["output"];
  if (!isRunOutputJson(output)) {
    throw recoveryBlocked("the completed child receipt contains an invalid run output");
  }
  const bytes = Buffer.byteLength(JSON.stringify(output), "utf8");
  if (bytes > MANAGED_NESTED_RECOVERY_MAX_OUTPUT_BYTES) {
    throw recoveryBlocked("the completed child receipt exceeds the bounded output limit");
  }
  return output as unknown as RunOutput;
}

function runOutputToJson(output: RunOutput): JsonObject {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(output);
  } catch {
    throw recoveryBlocked("the completed child output is not JSON serializable");
  }
  if (serialized === undefined) {
    throw recoveryBlocked("the completed child output is not JSON serializable");
  }
  if (Buffer.byteLength(serialized, "utf8") > MANAGED_NESTED_RECOVERY_MAX_OUTPUT_BYTES) {
    throw recoveryBlocked("the completed child output exceeds the bounded receipt limit");
  }
  const parsed = JSON.parse(serialized) as unknown;
  if (!isRunOutputJson(parsed)) {
    throw recoveryBlocked("the completed child output has an invalid run output shape");
  }
  return parsed;
}

function isRunOutputJson(value: unknown): value is JsonObject {
  if (!isJsonRecord(value)) return false;
  return typeof value["id"] === "string" &&
    typeof value["agentId"] === "string" &&
    typeof value["sessionId"] === "string" &&
    (typeof value["content"] === "string" || Array.isArray(value["content"])) &&
    Array.isArray(value["messages"]) &&
    Array.isArray(value["toolResults"]) &&
    Array.isArray(value["learningItems"]) &&
    Array.isArray(value["memoriesWritten"]) &&
    typeof value["traceId"] === "string";
}

function canonicalJson(value: unknown, maxBytes: number): string {
  let nodes = 0;
  const seen = new Set<object>();
  const normalize = (candidate: unknown, depth: number): JsonValue => {
    nodes += 1;
    if (nodes > MANAGED_NESTED_RECOVERY_MAX_JSON_NODES) {
      throw recoveryBlocked("checkpoint identity exceeds the bounded JSON node limit");
    }
    if (depth > MANAGED_NESTED_RECOVERY_MAX_JSON_DEPTH) {
      throw recoveryBlocked("checkpoint identity exceeds the bounded JSON depth limit");
    }
    if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") {
      return candidate;
    }
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    if (typeof candidate !== "object") {
      throw recoveryBlocked("checkpoint identity contains a non-JSON value");
    }
    if (seen.has(candidate)) throw recoveryBlocked("checkpoint identity contains a cycle");
    seen.add(candidate);
    let normalized: JsonValue;
    if (Array.isArray(candidate)) {
      normalized = candidate.map((item) => normalize(item, depth + 1));
    } else {
      const record = Object.create(null) as JsonObject;
      for (const key of Object.keys(candidate).sort()) {
        record[key] = normalize((candidate as Record<string, unknown>)[key], depth + 1);
      }
      normalized = record;
    }
    seen.delete(candidate);
    return normalized;
  };
  const serialized = JSON.stringify(normalize(value, 0));
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw recoveryBlocked("checkpoint identity exceeds the bounded byte limit");
  }
  return serialized;
}

function boundedRecoveryId(value: string, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    Buffer.byteLength(value, "utf8") > MANAGED_NESTED_RECOVERY_MAX_ID_BYTES
  ) {
    throw new TypeError(`${field} must be a bounded non-empty identifier`);
  }
  return value;
}

function boundedRecoveryError(value: string): string {
  if (Buffer.byteLength(value, "utf8") <= MANAGED_NESTED_RECOVERY_MAX_ERROR_BYTES) return value;
  let bytes = 0;
  let bounded = "";
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > MANAGED_NESTED_RECOVERY_MAX_ERROR_BYTES) break;
    bounded += character;
    bytes += characterBytes;
  }
  return bounded;
}

function isJsonRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function recoveryBlocked(detail: string): ManagedNestedRuntimeRecoveryBlockedError {
  return new ManagedNestedRuntimeRecoveryBlockedError(detail);
}

function throwIfNestedRunAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortReason(signal);
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("Managed nested run aborted.");
  error.name = "AbortError";
  return error;
}

function activeExecutionWithAbort<T>(execution: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return execution;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(abortReason(signal));
    signal.addEventListener("abort", abort, { once: true });
    execution.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
}
