/**
 * organ-admission.ts — Phase 9C: DETERMINISTIC admission of a forged ORGAN (a larger capability module,
 * bigger than a single tool) through the ONE promotion kernel, with monitoring + retirement obligations.
 *
 * An "organ" is the codebase's unit of governed capability (e.g. the relevance/entropy/efficacy organs,
 * each an `omega-<name>/vN` module). Phase 9C productizes ADMITTING one: an organ declares its own
 * EXECUTABLE CHECKS (its verification commands / tests), those checks are RUN via an injected
 * `ExecutePort`, and only a fully-passing, receipt-backed kernel promote registers the organ. "Deterministic"
 * = the verdict is the organ's own commands' exit codes, not a model opinion.
 *
 * No existing typed organ-admission artifact exists in core (organs are modules + protocol ids + docs, but
 * there is no admission record), so this defines a minimal versioned {@link OrganSpec}. Everything else is
 * REUSED: the executed checks run through the same `ExecutePort` surface the reality/empowerment gates use;
 * the verdict becomes ONE honest strong/execution `GroundTruthReceipt`; the ONE promotion kernel
 * (`decidePromotion`) decides under a strong/execution contract for subject kind `organ` (already in
 * `PromotionSubjectKind`); every decision (promote AND refusal) is durable in the promotion ledger; and the
 * organ's declared monitoring/retirement rules (9C.5) ride along as the decision's Phase 2B.5
 * {@link PromotionObligations}. This mirrors `forge-governed-admission.ts` (tools) and
 * `skill-trajectory-pipeline.ts` (skills): persist/register ONLY on a receipt-backed promote; refusals durable.
 */

import type { ExecutePort } from "./executed-reality-gate.js";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  promotionDecisionAllowsPromotion,
  type GroundTruthCheckInput,
  type GroundTruthContract,
  type GroundTruthReceipt,
  type PromotionDecision,
  type PromotionObligations
} from "./harness-os-contracts.js";
import { decidePromotion, type PromotionAntiTheaterPolicy } from "./harness-os-promotion-kernel.js";
import type { PromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import type { JsonObject } from "./types.js";

export const OMEGA_ORGAN_SPEC_PROTOCOL = "omega-organ-spec/v0" as const;

/** The stable verifier identity of the organ-check harness. Never a producing agent, by construction. */
export const ORGAN_CHECK_VERIFIER_ID = "omega-organ-admission-checks";

/** The only oracle kind the default organ contract admits: fresh execution of the organ's own checks. */
export const ORGAN_ADMISSION_ALLOWED_ORACLE_KINDS = ["execution"] as const;

// ---------------------------------------------------------------------------
// OrganSpec — the versioned admission artifact (no pre-existing core type to bind to)
// ---------------------------------------------------------------------------

/** One deterministic, executable verification check declared by an organ. Exit 0 ⇔ the check passes. */
export interface OrganCheck {
  readonly id: string;
  /** The verification command run via the injected `ExecutePort` (a test invocation, a probe script). */
  readonly command: string;
  readonly description?: string;
  /** Per-check execution timeout forwarded to the `ExecutePort`. */
  readonly timeoutMs?: number;
}

/** A post-promotion monitoring rule (9C.5) — attached to the decision as a 2B.5 obligation. */
export interface OrganMonitoringRule {
  /** The signal/metric to watch after the organ is promoted (e.g. an error-rate id). */
  readonly signal: string;
  /** How long the watch window lasts, in milliseconds (> 0). */
  readonly windowMs: number;
}

/**
 * The admissible organ artifact (9C.2): what the organ IS (spec), WHERE its code lives (implementation
 * ref), and HOW to verify it deterministically (its own executable checks). Minimal + versioned.
 */
export interface OrganSpec {
  readonly protocol?: typeof OMEGA_ORGAN_SPEC_PROTOCOL;
  readonly name: string;
  readonly version: string;
  /** What the organ does — the capability module it provides. */
  readonly description: string;
  /** The repeated workflow/capability gap it fills (9C.1). */
  readonly capability: string;
  /** Reference to the organ's implementation — a module path / artifact id (WHERE the code lives, 9C.3). */
  readonly implementationRef: string;
  /** The organ's OWN declared executable checks (9C.3 tests) — deterministic pass/fail via exit code. */
  readonly checks: readonly OrganCheck[];
  /** The agent/author that produced the organ — the producer the kernel checks the verifier against. */
  readonly producedByAgentId: string;
  /** Monitoring rule attached as a post-promotion obligation on the decision (9C.5). */
  readonly monitoring?: OrganMonitoringRule;
  /** Retirement/rollback pointer attached as an obligation (9C.5) — how to reverse/retire the organ. */
  readonly retirementRef?: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Registry (register-on-promote)
// ---------------------------------------------------------------------------

/** The live set of admitted organs. An organ is registered ONLY on a receipt-backed kernel promote. */
export interface OrganRegistry {
  register(spec: OrganSpec): void;
  get(name: string): OrganSpec | undefined;
  list(): OrganSpec[];
}

/** A dependency-free in-memory {@link OrganRegistry} (fixtures/tests; a durable one is app-layer). */
export class InMemoryOrganRegistry implements OrganRegistry {
  private readonly byName = new Map<string, OrganSpec>();
  register(spec: OrganSpec): void {
    this.byName.set(spec.name, spec);
  }
  get(name: string): OrganSpec | undefined {
    return this.byName.get(name);
  }
  list(): OrganSpec[] {
    return [...this.byName.values()];
  }
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

/** The outcome of running one declared organ check. */
export interface OrganCheckResult {
  readonly id: string;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly evidence: string;
}

/** Dependencies for organ admission. */
export interface OrganAdmissionDeps {
  /** The durable promotion ledger. EVERY decision — promote AND refusal — is recorded here. */
  readonly ledger: PromotionLedger;
  /** How to EXECUTE the organ's declared checks against reality (container/shell/sandbox). */
  readonly execute: ExecutePort;
  /** The live organ registry the organ is registered into IFF the kernel promotes. */
  readonly registry: OrganRegistry;
  /** Injected ISO clock for deterministic receipts/decisions. Defaults to wall time. */
  readonly nowIso?: () => string;
  /** Anti-theater policy knobs forwarded to `decidePromotion`. Strict by default. */
  readonly policy?: PromotionAntiTheaterPolicy;
  /** Decider identity recorded on the decision. Defaults to a stable harness id. */
  readonly decidedBy?: string;
  /** Governing contract override. Absent ⇒ the default organ contract (strong, execution-only, kind `organ`). */
  readonly contract?: GroundTruthContract;
}

/** What one organ admission attempt produced — decision + evidence, promote or refuse. */
export interface OrganAdmissionResult {
  readonly admitted: boolean;
  readonly reason: string;
  /** The kernel's decision (also durably ledgered). Absent only when the spec was structurally invalid. */
  readonly decision?: PromotionDecision;
  /** The honest execution receipt the decision rested on. */
  readonly receipt?: GroundTruthReceipt;
  /** Per-check execution outcomes. */
  readonly checkResults?: readonly OrganCheckResult[];
}

/** The synthetic result for an organ that declares no executable checks — nothing to verify ⇒ fail-closed. */
const NO_CHECKS_RESULT: OrganCheckResult = {
  id: "no-executable-checks",
  passed: false,
  exitCode: -1,
  evidence: "organ declares no executable checks — cannot verify deterministically (fail-closed)"
};

/**
 * Deterministically admit an organ: EXECUTE its declared checks, translate the exit-code verdict into ONE
 * honest strong/execution receipt, let the ONE promotion kernel decide (kind `organ`) under a strong
 * contract, record the decision (promote AND refusal) durably, attach the organ's monitoring/retirement
 * rules as 2B.5 obligations, and REGISTER the organ ONLY on a receipt-backed promote. Any failing/erroring
 * check, or a spec with no checks, resolves to a ledger-recorded refusal with the organ NOT registered.
 */
export async function admitOrgan(spec: OrganSpec, deps: OrganAdmissionDeps): Promise<OrganAdmissionResult> {
  const nowIso = deps.nowIso ?? ((): string => new Date().toISOString());

  // Structural validation (fail-closed BEFORE the kernel — a spec we cannot even identify is never decided).
  const name = (spec.name ?? "").trim();
  const version = (spec.version ?? "").trim();
  const implementationRef = (spec.implementationRef ?? "").trim();
  if (name.length === 0 || version.length === 0 || implementationRef.length === 0) {
    return {
      admitted: false,
      reason: "refused: organ spec is missing name / version / implementationRef (fail-closed, not decided)"
    };
  }

  // 9C.3/9C.4 — RUN the organ's own checks (deterministic exit-code verdict). No checks ⇒ one failed synthetic
  // check so the kernel refuses with a durable receipt (never a silent admit of an unverifiable organ).
  const checks = spec.checks ?? [];
  const results = checks.length > 0 ? await runOrganChecks(checks, deps.execute) : [NO_CHECKS_RESULT];

  const receipt = buildOrganReceipt(spec, name, version, results, nowIso());
  const contract = deps.contract ?? defaultOrganContract();
  const producerId = spec.producedByAgentId.trim();
  const obligations = organObligations(spec); // 9C.5 monitoring + retirement rules

  const decision = deps.ledger.record(
    decidePromotion({
      subject: {
        kind: "organ",
        id: name,
        ref: `v${version}`,
        metadata: {
          capability: spec.capability,
          implementationRef,
          protocol: spec.protocol ?? OMEGA_ORGAN_SPEC_PROTOCOL
        }
      },
      ...(producerId.length > 0 ? { producer: { id: producerId, kind: "agent" as const } } : {}),
      receipts: [receipt],
      contract,
      policy: deps.policy ?? {},
      decidedBy: deps.decidedBy ?? "omega-organ-admission",
      now: nowIso,
      ...(obligations !== undefined ? { obligations } : {})
    })
  );

  if (!promotionDecisionAllowsPromotion(decision)) {
    return { admitted: false, reason: `refused: ${decision.reason}`, decision, receipt, checkResults: results };
  }

  // Promote — register the organ (ONLY here). Monitoring/retirement obligations ride on the decision.
  deps.registry.register(spec);
  const passed = results.filter((r) => r.passed).length;
  return {
    admitted: true,
    reason: `admitted: ${passed}/${results.length} organ checks passed — receipt-backed promote recorded, organ registered`,
    decision,
    receipt,
    checkResults: results
  };
}

// ---------------------------------------------------------------------------
// Internal helpers (pure / execution)
// ---------------------------------------------------------------------------

/** Run each declared check via the `ExecutePort`; exit 0 (not timed out) ⇒ passed. A throw ⇒ failed (fail-closed). */
async function runOrganChecks(checks: readonly OrganCheck[], execute: ExecutePort): Promise<OrganCheckResult[]> {
  const results: OrganCheckResult[] = [];
  for (const check of checks) {
    try {
      const r = await execute(check.command, check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : undefined);
      const passed = r.exitCode === 0 && r.timedOut !== true;
      results.push({
        id: check.id,
        passed,
        exitCode: r.exitCode,
        evidence: passed
          ? `check '${check.id}' passed (exit 0)`
          : `check '${check.id}' failed (exit ${r.exitCode}${r.timedOut ? ", timed out" : ""})`
      });
    } catch (err) {
      // An execution error is itself evidence of nothing — fail-closed (no credit for undemonstrable checks).
      results.push({
        id: check.id,
        passed: false,
        exitCode: -1,
        evidence: `check '${check.id}' execution errored (fail-closed): ${err instanceof Error ? err.message : String(err)}`
      });
    }
  }
  return results;
}

/** Translate the executed-check outcomes into ONE honest strong/execution receipt (a check each + a summary). */
function buildOrganReceipt(
  spec: OrganSpec,
  name: string,
  version: string,
  results: readonly OrganCheckResult[],
  generatedAt: string
): GroundTruthReceipt {
  const checks: GroundTruthCheckInput[] = results.map((r) => ({
    id: `check:${r.id}`,
    status: r.passed ? "passed" : "failed",
    assertions: [r.evidence],
    oracleKind: "execution",
    trustTier: "strong",
    summary: r.passed ? "organ check passed" : "organ check failed",
    metadata: { exitCode: r.exitCode }
  }));
  const allPassed = results.length > 0 && results.every((r) => r.passed);
  checks.push({
    id: "organ-checks-summary",
    status: allPassed ? "passed" : "failed",
    assertions: [`organ checks ${results.filter((r) => r.passed).length}/${results.length} passed`],
    oracleKind: "execution",
    trustTier: "strong",
    summary: allPassed
      ? "all declared organ checks passed"
      : "organ admission failed — not every declared check passed (fail-closed)",
    metadata: { total: results.length, passed: results.filter((r) => r.passed).length }
  });
  return createGroundTruthReceipt({
    generatedAt,
    subject: { kind: "organ", id: name, ref: `v${version}` },
    verifier: {
      id: ORGAN_CHECK_VERIFIER_ID,
      kind: "execution",
      trustTier: "strong",
      independent: true,
      version: "harness-os-organ-admission/v0"
    },
    checks,
    metadata: { measurement: "organ-declared-checks", checkCount: results.length, capability: spec.capability }
  });
}

/** The default governing contract: strong, execution-only, subject kind `organ`. */
function defaultOrganContract(): GroundTruthContract {
  return createGroundTruthContract({
    subjectKind: "organ",
    requiredTrustTier: "strong",
    allowedOracleKinds: ORGAN_ADMISSION_ALLOWED_ORACLE_KINDS
  });
}

/** Build the 2B.5 obligations from the organ's declared monitoring/retirement rules (9C.5). Absent ⇒ undefined. */
function organObligations(spec: OrganSpec): PromotionObligations | undefined {
  const monitor =
    spec.monitoring !== undefined && spec.monitoring.windowMs > 0
      ? { windowMs: spec.monitoring.windowMs, signal: spec.monitoring.signal }
      : undefined;
  const rollbackRef =
    typeof spec.retirementRef === "string" && spec.retirementRef.trim().length > 0 ? spec.retirementRef.trim() : undefined;
  if (monitor === undefined && rollbackRef === undefined) return undefined;
  return {
    ...(rollbackRef !== undefined ? { rollbackRef } : {}),
    ...(monitor !== undefined ? { monitor } : {})
  };
}
