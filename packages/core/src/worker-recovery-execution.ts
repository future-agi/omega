import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createId, nowIso } from "./id.js";
import type {
  AgentMailboxDelivery,
  CreateAgentMailboxDeliveryInput
} from "./agent-mailbox.js";
import type { OmegaWorkerRecoveryDecision, OmegaWorkerRecoveryPlan } from "./worker-recovery-plan.js";
import type { JsonObject, JsonValue } from "./types.js";
import { withFileStoreLock } from "./file-store-lock.js";

/**
 * `omega-worker-recovery-execution/v0` is the deterministic EXECUTOR for an
 * {@link OmegaWorkerRecoveryPlan}. The plan is a pure classification (resume / restart /
 * needs-input / terminal + a re-deliver set); on its own it changes nothing. This primitive
 * APPLIES that plan against the durable stores so in-flight work of orphaned workers is
 * actually re-queued and each session's recovery decision is recorded.
 *
 * Two side-effecting surfaces, both injected so the executor stays pure over interfaces and
 * fully unit-testable without a live orchestrator:
 *
 *  - `mailbox`: the real agent-mailbox store (only `getDelivery` + `appendDelivery` are used).
 *    For each delivery id in `plan.redeliver` the executor re-queues the orphaned work EXACTLY
 *    ONCE. Idempotency is structural: each re-delivery is appended under a DETERMINISTIC,
 *    plan-scoped id derived from `plan.fingerprint` + the original delivery id, with pinned
 *    `createdAt`/`sequence`, so re-applying the same plan resolves to the same delivery the
 *    mailbox store already holds — it is recognised as `already_redelivered`, never duplicated.
 *
 *  - `sessions`: a narrow recovery-transition port. The executor reflects each session's
 *    resume/restart/needs-input/terminal decision through `applyRecoveryTransition`. The full
 *    interactive-worker-session status is DERIVED from metrics elsewhere and the plan does not
 *    carry the session object, so this port records the lossless recovery DECISION rather than
 *    forcing it onto the 4-value session-status enum.
 *
 * The result is a fingerprinted `omega-worker-recovery-execution/v0` artifact: deterministic
 * counts (redelivered / restarted / resumed / needs-input / terminal / skipped) plus sorted
 * per-item outcomes, so the same plan + stores always produce the same receipt.
 */
export const OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL = "omega-worker-recovery-execution/v0" as const;

/** Mailbox surface the executor needs: read an original delivery + append its re-delivery. */
export interface OmegaWorkerRecoveryMailboxPort {
  getDelivery(id: string): Promise<AgentMailboxDelivery | undefined>;
  appendDelivery(input: CreateAgentMailboxDeliveryInput | AgentMailboxDelivery): Promise<AgentMailboxDelivery>;
}

/** A recovery transition recorded for one session. */
export interface OmegaWorkerRecoveryTransition {
  readonly sessionId: string;
  readonly workerId?: string;
  readonly decision: OmegaWorkerRecoveryDecision;
  readonly planId: string;
  readonly at: string;
}

/**
 * Narrow session port: reflects a session's recovery decision durably. Returns `true` if the
 * transition was newly applied, `false` if it had already been applied (idempotent re-apply).
 */
export interface OmegaWorkerRecoverySessionPort {
  applyRecoveryTransition(transition: OmegaWorkerRecoveryTransition): Promise<boolean>;
}

export interface OmegaWorkerRecoverySessionStorePayload {
  readonly version: 1;
  /** Recorded transition keys (`planId::sessionId::decision`), the executor's idempotency contract. */
  readonly keys: readonly string[];
  readonly transitions: readonly OmegaWorkerRecoveryTransition[];
}

/** In-memory recovery-transition store, useful for embedded servers and tests. */
export class InMemoryOmegaWorkerRecoverySessionStore implements OmegaWorkerRecoverySessionPort {
  private readonly keys = new Set<string>();
  private readonly transitions: OmegaWorkerRecoveryTransition[] = [];

  constructor(transitions: readonly OmegaWorkerRecoveryTransition[] = []) {
    for (const transition of transitions) {
      const normalized = normalizeOmegaWorkerRecoveryTransition(transition);
      const key = omegaWorkerRecoveryTransitionKey(normalized);
      if (this.keys.has(key)) {
        continue;
      }
      this.keys.add(key);
      this.transitions.push(normalized);
    }
  }

  async applyRecoveryTransition(transition: OmegaWorkerRecoveryTransition): Promise<boolean> {
    const normalized = normalizeOmegaWorkerRecoveryTransition(transition);
    const key = omegaWorkerRecoveryTransitionKey(normalized);
    if (this.keys.has(key)) {
      return false;
    }
    this.keys.add(key);
    this.transitions.push(normalized);
    return true;
  }

  async listTransitions(): Promise<readonly OmegaWorkerRecoveryTransition[]> {
    return [...this.transitions];
  }
}

/**
 * Durable, file-backed recovery-transition store. It records each session's recovery decision
 * exactly once for a given (`planId`, `sessionId`, `decision`) tuple, so re-applying a persisted
 * plan after an orchestrator restart does not re-record the same transition.
 */
export class FileOmegaWorkerRecoverySessionStore implements OmegaWorkerRecoverySessionPort {
  constructor(private readonly filePath: string) {}

  async applyRecoveryTransition(transition: OmegaWorkerRecoveryTransition): Promise<boolean> {
    return withFileStoreLock(this.filePath, "worker recovery session store", async () => {
      const payload = await this.readUnlocked();
      const normalized = normalizeOmegaWorkerRecoveryTransition(transition);
      const key = omegaWorkerRecoveryTransitionKey(normalized);
      if (payload.keys.includes(key)) {
        return false;
      }
      await this.writeUnlocked({
        version: 1,
        keys: [...payload.keys, key],
        transitions: [...payload.transitions, normalized]
      });
      return true;
    });
  }

  async listTransitions(): Promise<readonly OmegaWorkerRecoveryTransition[]> {
    return withFileStoreLock(this.filePath, "worker recovery session store", async () => {
      return (await this.readUnlocked()).transitions;
    });
  }

  private async readUnlocked(): Promise<OmegaWorkerRecoverySessionStorePayload> {
    try {
      const parsed = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      if (isJsonObject(parsed)) {
        const transitions: OmegaWorkerRecoveryTransition[] = [];
        if (Array.isArray(parsed.transitions)) {
          for (const item of parsed.transitions) {
            if (isOmegaWorkerRecoveryTransition(item)) {
              transitions.push(normalizeOmegaWorkerRecoveryTransition(item));
            }
          }
        }
        const keys = uniqueStrings([
          ...(Array.isArray(parsed.keys) ? parsed.keys.filter((item): item is string => typeof item === "string") : []),
          ...transitions.map(omegaWorkerRecoveryTransitionKey)
        ]);
        return { version: 1, keys, transitions };
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return { version: 1, keys: [], transitions: [] };
  }

  private async writeUnlocked(payload: OmegaWorkerRecoverySessionStorePayload): Promise<void> {
    const resolvedPath = path.resolve(this.filePath);
    await mkdir(path.dirname(resolvedPath), { recursive: true });
    const tmpPath = `${resolvedPath}.${process.pid}.${createId("worker_recovery_session_store_tmp")}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, resolvedPath);
  }
}

export interface OmegaWorkerRecoveryExecutionDeps {
  readonly mailbox: OmegaWorkerRecoveryMailboxPort;
  readonly sessions: OmegaWorkerRecoverySessionPort;
  /** Execution "now"; defaults to `plan.at` for determinism. */
  readonly now?: string;
}

export type OmegaWorkerRecoveryRedeliveryOutcome = "redelivered" | "already_redelivered" | "missing";

export interface OmegaWorkerRecoveryRedeliveryRecord {
  readonly deliveryId: string;
  readonly outcome: OmegaWorkerRecoveryRedeliveryOutcome;
  /** Deterministic plan-scoped id of the re-delivery (absent when the original was `missing`). */
  readonly redeliveryId?: string;
  readonly reason: string;
}

export interface OmegaWorkerRecoverySessionOutcomeRecord {
  readonly sessionId: string;
  readonly workerId?: string;
  readonly decision: OmegaWorkerRecoveryDecision;
  /** `true` if newly applied, `false` if the transition was already present. */
  readonly applied: boolean;
}

export interface OmegaWorkerRecoveryExecutionCounts {
  readonly resumed: number;
  readonly restarted: number;
  readonly needsInput: number;
  readonly terminal: number;
  /** Sessions whose transition was newly applied this run (subset of the above). */
  readonly transitionsApplied: number;
  /** Deliveries re-queued for the first time this run. */
  readonly redelivered: number;
  /** Deliveries already re-delivered by a prior apply of this plan (idempotent skips). */
  readonly alreadyRedelivered: number;
  /** Re-deliver targets whose original delivery was not found in the mailbox. */
  readonly missing: number;
}

export interface OmegaWorkerRecoveryExecution {
  readonly protocol: typeof OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL;
  readonly executionId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly planId: string;
  readonly planFingerprint: string;
  readonly counts: OmegaWorkerRecoveryExecutionCounts;
  readonly redeliveries: readonly OmegaWorkerRecoveryRedeliveryRecord[];
  readonly sessionOutcomes: readonly OmegaWorkerRecoverySessionOutcomeRecord[];
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ApplyOmegaWorkerRecoveryPlanOptions {
  readonly executionId?: string;
  readonly metadata?: JsonObject;
}

/**
 * Apply a recovery plan against the durable stores. Re-delivers each orphaned delivery in
 * `plan.redeliver` exactly once (idempotent under re-apply of the same plan), records every
 * session's recovery decision through the session port, and returns a deterministic
 * `omega-worker-recovery-execution/v0` receipt.
 */
export async function applyOmegaWorkerRecoveryPlan(
  plan: OmegaWorkerRecoveryPlan,
  deps: OmegaWorkerRecoveryExecutionDeps,
  options: ApplyOmegaWorkerRecoveryPlanOptions = {}
): Promise<OmegaWorkerRecoveryExecution> {
  const at = optionalText(deps.now) ?? plan.at ?? nowIso();

  // --- Re-deliver the orphaned in-flight work, exactly once per plan application. ---
  const redeliveries: OmegaWorkerRecoveryRedeliveryRecord[] = [];
  for (const deliveryId of [...plan.redeliver].sort()) {
    const original = await deps.mailbox.getDelivery(deliveryId);
    if (original === undefined) {
      redeliveries.push(
        cleanObject<OmegaWorkerRecoveryRedeliveryRecord>({
          deliveryId,
          outcome: "missing",
          reason: `original delivery ${deliveryId} not found in mailbox; nothing to re-deliver`
        })
      );
      continue;
    }
    const redeliveryId = recoveryRedeliveryId(plan.fingerprint, original.id);
    const existingById = await deps.mailbox.getDelivery(redeliveryId);
    const listDeliveries = (deps.mailbox as { listDeliveries?: (filter?: { readonly sessionId?: string }) => Promise<readonly AgentMailboxDelivery[]> }).listDeliveries;
    const existing = existingById ?? (typeof listDeliveries === "function"
      ? (await listDeliveries.call(deps.mailbox, { sessionId: original.sessionId })).find(
        (candidate) =>
          candidate.parentDeliveryId === original.id &&
          isJsonObject(candidate.metadata) &&
          candidate.metadata.recoveryRedeliveredFrom === original.id
      )
      : undefined);
    if (existing !== undefined) {
      redeliveries.push(
        cleanObject<OmegaWorkerRecoveryRedeliveryRecord>({
          deliveryId,
          outcome: "already_redelivered",
          redeliveryId: existing.id,
          reason: `re-delivery ${existing.id} already present; plan re-applied without duplication`
        })
      );
      continue;
    }
    // Deterministic re-delivery: pinned id + createdAt + sequence so re-applying the same plan
    // recomputes the identical delivery (the mailbox store returns the existing one, never a dup).
    const created = await deps.mailbox.appendDelivery(
      cleanObject<CreateAgentMailboxDeliveryInput>({
        id: redeliveryId,
        sessionId: original.sessionId,
        sequence: original.sequence,
        status: "queued",
        message: original.message,
        createdAt: at,
        updatedAt: at,
        parentDeliveryId: original.id,
        threadId: original.threadId,
        requiresAck: original.requiresAck,
        expectedResponseBy: original.expectedResponseBy,
        metadata: mergeMetadata(original.metadata, {
          recoveryPlanId: plan.planId,
          recoveryRedeliveredFrom: original.id
        })
      })
    );
    redeliveries.push(
      cleanObject<OmegaWorkerRecoveryRedeliveryRecord>({
        deliveryId,
        outcome: created.id === redeliveryId && created.parentDeliveryId === original.id ? "redelivered" : "already_redelivered",
        redeliveryId: created.id,
        reason: `re-delivered orphaned work of ${original.id} as ${created.id}`
      })
    );
  }

  // --- Reflect every session's recovery decision through the session port. ---
  const sessionOutcomes: OmegaWorkerRecoverySessionOutcomeRecord[] = [];
  for (const record of [...plan.decisions].sort((a, b) => compareStrings(a.sessionId, b.sessionId))) {
    const applied = await deps.sessions.applyRecoveryTransition(
      cleanObject<OmegaWorkerRecoveryTransition>({
        sessionId: record.sessionId,
        ...(record.workerId !== undefined ? { workerId: record.workerId } : {}),
        decision: record.decision,
        planId: plan.planId,
        at
      })
    );
    sessionOutcomes.push(
      cleanObject<OmegaWorkerRecoverySessionOutcomeRecord>({
        sessionId: record.sessionId,
        ...(record.workerId !== undefined ? { workerId: record.workerId } : {}),
        decision: record.decision,
        applied
      })
    );
  }

  const counts: OmegaWorkerRecoveryExecutionCounts = {
    resumed: countDecision(sessionOutcomes, "resume"),
    restarted: countDecision(sessionOutcomes, "restart"),
    needsInput: countDecision(sessionOutcomes, "needs_input"),
    terminal: countDecision(sessionOutcomes, "terminal"),
    transitionsApplied: sessionOutcomes.filter((outcome) => outcome.applied).length,
    redelivered: redeliveries.filter((record) => record.outcome === "redelivered").length,
    alreadyRedelivered: redeliveries.filter((record) => record.outcome === "already_redelivered").length,
    missing: redeliveries.filter((record) => record.outcome === "missing").length
  };

  const reasons: string[] = [
    `applied recovery plan ${plan.planId}: ${counts.resumed} resumed, ${counts.restarted} restarted, ${counts.needsInput} needs-input, ${counts.terminal} terminal`
  ];
  if (counts.redelivered + counts.alreadyRedelivered + counts.missing > 0) {
    reasons.push(
      `${counts.redelivered} re-delivered, ${counts.alreadyRedelivered} already re-delivered, ${counts.missing} missing`
    );
  }

  const sortedRedeliveries = [...redeliveries].sort((a, b) => compareStrings(a.deliveryId, b.deliveryId));
  const shape = cleanObject({
    protocol: OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL,
    planId: plan.planId,
    planFingerprint: plan.fingerprint,
    counts,
    redeliveries: sortedRedeliveries,
    sessionOutcomes,
    reasons,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaWorkerRecoveryExecution>({
    ...(shape as JsonObject),
    executionId: optionalText(options.executionId) ?? `worker-recovery-exec-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at
  });
}

export function omegaWorkerRecoveryExecutionToJson(execution: OmegaWorkerRecoveryExecution): JsonObject {
  return cleanObject(execution);
}

export function summarizeOmegaWorkerRecoveryExecution(execution: OmegaWorkerRecoveryExecution): JsonObject {
  return cleanObject({
    protocol: execution.protocol,
    executionId: execution.executionId,
    planId: execution.planId,
    counts: execution.counts
  });
}

export function isOmegaWorkerRecoveryExecution(value: unknown): value is OmegaWorkerRecoveryExecution {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.planId === "string" &&
    isJsonObject(value.counts)
  );
}

export function parseOmegaWorkerRecoveryExecution(value: unknown): OmegaWorkerRecoveryExecution {
  if (!isOmegaWorkerRecoveryExecution(value)) {
    throw new Error("Value is not a valid omega-worker-recovery-execution/v0 artifact.");
  }
  return value;
}

/** Deterministic, plan-scoped id for the re-delivery of an orphaned delivery. */
export function recoveryRedeliveryId(planFingerprint: string, originalDeliveryId: string): string {
  const digest = stableFingerprint([planFingerprint, originalDeliveryId] as JsonValue);
  return `ambd-rcv-${digest.slice(0, 24)}`;
}

export function omegaWorkerRecoveryTransitionKey(transition: OmegaWorkerRecoveryTransition): string {
  return `${transition.planId}::${transition.sessionId}::${transition.decision}`;
}

function normalizeOmegaWorkerRecoveryTransition(transition: OmegaWorkerRecoveryTransition): OmegaWorkerRecoveryTransition {
  return cleanObject<OmegaWorkerRecoveryTransition>({
    sessionId: transition.sessionId,
    ...(transition.workerId !== undefined ? { workerId: transition.workerId } : {}),
    decision: transition.decision,
    planId: transition.planId,
    at: transition.at
  });
}

function isOmegaWorkerRecoveryTransition(value: unknown): value is OmegaWorkerRecoveryTransition {
  return (
    isJsonObject(value) &&
    typeof value.sessionId === "string" &&
    (value.workerId === undefined || typeof value.workerId === "string") &&
    isOmegaWorkerRecoveryDecision(value.decision) &&
    typeof value.planId === "string" &&
    typeof value.at === "string"
  );
}

function isOmegaWorkerRecoveryDecision(value: unknown): value is OmegaWorkerRecoveryDecision {
  return value === "resume" || value === "restart" || value === "needs_input" || value === "terminal";
}

function countDecision(
  outcomes: readonly OmegaWorkerRecoverySessionOutcomeRecord[],
  decision: OmegaWorkerRecoveryDecision
): number {
  return outcomes.filter((outcome) => outcome.decision === decision).length;
}

function mergeMetadata(base: JsonObject | undefined, next: JsonObject | undefined): JsonObject | undefined {
  if (base === undefined && next === undefined) {
    return undefined;
  }
  return cleanObject({ ...(base ?? {}), ...(next ?? {}) }) as JsonObject;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
