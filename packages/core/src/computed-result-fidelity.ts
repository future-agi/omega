/**
 * Bounded exact-result fidelity gate.
 *
 * The compatibility observation entry points deliberately retain no candidate. No trusted
 * exact-result authority exists in this release, so ordinary output cannot arm exactness through
 * output phrases, domain vocabulary, duplicated self-report, or certificate-shaped text.
 */
export const OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL = "omega-computed-result-fidelity/v1" as const;

export interface ComputedResultFidelitySnapshot {
  readonly protocol: typeof OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL;
  readonly candidateCount: number;
  readonly certified: boolean;
  /** Retained for snapshot compatibility; certified results are rejected rather than truncated. */
  readonly truncated: boolean;
}

export interface ComputedResultFidelityLedger {
  /** @deprecated Observation-only compatibility alias; this never arms fidelity. */
  record(content: unknown): void;
  /** Record ordinary compute observation without retaining an exact-result constraint. */
  observe(content?: unknown): void;
  snapshot(): ComputedResultFidelitySnapshot;
  /** Host-private evaluation; no result is armed while trusted authority is unavailable. */
  evaluate(answer: string): ComputedResultFidelityGateResult;
  reset(): void;
}

export interface ComputedResultFidelityGateResult {
  readonly protocol: typeof OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL;
  readonly mismatch: boolean;
  readonly expected?: string;
}

function promptJson(value: string): string {
  return JSON.stringify(value)
    .replace(/</gu, "\\u003c")
    .replace(/>/gu, "\\u003e")
    .replace(/&/gu, "\\u0026");
}

export function createComputedResultFidelityLedger(): ComputedResultFidelityLedger {
  const snapshot = (): ComputedResultFidelitySnapshot => ({
    protocol: OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL,
    candidateCount: 0,
    certified: false,
    truncated: false,
  });

  const evaluate = (_answer: string): ComputedResultFidelityGateResult => ({
    protocol: OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL,
    mismatch: false,
  });

  return {
    record(_content) {},
    observe(_content) {},
    snapshot,
    evaluate,
    reset() {},
  };
}

export function computedResultFidelityGate(
  ledger: ComputedResultFidelityLedger,
  answer: string,
): ComputedResultFidelityGateResult {
  return ledger.evaluate(answer);
}

export function computedResultFidelityRevisionInstruction(
  gate: ComputedResultFidelityGateResult,
  draftAnswer?: string,
): string {
  if (!gate.mismatch || gate.expected === undefined) return "";
  const boundedDraft = draftAnswer?.slice(-4_000);
  return [
    "[computed result fidelity guard]",
    "The draft omitted or changed the exact canonical result supplied to this compatibility helper.",
    "Return a corrected response now without calling tools. Preserve useful context and unresolved uncertainty from the draft.",
    ...(boundedDraft !== undefined && boundedDraft.trim().length > 0
      ? [`<draft-json>${promptJson(boundedDraft)}</draft-json>`]
      : []),
    "Decode and include the canonical-result JSON string below exactly; do not include the JSON quote characters.",
    `<canonical-result-json>${promptJson(gate.expected)}</canonical-result-json>`,
  ].join("\n");
}

export function computedResultFidelityGateReceipt(): string {
  return "Computed-result fidelity: an exact canonical result was not preserved; requesting one bounded correction pass.";
}

export function computedResultFidelityUnresolvedReceipt(): string {
  return "Computed-result fidelity warning: the correction still did not preserve the exact canonical result.";
}
