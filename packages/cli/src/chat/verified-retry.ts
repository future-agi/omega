/**
 * Verified task retry (OMEGA_VERIFIED_RETRY=1) — the second, final rung of the evidence
 * finalization gates. A research turn whose SETTLED answer still cannot be verified — the
 * evidence ledger shows fewer than two distinct source origins and no recompute evidence — gets
 * ONE fresh sub-context retry ("research again from different sources") before the turn settles.
 *
 * Ordering is a hard precondition: the source-diversity gate's bounce (its one bounded
 * confirmation continuation) must already have run this turn. The retry never replaces the gate
 * and never fires without it, so the feature composes with — rather than duplicates — the
 * existing evidence-finalization machinery. Boundedness is structural: the gate block runs once
 * per turn settle, the decision requires `alreadyRetried === false`, and the continuation itself
 * consumes the same post-answer audit budget as every other gate.
 *
 * The fail-open path this feature must never take: silently re-wording an unverifiable answer.
 * A retry without tool access cannot add origins, so it is skipped; a retry that still fails to
 * find a second source settles with the single-source limitation receipt, unchanged.
 */
import type { SourceDiversityGateResult } from "@omega/core";

/** Env gate: "1" enables the one verified retry per turn; anything else keeps today's settle. */
export const OMEGA_VERIFIED_RETRY_ENV = "OMEGA_VERIFIED_RETRY" as const;

export function verifiedRetryEnabled(env: NodeJS.ProcessEnv): boolean {
  return String(env[OMEGA_VERIFIED_RETRY_ENV] ?? "").trim() === "1";
}

export interface VerifiedRetryDecisionInput {
  readonly enabled: boolean;
  /** The settled answer is STILL single-source after the diversity gate's bounce. */
  readonly singleSource: boolean;
  /** The diversity gate's bounce already consumed its one continuation this turn. */
  readonly diversityBounceRan: boolean;
  /** The one verified retry per turn is already spent. */
  readonly alreadyRetried: boolean;
  /** A retry without remaining tool budget cannot reach new origins — skip it. */
  readonly toolsAvailable: boolean;
}

/** Pure, structural decision: at most one tools-enabled retry, only after the gate's bounce. */
export function shouldRunVerifiedRetry(input: VerifiedRetryDecisionInput): boolean {
  return input.enabled
    && input.singleSource
    && input.diversityBounceRan
    && !input.alreadyRetried
    && input.toolsAvailable;
}

/** The operator-visible receipt emitted when the verified retry opens its one continuation. */
export function verifiedRetryReceipt(gate: SourceDiversityGateResult): string {
  const basis =
    gate.origins.length === 1
      ? "one successfully opened source origin"
      : "no successfully opened source page";
  return (
    `Verified-answer retry: the answer still rests on ${basis} after the source-diversity check. ` +
    "Re-researching once from different sources before settling."
  );
}

/** The model-facing instruction for the one fresh sub-context retry. */
export function verifiedRetryInstruction(gate: SourceDiversityGateResult): string {
  const usedOrigins = gate.origins.length > 0 ? gate.origins.join(", ") : "none";
  return [
    "[verified-answer retry] Do NOT settle yet.",
    `Your previous answer could not be verified: it rests on fewer than two independent source origins, no recomputation confirmed it, and the first confirmation check did not resolve that.`,
    `Research the question one more time from sources you have NOT already opened this turn (already used: ${usedOrigins}); reopening an earlier origin does not count as independent confirmation.`,
    "Then re-derive the answer from the new evidence, resolving any discrepancy instead of committing the first value found.",
    "If no different source is reachable within this one bounded attempt, state the verification limitation plainly and finalize in the exact required response format.",
  ].join(" ");
}
