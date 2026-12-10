import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { OmegaInteractiveWorkerSession, OmegaInteractiveWorkerSessionStatus } from "./delegated-work.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-worker-recovery-plan/v0` is the product-neutral crash-recovery primitive for the
 * delegated-worker fabric: given the LAST DURABLE worker-session state after an orchestrator
 * restart, it produces a deterministic reattach plan so in-flight work is neither lost nor
 * double-executed.
 *
 * The supervisor that tracks live workers is process-local — when the orchestrator process
 * dies, that in-memory supervision is gone, but the durable interactive-worker-session
 * snapshots (status + last activity + in-flight delivery refs) survive. This primitive reads
 * those snapshots and classifies each worker: RESUME (recent, reattach), RESTART (active but
 * stale → presumed orphaned, its in-flight deliveries must be re-delivered to a fresh worker),
 * NEEDS_INPUT (was blocked awaiting a question/approval), or TERMINAL (already failed). The
 * result is the recovery path an enterprise operator (or an automated reconciler) executes.
 *
 * Pure + deterministic: a function of the session snapshots + a staleness threshold + the
 * recovery timestamp, fully unit-testable without a live orchestrator.
 */
export const OMEGA_WORKER_RECOVERY_PLAN_PROTOCOL = "omega-worker-recovery-plan/v0" as const;

/** Default: an active/ready worker idle longer than this (ms) is presumed orphaned. 5 minutes. */
export const OMEGA_WORKER_RECOVERY_DEFAULT_STALE_AFTER_MS = 300_000;

export type OmegaWorkerRecoveryDecision = "resume" | "restart" | "needs_input" | "terminal";

export type OmegaWorkerRecoveryStatus = "ready" | "degraded" | "blocked";

/** Minimal durable snapshot of a worker session needed to plan recovery. */
export interface OmegaRecoverableWorkerSession {
  readonly id: string;
  readonly workerId?: string;
  readonly status: OmegaInteractiveWorkerSessionStatus;
  /** ISO timestamp of the session's last recorded activity. */
  readonly lastActivityAt: string;
  /** In-flight delivery ids this session had not completed (re-delivered if orphaned). */
  readonly deliveryRefs?: readonly string[];
}

export interface OmegaWorkerRecoveryDecisionRecord {
  readonly sessionId: string;
  readonly workerId?: string;
  readonly decision: OmegaWorkerRecoveryDecision;
  readonly reason: string;
  readonly idleMs: number;
}

export interface OmegaWorkerRecoveryPlan {
  readonly protocol: typeof OMEGA_WORKER_RECOVERY_PLAN_PROTOCOL;
  readonly planId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly totalSessions: number;
  readonly recoveryStatus: OmegaWorkerRecoveryStatus;
  readonly resume: readonly string[];
  readonly restart: readonly string[];
  readonly needsInput: readonly string[];
  readonly terminal: readonly string[];
  /** Delivery ids that must be re-delivered (in-flight work of orphaned/restart sessions). */
  readonly redeliver: readonly string[];
  readonly byDecision: Record<string, number>;
  readonly decisions: readonly OmegaWorkerRecoveryDecisionRecord[];
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaWorkerRecoveryPlanInput {
  readonly sessions: readonly OmegaRecoverableWorkerSession[];
  /** Recovery "now"; defaults to nowIso(). Pass explicitly for deterministic records. */
  readonly at?: string;
  readonly staleAfterMs?: number;
  readonly planId?: string;
  readonly metadata?: JsonObject;
}

/**
 * Plan recovery from durable worker-session snapshots. Per session:
 * failed → terminal; blocked → needs_input; active/ready & idle>staleAfterMs → restart
 * (orphaned, re-deliver its in-flight work); active/ready & recent → resume. An unreadable last activity
 * counts as orphaned (restart), and an unreadable `at` throws a RangeError.
 */
export function createOmegaWorkerRecoveryPlan(input: CreateOmegaWorkerRecoveryPlanInput): OmegaWorkerRecoveryPlan {
  const at = input.at ?? nowIso();
  const nowMs = Date.parse(at);
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`worker recovery plan: at must be an ISO timestamp, got ${JSON.stringify(at)}`);
  }
  const staleAfterMs = Math.max(0, input.staleAfterMs ?? OMEGA_WORKER_RECOVERY_DEFAULT_STALE_AFTER_MS);

  // Stable order by session id so the plan is deterministic regardless of input order. Every snapshot decides,
  // also when a store holds several of one session: a newer snapshot need not list the in-flight work an older
  // one recorded, so dropping the older one could lose that work.
  const ordered = [...input.sessions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const resume: string[] = [];
  const restart: string[] = [];
  const needsInput: string[] = [];
  const terminal: string[] = [];
  const redeliver: string[] = [];
  const decisions: OmegaWorkerRecoveryDecisionRecord[] = [];

  for (const session of ordered) {
    const lastMs = Date.parse(session.lastActivityAt);
    const readable = Number.isFinite(lastMs);
    const idleMs = readable ? Math.max(0, nowMs - lastMs) : 0;
    let decision: OmegaWorkerRecoveryDecision;
    let reason: string;

    if (session.status === "failed") {
      decision = "terminal";
      reason = "session already failed; not resumed";
    } else if (session.status === "blocked") {
      decision = "needs_input";
      reason = "session was blocked awaiting input/approval; resume after resolving the blocker";
    } else if (!readable) {
      // A corrupt or half-written snapshot is no evidence the worker is alive: re-deliver rather than reattach.
      decision = "restart";
      reason = `session ${session.status} but its last activity ${JSON.stringify(session.lastActivityAt)} is unreadable; presumed orphaned`;
    } else if (idleMs > staleAfterMs) {
      decision = "restart";
      reason = `session ${session.status} but idle ${idleMs}ms > ${staleAfterMs}ms; presumed orphaned`;
    } else {
      decision = "resume";
      reason = `session ${session.status} and recently active (${idleMs}ms); reattach`;
    }

    if (decision === "resume") resume.push(session.id);
    else if (decision === "restart") {
      restart.push(session.id);
      for (const ref of session.deliveryRefs ?? []) redeliver.push(ref);
    } else if (decision === "needs_input") needsInput.push(session.id);
    else terminal.push(session.id);

    decisions.push(
      cleanObject<OmegaWorkerRecoveryDecisionRecord>({
        sessionId: session.id,
        ...(session.workerId !== undefined ? { workerId: session.workerId } : {}),
        decision,
        reason,
        idleMs
      })
    );
  }

  const uniqueRedeliver = [...new Set(redeliver)].sort();
  const byDecision: Record<string, number> = {
    resume: resume.length,
    restart: restart.length,
    needs_input: needsInput.length,
    terminal: terminal.length
  };

  const recoveryStatus: OmegaWorkerRecoveryStatus =
    ordered.length === 0 || resume.length + restart.length + needsInput.length === 0
      ? "blocked"
      : restart.length > 0 || needsInput.length > 0 || terminal.length > 0
        ? "degraded"
        : "ready";

  const reasons: string[] = [
    `${ordered.length} sessions: ${resume.length} resume, ${restart.length} restart, ${needsInput.length} needs-input, ${terminal.length} terminal`
  ];
  if (uniqueRedeliver.length > 0) reasons.push(`${uniqueRedeliver.length} in-flight deliveries to re-deliver`);

  const shape = cleanObject({
    protocol: OMEGA_WORKER_RECOVERY_PLAN_PROTOCOL,
    totalSessions: ordered.length,
    recoveryStatus,
    resume: [...resume].sort(),
    restart: [...restart].sort(),
    needsInput: [...needsInput].sort(),
    terminal: [...terminal].sort(),
    redeliver: uniqueRedeliver,
    byDecision,
    decisions,
    reasons,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaWorkerRecoveryPlan>({
    ...(shape as JsonObject),
    planId: input.planId ?? `worker-recovery-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at
  });
}

/**
 * Map a durable {@link OmegaInteractiveWorkerSession} snapshot to the minimal recovery input.
 * Last activity is the latest turn timestamp (falling back to `capturedAt`); in-flight delivery
 * refs are the `requiresAck` turns whose acknowledgement is not yet handled/declined — i.e. the
 * work that would be lost if this worker turns out to be orphaned.
 */
export function omegaRecoverableWorkerSessionFromInteractiveSession(
  session: OmegaInteractiveWorkerSession
): OmegaRecoverableWorkerSession {
  // Compared as instants: ISO text with different offsets does not sort by time.
  let lastActivityAt = session.capturedAt;
  for (const turn of session.turns) {
    const turnMs = Date.parse(turn.at);
    const lastMs = Date.parse(lastActivityAt);
    if (Number.isFinite(turnMs) && (!Number.isFinite(lastMs) || turnMs > lastMs)) lastActivityAt = turn.at;
  }
  const deliveryRefs = [
    ...new Set(
      session.turns
        .filter((turn) => turn.requiresAck && turn.acknowledgementStatus !== "handled" && turn.acknowledgementStatus !== "declined")
        .map((turn) => turn.deliveryId)
    )
  ].sort();
  return cleanObject<OmegaRecoverableWorkerSession>({
    id: session.sessionId,
    ...(session.workers[0] !== undefined ? { workerId: session.workers[0].id } : {}),
    status: session.status,
    lastActivityAt,
    ...(deliveryRefs.length > 0 ? { deliveryRefs } : {})
  });
}

/**
 * Producer bridge: plan recovery directly from durable interactive-worker-session snapshots
 * (the real state that survives an orchestrator crash). Consumes the real session primitive.
 */
export function createOmegaWorkerRecoveryPlanFromSessions(
  sessions: readonly OmegaInteractiveWorkerSession[],
  options: Omit<CreateOmegaWorkerRecoveryPlanInput, "sessions"> = {}
): OmegaWorkerRecoveryPlan {
  return createOmegaWorkerRecoveryPlan({
    ...options,
    sessions: sessions.map(omegaRecoverableWorkerSessionFromInteractiveSession)
  });
}

export function omegaWorkerRecoveryPlanToJson(plan: OmegaWorkerRecoveryPlan): JsonObject {
  return cleanObject(plan);
}

export function summarizeOmegaWorkerRecoveryPlan(plan: OmegaWorkerRecoveryPlan): JsonObject {
  return cleanObject({
    protocol: plan.protocol,
    planId: plan.planId,
    recoveryStatus: plan.recoveryStatus,
    totalSessions: plan.totalSessions,
    byDecision: plan.byDecision,
    redeliver: plan.redeliver.length
  });
}

export function isOmegaWorkerRecoveryPlan(value: unknown): value is OmegaWorkerRecoveryPlan {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_WORKER_RECOVERY_PLAN_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.recoveryStatus === "string"
  );
}

export function parseOmegaWorkerRecoveryPlan(value: unknown): OmegaWorkerRecoveryPlan {
  if (!isOmegaWorkerRecoveryPlan(value)) {
    throw new Error("Value is not a valid omega-worker-recovery-plan/v0 artifact.");
  }
  return value;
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
