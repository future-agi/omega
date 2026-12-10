/**
 * specialist-admission.ts — Phase 9D: persist a spawned SPECIALIST as a REUSABLE specialist ONLY after
 * proof, and retire stale/harmful ones append-only.
 *
 * A "specialist" is a society member spawned for a BOUNDED DUTY: `society-tree.ts` reactively decides
 * `add-specialist` (an uncovered capability / a recurring failure class), and the `SocietyScheduler`
 * `spawn`s a roster member with a `role`. That roster is ephemeral — nothing turns a specialist that
 * actually discharged its duty into a durable, reusable one. Phase 9D closes that: the specialist's
 * bounded-duty output is EVALUATED through the reality kernel (its declared duty checks are executed →
 * ONE honest strong/execution receipt), the ONE promotion kernel decides (subject kind `agent`), and the
 * specialist is registered as reusable ONLY on a receipt-backed promote — never on spawn alone.
 *
 * No typed persisted-specialist record exists in core (specialists live as ephemeral society roster
 * members), so this defines a minimal versioned {@link SpecialistRecord}. Everything else is REUSED and
 * mirrors `organ-admission.ts` / `skill-trajectory-pipeline.ts` / `forge-governed-admission.ts`: executed
 * checks through the `ExecutePort` surface, ONE `GroundTruthReceipt`, `decidePromotion`, durable ledger,
 * register-on-promote. Retirement (9D.5) uses the promotion kernel's ROLLBACK path (`decideRollback`) so a
 * retirement SUPERSEDES the admission with a new ledgered decision rather than mutating history, and the
 * registry marks the entry retired without editing the admitted record.
 */

import type { ExecutePort } from "./executed-reality-gate.js";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  promotionDecisionAllowsPromotion,
  type GroundTruthCheckInput,
  type GroundTruthContract,
  type GroundTruthReceipt,
  type PromotionDecision
} from "./harness-os-contracts.js";
import { decidePromotion, decideRollback, type PromotionAntiTheaterPolicy } from "./harness-os-promotion-kernel.js";
import type { PromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import type { JsonObject } from "./types.js";
import { assertSpecialistAdmissionActive, awaitSpecialistAdmission } from "./specialist-admission-cancellation.js";

export const OMEGA_SPECIALIST_RECORD_PROTOCOL = "omega-specialist-record/v0" as const;

/** The stable verifier identity of the specialist duty-eval harness. Never a producing agent, by construction. */
export const SPECIALIST_DUTY_VERIFIER_ID = "omega-specialist-duty-eval";

/** The only oracle kind the default specialist contract admits: fresh execution of the duty checks. */
export const SPECIALIST_ADMISSION_ALLOWED_ORACLE_KINDS = ["execution"] as const;

// ---------------------------------------------------------------------------
// SpecialistRecord — the versioned admission artifact (no pre-existing core type to bind to)
// ---------------------------------------------------------------------------

/** One deterministic, executable acceptance check for a specialist's bounded duty. Exit 0 ⇔ discharged. */
export interface SpecialistDutyCheck {
  readonly id: string;
  /** The verification command run via the injected `ExecutePort` (an acceptance test for the duty). */
  readonly command: string;
  readonly description?: string;
  readonly timeoutMs?: number;
}

/** Spawn lineage — where this specialist came from (society-tree `add-specialist` provenance). */
export interface SpecialistLineage {
  /** The agent/member that spawned it (parent in the society lineage). */
  readonly parentAgentId?: string;
  /** The society it belongs to. */
  readonly societyId?: string;
  /** Why it was spawned (society-tree reason: requisite-variety gap / repeated failure class). */
  readonly spawnReason?: string;
  /** The failure class it models, when spawned reactively to a recurring failure. */
  readonly failClass?: string;
}

/**
 * The reusable-specialist artifact (9D.1/9D.2): its bounded DUTY, its ROLE binding (a `SocietyScheduler`
 * role string), the MEMORY VIEW + TOOL GRANTS it is leased, its spawn LINEAGE, the executable proof of the
 * duty, and evidence refs. Minimal + versioned — bound to the real society-spawn substrate (role/lineage),
 * not a fantasy.
 */
export interface SpecialistRecord {
  readonly protocol?: typeof OMEGA_SPECIALIST_RECORD_PROTOCOL;
  readonly id: string;
  /** The society role this specialist binds to (a `SocietyRosterMemberInput.role`). */
  readonly role: string;
  /** The bounded duty it was spawned for (the capability / failure class it covers). */
  readonly duty: string;
  /** The agent that spawned it — the producer the kernel checks the verifier against. */
  readonly spawnedByAgentId: string;
  /** The memory scope/view it is granted (9D.2) — recorded as its durable lease. */
  readonly memoryView: string;
  /** The tools it is granted (9D.2). */
  readonly toolGrants: readonly string[];
  /** The executable acceptance checks that PROVE the bounded duty was discharged (9D.3 evidence). */
  readonly proofChecks: readonly SpecialistDutyCheck[];
  /** Spawn lineage provenance (9D.1). */
  readonly lineage?: SpecialistLineage;
  /** Pointers to prior proof receipts / trajectories (threaded onto the decision as proofReceiptRefs). */
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Registry (register-on-promote; append-only retirement)
// ---------------------------------------------------------------------------

/** A retirement marker (9D.5) — additive, never edits the admitted record. */
export interface SpecialistRetirement {
  readonly reason: string;
  readonly actor: string;
  readonly at: string;
  /** The id of the superseding kernel rollback decision that reversed the admission. */
  readonly supersedingDecisionId: string;
}

/** A persisted, reusable specialist (its admitted record + admission provenance + optional retirement). */
export interface PersistedSpecialist {
  readonly record: SpecialistRecord;
  readonly admittedAt: string;
  /** The id of the `promote` decision that admitted it (the retirement rollback supersedes this). */
  readonly admissionDecisionId: string;
  /** Present once retired — the admitted record above is NEVER mutated (append-only history). */
  readonly retirement?: SpecialistRetirement;
}

/** The durable set of reusable specialists. A specialist is persisted ONLY on a receipt-backed promote. */
export interface SpecialistRegistry {
  persist(entry: PersistedSpecialist): void;
  get(id: string): PersistedSpecialist | undefined;
  list(): PersistedSpecialist[];
  /** Mark an entry retired WITHOUT mutating its admitted record (append-only). */
  markRetired(id: string, retirement: SpecialistRetirement): void;
}

/** A dependency-free in-memory {@link SpecialistRegistry} (fixtures/tests; a durable one is app-layer). */
export class InMemorySpecialistRegistry implements SpecialistRegistry {
  private readonly byId = new Map<string, PersistedSpecialist>();
  persist(entry: PersistedSpecialist): void {
    this.byId.set(entry.record.id, entry);
  }
  get(id: string): PersistedSpecialist | undefined {
    return this.byId.get(id);
  }
  list(): PersistedSpecialist[] {
    return [...this.byId.values()];
  }
  markRetired(id: string, retirement: SpecialistRetirement): void {
    const entry = this.byId.get(id);
    if (entry === undefined) return;
    // Additive: carry the admitted record + admission provenance UNCHANGED, attach the retirement marker.
    this.byId.set(id, { record: entry.record, admittedAt: entry.admittedAt, admissionDecisionId: entry.admissionDecisionId, retirement });
  }
}

// ---------------------------------------------------------------------------
// Admission (9D.4 — persist only after proof)
// ---------------------------------------------------------------------------

/** The outcome of running one declared duty check. */
export interface SpecialistCheckResult {
  readonly id: string;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly evidence: string;
}

export interface SpecialistAdmissionDeps {
  /** Cancels pending duty checks and prevents ledger/registry writes after cancellation. */
  readonly signal?: AbortSignal;
  readonly ledger: PromotionLedger;
  /** How to EXECUTE the specialist's declared duty checks against reality. */
  readonly execute: ExecutePort;
  /** The registry the reusable specialist is persisted into IFF the kernel promotes. */
  readonly registry: SpecialistRegistry;
  readonly nowIso?: () => string;
  readonly policy?: PromotionAntiTheaterPolicy;
  readonly decidedBy?: string;
  readonly contract?: GroundTruthContract;
}

export interface SpecialistAdmissionResult {
  readonly admitted: boolean;
  readonly reason: string;
  readonly decision?: PromotionDecision;
  readonly receipt?: GroundTruthReceipt;
  readonly checkResults?: readonly SpecialistCheckResult[];
}

const NO_PROOF_RESULT: SpecialistCheckResult = {
  id: "no-duty-proof",
  passed: false,
  exitCode: -1,
  evidence: "specialist declares no executable duty proof — cannot verify the bounded duty (fail-closed)"
};

/**
 * Persist a spawned specialist as reusable ONLY after proof: EXECUTE its declared duty checks, translate
 * the exit-code verdict into ONE honest strong/execution receipt (verifier independent of the spawner),
 * let the ONE promotion kernel decide (subject kind `agent`), record the decision (promote AND refusal)
 * durably, and REGISTER the specialist ONLY on a receipt-backed promote. An unproven / failed duty, or a
 * spec with no proof, resolves to a ledger-recorded refusal with nothing persisted.
 */
export async function admitSpecialist(record: SpecialistRecord, deps: SpecialistAdmissionDeps): Promise<SpecialistAdmissionResult> {
  assertSpecialistAdmissionActive(deps.signal);
  const nowIso = deps.nowIso ?? ((): string => new Date().toISOString());

  const id = (record.id ?? "").trim();
  const role = (record.role ?? "").trim();
  const duty = (record.duty ?? "").trim();
  if (id.length === 0 || role.length === 0 || duty.length === 0) {
    return { admitted: false, reason: "refused: specialist record is missing id / role / duty (fail-closed, not decided)" };
  }
  // The remaining fields are required by the type, but an untyped caller can omit them: refuse, do not throw.
  if (typeof record.spawnedByAgentId !== "string" || typeof record.memoryView !== "string" || !Array.isArray(record.toolGrants)) {
    return { admitted: false, reason: "refused: specialist record is missing spawnedByAgentId / memoryView / toolGrants (fail-closed, not decided)" };
  }

  // 9D.3 — EVALUATE the bounded-duty output through the reality kernel surface (executed checks). No proof ⇒
  // one failed synthetic check so the kernel refuses with a durable receipt (never a silent unproven persist).
  const checks = record.proofChecks ?? [];
  const results = checks.length > 0 ? await runDutyChecks(checks, deps.execute, deps.signal) : [NO_PROOF_RESULT];

  const receipt = buildDutyReceipt(record, id, results, nowIso());
  const contract = deps.contract ?? defaultSpecialistContract();
  const producerId = record.spawnedByAgentId.trim();
  const evidenceRefs = (record.evidenceRefs ?? []).filter((r) => typeof r === "string" && r.trim().length > 0);

  const proposedDecision = decidePromotion({
      subject: {
        kind: "agent",
        id,
        metadata: {
          role,
          duty,
          memoryView: record.memoryView,
          toolGrants: [...record.toolGrants],
          protocol: record.protocol ?? OMEGA_SPECIALIST_RECORD_PROTOCOL,
          ...(record.lineage !== undefined ? { lineage: lineageMetadata(record.lineage) } : {})
        }
      },
      ...(producerId.length > 0 ? { producer: { id: producerId, kind: "agent" as const } } : {}),
      receipts: [receipt],
      contract,
      policy: deps.policy ?? {},
      decidedBy: deps.decidedBy ?? "omega-specialist-admission",
      now: nowIso,
      ...(evidenceRefs.length > 0 ? { proofReceiptRefs: evidenceRefs } : {})
    });
  assertSpecialistAdmissionActive(deps.signal);
  const decision = deps.ledger.record(proposedDecision);

  if (!promotionDecisionAllowsPromotion(decision)) {
    return { admitted: false, reason: `refused: ${decision.reason}`, decision, receipt, checkResults: results };
  }

  const admittedAt = nowIso();
  assertSpecialistAdmissionActive(deps.signal);
  // Stored under the trimmed id the decision was made for, so a lookup or retirement by that id finds it.
  deps.registry.persist({ record: record.id === id ? record : { ...record, id }, admittedAt, admissionDecisionId: decision.id });
  const passed = results.filter((r) => r.passed).length;
  return {
    admitted: true,
    reason: `admitted: ${passed}/${results.length} duty checks passed — receipt-backed promote recorded, specialist persisted as reusable`,
    decision,
    receipt,
    checkResults: results
  };
}

// ---------------------------------------------------------------------------
// Retirement (9D.5 — append-only, via the promotion rollback path)
// ---------------------------------------------------------------------------

export interface SpecialistRetirementDeps {
  readonly ledger: PromotionLedger;
  readonly registry: SpecialistRegistry;
  readonly nowIso?: () => string;
}

export interface RetireSpecialistResult {
  readonly retired: boolean;
  readonly reason: string;
  /** The superseding kernel rollback decision (a new ledgered decision reversing the admission). */
  readonly decision?: PromotionDecision;
}

/**
 * Retire a persisted specialist (9D.5) append-only: mint a superseding kernel ROLLBACK decision
 * (`decideRollback`) that reverses the admission decision — recorded as a NEW ledger entry, not an edit —
 * and mark the registry entry retired WITHOUT mutating its admitted record. Fail-safe: an unknown or
 * already-retired specialist is a no-op refusal (never a silent second rollback).
 */
export async function retireSpecialist(
  id: string,
  input: { readonly reason: string; readonly actor: string },
  deps: SpecialistRetirementDeps
): Promise<RetireSpecialistResult> {
  const nowIso = deps.nowIso ?? ((): string => new Date().toISOString());
  const entry = deps.registry.get(id);
  if (entry === undefined) {
    return { retired: false, reason: `refused: no persisted specialist '${id}'` };
  }
  if (entry.retirement !== undefined) {
    return { retired: false, reason: `refused: specialist '${id}' is already retired` };
  }
  const decision = deps.ledger.record(
    decideRollback({
      subject: { kind: "agent", id, metadata: { role: entry.record.role, duty: entry.record.duty } },
      rolledBackDecisionId: entry.admissionDecisionId,
      reason: input.reason,
      actor: input.actor,
      now: nowIso
    })
  );
  deps.registry.markRetired(id, { reason: input.reason, actor: input.actor, at: nowIso(), supersedingDecisionId: decision.id });
  return { retired: true, reason: `retired: ${input.reason} (by ${input.actor})`, decision };
}

// ---------------------------------------------------------------------------
// Internal helpers (pure / execution)
// ---------------------------------------------------------------------------

async function runDutyChecks(checks: readonly SpecialistDutyCheck[], execute: ExecutePort, signal?: AbortSignal): Promise<SpecialistCheckResult[]> {
  const results: SpecialistCheckResult[] = [];
  for (const check of checks) {
    try {
      const r = await awaitSpecialistAdmission(signal, () => execute(check.command, check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : undefined));
      assertSpecialistAdmissionActive(signal);
      const passed = r.exitCode === 0 && r.timedOut !== true;
      results.push({
        id: check.id,
        passed,
        exitCode: r.exitCode,
        evidence: passed
          ? `duty check '${check.id}' passed (exit 0)`
          : `duty check '${check.id}' failed (exit ${r.exitCode}${r.timedOut ? ", timed out" : ""})`
      });
    } catch (err) {
      assertSpecialistAdmissionActive(signal);
      results.push({
        id: check.id,
        passed: false,
        exitCode: -1,
        evidence: `duty check '${check.id}' execution errored (fail-closed): ${err instanceof Error ? err.message : String(err)}`
      });
    }
  }
  return results;
}

function buildDutyReceipt(
  record: SpecialistRecord,
  id: string,
  results: readonly SpecialistCheckResult[],
  generatedAt: string
): GroundTruthReceipt {
  const checks: GroundTruthCheckInput[] = results.map((r) => ({
    id: `duty:${r.id}`,
    status: r.passed ? "passed" : "failed",
    assertions: [r.evidence],
    oracleKind: "execution",
    trustTier: "strong",
    summary: r.passed ? "specialist duty check passed" : "specialist duty check failed",
    metadata: { exitCode: r.exitCode }
  }));
  const allPassed = results.length > 0 && results.every((r) => r.passed);
  checks.push({
    id: "duty-summary",
    status: allPassed ? "passed" : "failed",
    assertions: [`duty checks ${results.filter((r) => r.passed).length}/${results.length} passed`],
    oracleKind: "execution",
    trustTier: "strong",
    summary: allPassed
      ? "all declared duty checks passed — the bounded duty was discharged"
      : "specialist admission failed — the bounded duty was not proven (fail-closed)",
    metadata: { total: results.length, passed: results.filter((r) => r.passed).length }
  });
  return createGroundTruthReceipt({
    generatedAt,
    subject: { kind: "agent", id, ref: record.role },
    verifier: {
      id: SPECIALIST_DUTY_VERIFIER_ID,
      kind: "execution",
      trustTier: "strong",
      independent: true,
      version: "harness-os-specialist-admission/v0"
    },
    checks,
    metadata: { measurement: "specialist-duty-checks", duty: record.duty, checkCount: results.length }
  });
}

function defaultSpecialistContract(): GroundTruthContract {
  return createGroundTruthContract({
    subjectKind: "agent",
    requiredTrustTier: "strong",
    allowedOracleKinds: SPECIALIST_ADMISSION_ALLOWED_ORACLE_KINDS
  });
}

function lineageMetadata(lineage: SpecialistLineage): JsonObject {
  return {
    ...(lineage.parentAgentId !== undefined ? { parentAgentId: lineage.parentAgentId } : {}),
    ...(lineage.societyId !== undefined ? { societyId: lineage.societyId } : {}),
    ...(lineage.spawnReason !== undefined ? { spawnReason: lineage.spawnReason } : {}),
    ...(lineage.failClass !== undefined ? { failClass: lineage.failClass } : {})
  };
}
