/**
 * harness-os/reality/quorum.ts - the agreement kernel of the Reality Harness (PURE, no I/O).
 *
 * A success claim is not believed because ONE downstream verifier said so — that cannot raise truth
 * (Gödel/Löb + Goodhart + wisdom-of-crowds collapse to a single law: a measure consulted to decide the
 * belief it is downstream of is gameable). Truth needs INDEPENDENT, DIVERSE, execution-grounded oracles
 * that AGREE, plus an ADVERSARY that tries and fails to refute. This module takes the per-oracle verdicts
 * the harness collected and decides the receipt status by that standard.
 *
 * Two invariants, both fail-closed:
 *   1. VETO IS UNCONDITIONAL. Any decisive `failed` verdict fails the receipt. A refutation is never
 *      out-voted, averaged away, or escalated-past to shop for a weaker pass.
 *   2. A PASS NEEDS POSITIVE, DIVERSE, INDEPENDENT EVIDENCE. The pass-ish (passed|warning) oracles must
 *      meet every minimum in the policy; when they cannot, the receipt is `oracle_insufficient` (blocks
 *      promotion) — never a pass. You can never pass on zero decisive evidence, whatever the policy says.
 */

import type {
  GroundTruthOracleKind,
  GroundTruthQuorumPolicy,
  GroundTruthReceiptStatus,
  GroundTruthTrustTier
} from "../../harness-os-contracts.js";
import type { RealityOracleRole } from "./types.js";

/** One oracle's decisive verdict over a subject: the aggregate status of the checks it produced. */
export interface OracleVerdict {
  readonly oracleId: string;
  readonly kind: GroundTruthOracleKind;
  readonly trustTier: GroundTruthTrustTier;
  readonly independent: boolean;
  readonly role: RealityOracleRole;
  /** Aggregate of this oracle's checks: passed | failed | warning | oracle_insufficient. */
  readonly status: GroundTruthReceiptStatus;
}

/** The minimums actually applied (defaults resolved), echoed for traceability in the receipt. */
export interface QuorumRequirement {
  readonly minDecisiveOracles: number;
  readonly minDistinctKinds: number;
  readonly minIndependentOracles: number;
  readonly requireRefutation: boolean;
  readonly rejectWarnings: boolean;
}

/** A full census of the verdicts, so a receipt can show WHY it passed or was blocked. */
export interface QuorumBreakdown {
  readonly total: number;
  readonly passish: number;
  readonly failed: number;
  readonly warning: number;
  readonly insufficient: number;
  readonly distinctKinds: number;
  readonly independent: number;
  /** Refuter oracles that ran decisively (passed | warning | failed). */
  readonly refutersRun: number;
  /** Refuter oracles that ran and did NOT refute (pass-ish) — adversarial confirmation. */
  readonly refutersCleared: number;
  /** Oracle ids whose decisive `failed` verdict vetoed the receipt (empty when none). */
  readonly vetoedBy: readonly string[];
  readonly required: QuorumRequirement;
}

export interface QuorumDecision {
  readonly status: GroundTruthReceiptStatus;
  /** True iff the receipt is a pass (`passed` or `warning`) under the policy. */
  readonly satisfied: boolean;
  readonly reason: string;
  readonly breakdown: QuorumBreakdown;
}

/**
 * Whether a verdict counts as POSITIVE evidence under the policy. `warning` counts by default; under
 * `rejectWarnings` it is non-evidence (still recorded in the breakdown and checks, but it neither meets
 * a minimum nor vetoes — only a decisive `failed` vetoes).
 */
function isPassish(status: GroundTruthReceiptStatus, rejectWarnings: boolean): boolean {
  return status === "passed" || (!rejectWarnings && status === "warning");
}

/**
 * Resolve the policy's minimums. A pass ALWAYS needs at least one decisive oracle: `minDecisiveOracles`
 * and `minDistinctKinds` floor at 1 even if the caller passes 0, so a misconfigured (or empty) policy can
 * never open a zero-evidence pass. Independence floors at 0 (opt-in), refutation defaults off.
 */
export function resolveQuorumRequirement(policy: GroundTruthQuorumPolicy): QuorumRequirement {
  return {
    minDecisiveOracles: Math.max(1, policy.minDecisiveOracles ?? 1),
    minDistinctKinds: Math.max(1, policy.minDistinctKinds ?? 1),
    minIndependentOracles: Math.max(0, policy.minIndependentOracles ?? 0),
    requireRefutation: policy.requireRefutation === true,
    rejectWarnings: policy.rejectWarnings === true
  };
}

/** The evidence counts a quorum decision is made from (a subset of {@link QuorumBreakdown}). */
export interface QuorumCounts {
  readonly passish: number;
  readonly distinctKinds: number;
  readonly independent: number;
  readonly refutersRun: number;
  readonly refutersCleared: number;
}

/**
 * The pure satisfaction arithmetic, shared by the harness (deciding a receipt) and the promotion kernel
 * (re-deriving that a claimed quorum receipt really met the contract's policy — defense in depth, so the
 * two can never drift). Returns every unmet minimum, empty = satisfied.
 */
export function unmetQuorumMinimums(counts: QuorumCounts, required: QuorumRequirement): readonly string[] {
  const unmet: string[] = [];
  if (counts.passish < required.minDecisiveOracles) {
    unmet.push(`need ${required.minDecisiveOracles} decisive oracle(s), got ${counts.passish}`);
  }
  if (counts.distinctKinds < required.minDistinctKinds) {
    unmet.push(`need ${required.minDistinctKinds} distinct oracle kind(s), got ${counts.distinctKinds}`);
  }
  if (counts.independent < required.minIndependentOracles) {
    unmet.push(`need ${required.minIndependentOracles} independent oracle(s), got ${counts.independent}`);
  }
  if (required.requireRefutation && counts.refutersCleared < 1) {
    unmet.push(
      counts.refutersRun > 0
        ? `a refuter ran but did not clear the claim (${counts.refutersRun} refuter(s) ran, 0 cleared)`
        : "no refuter oracle ran, but the contract requires adversarial confirmation"
    );
  }
  return unmet;
}

/**
 * Decide a receipt status from independent oracle verdicts under a quorum policy. Pure and deterministic:
 * the same verdicts + policy always give the same decision.
 */
export function aggregateByQuorum(
  verdicts: readonly OracleVerdict[],
  policy: GroundTruthQuorumPolicy
): QuorumDecision {
  const required = resolveQuorumRequirement(policy);

  const failedVerdicts = verdicts.filter((v) => v.status === "failed");
  const passish = verdicts.filter((v) => isPassish(v.status, required.rejectWarnings));
  const warnings = verdicts.filter((v) => v.status === "warning");
  const insufficient = verdicts.filter((v) => v.status === "oracle_insufficient");
  const distinctKinds = new Set<GroundTruthOracleKind>(passish.map((v) => v.kind)).size;
  const independent = passish.filter((v) => v.independent).length;
  const refutersRun = verdicts.filter((v) => v.role === "refuter" && v.status !== "oracle_insufficient").length;
  const refutersCleared = passish.filter((v) => v.role === "refuter").length;

  const breakdown: QuorumBreakdown = {
    total: verdicts.length,
    passish: passish.length,
    failed: failedVerdicts.length,
    warning: warnings.length,
    insufficient: insufficient.length,
    distinctKinds,
    independent,
    refutersRun,
    refutersCleared,
    vetoedBy: failedVerdicts.map((v) => v.oracleId),
    required
  };

  // INVARIANT 1 — any decisive failure vetoes, unconditionally. Checked before any pass accounting so a
  // refutation can never be out-voted by concurring verifiers.
  if (failedVerdicts.length > 0) {
    return {
      status: "failed",
      satisfied: false,
      reason: `refuted by ${failedVerdicts.map((v) => v.oracleId).join(", ")} (a decisive failure vetoes the quorum)`,
      breakdown
    };
  }

  // INVARIANT 2 — a pass needs positive, diverse, independent evidence. Collect every unmet minimum so the
  // receipt names exactly what was missing (never a vague "insufficient").
  const unmet = unmetQuorumMinimums(
    { passish: passish.length, distinctKinds, independent, refutersRun, refutersCleared },
    required
  );

  if (unmet.length > 0) {
    return {
      status: "oracle_insufficient",
      satisfied: false,
      reason: `quorum not met: ${unmet.join("; ")}`,
      breakdown
    };
  }

  // A warning softens the pass only when warnings COUNTED as evidence; under rejectWarnings the pass was
  // met by clean passes alone, so the decision is `passed` (the warning stays visible in checks/breakdown).
  const status: GroundTruthReceiptStatus = !required.rejectWarnings && warnings.length > 0 ? "warning" : "passed";
  return {
    status,
    satisfied: true,
    reason:
      `quorum met: ${passish.length} decisive oracle(s) across ${distinctKinds} kind(s), ` +
      `${independent} independent` +
      (required.requireRefutation ? `, ${refutersCleared} refuter(s) failed to refute` : ""),
    breakdown
  };
}
