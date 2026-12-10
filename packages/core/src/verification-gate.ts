// VERIFICATION GATE — the accept / fail-closed POLICY, lifted out of the bridge.
//
// THE LEARNING (proven TB-2 bridge): a self-/peer verdict that says "looks done" is not enough to SHIP.
// `verifyAgainstSpec` (./spec-grounded-verify.ts) returns three orthogonal bits:
//   • passed              — every extracted check held against reality
//   • strongVerified      — at least one DECISIVE (executed/behavioral) check PASSED (not a shape/existence proxy)
//   • strongChecksExpected — the spec yielded at least one strong-CAPABLE check (a decisive check was EXPECTED)
// The policy that turns those bits into "accept / keep trying / fail" was inlined (and duplicated) across the
// bridge's lean / society / tree paths. This module is that policy as ONE pure, dependency-free decision, so
// every path gates identically and the rule is unit-testable without a sandbox.
//
// THE RULE (a verified-or-honestly-abstain gate):
//   - a DECISIVE check passed                          → ACCEPT (verified)
//   - the spec is genuinely weak-only (no decisive
//     check was even possible) — existence IS the
//     right check                                       → ACCEPT (abstain; never churn correct work)
//   - a decisive check was EXPECTED but only weak
//     checks passed                                     → DO NOT ACCEPT (keep trying — a wrong-but-well-formed
//                                                          deliverable must never ship as "verified")
//   - verification did not pass                         → DO NOT ACCEPT (failed)
//
// Equivalent to the bridge's original boolean `passed && (strongVerified || !strongChecksExpected)`, but it
// also NAMES which of the four cases fired (the `kind`) so callers can log/branch on the distinction between
// "verified", "abstain-accept", and "keep-trying" instead of re-deriving it.

export const OMEGA_VERIFICATION_GATE_PROTOCOL = "omega-verification-gate/v0" as const;

/** The three orthogonal verdict bits a spec-grounded verify produces, that the gate decides on. */
export interface AcceptanceInput {
  /** True iff every extracted check passed against reality. */
  readonly passed: boolean;
  /** True iff at least one DECISIVE (executed/behavioral) check PASSED — not a weak shape/existence proxy. */
  readonly strongVerified: boolean;
  /** True iff the spec yielded at least one strong-CAPABLE check (a decisive check was EXPECTED). */
  readonly strongChecksExpected: boolean;
}

/** Which of the four mutually-exclusive cases the gate landed in (telemetry + branchable). */
export type AcceptanceKind = "verified" | "abstain-accept" | "keep-trying" | "failed";

/** The gate's decision: whether to accept, which case fired, and why (human-readable). */
export interface AcceptanceDecision {
  readonly accept: boolean;
  readonly kind: AcceptanceKind;
  readonly reason: string;
}

/**
 * Decide whether a spec-grounded verdict should be ACCEPTED as "done". Pure; total over the four cases.
 * `accept` is exactly the bridge's original `passed && (strongVerified || !strongChecksExpected)`.
 */
export function decideAcceptance(v: AcceptanceInput): AcceptanceDecision {
  if (!v.passed) {
    return { accept: false, kind: "failed", reason: "verification did not pass" };
  }
  if (v.strongVerified) {
    return { accept: true, kind: "verified", reason: "a decisive (strong/executed) check passed" };
  }
  if (!v.strongChecksExpected) {
    return {
      accept: true,
      kind: "abstain-accept",
      reason: "spec states no decisive check — accepted on weak/existence (no churn)",
    };
  }
  return {
    accept: false,
    kind: "keep-trying",
    reason: "only weak checks passed but a decisive check was expected — keep trying",
  };
}

/**
 * Strict "verified" acceptance for no-regress/keep-best restore paths.
 *
 * Keep-best is allowed to restore the best observed artifact state, but restoring a weak/abstain pass after a failed
 * decisive attempt must not relabel the run as verified. The regular gate may still abstain-accept genuinely weak-only
 * specs during the main solve loop; this helper is for callers that specifically need a decisive acceptance bit.
 */
export function isDecisivelyAccepted(v: AcceptanceInput): boolean {
  return decideAcceptance(v).kind === "verified";
}

/**
 * FAIL-CLOSED wrap for a verify result fed to a downstream certifier: leave the result UNCHANGED when the gate
 * would accept it, otherwise turn it into a NON-pass (`passed:false`) tagged `weakOnly:true` so the certifier
 * can never accept a weak-only pass. Preserves every other field of the verdict (reason/observed/failures/…).
 */
export function failClosedResult<T extends AcceptanceInput>(v: T): T {
  if (decideAcceptance(v).accept) return v;
  return { ...v, passed: false, weakOnly: true } as T;
}
