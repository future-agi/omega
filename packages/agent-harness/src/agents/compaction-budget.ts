import type { OmegaAgentCompactionFailure, OmegaAgentCompactionRefusal } from "./types.js";

/** A compaction safety stop, not a provider answer or a successful transcript rewrite. */
export class OmegaAgentCompactionError extends Error {
  /** Stable discriminator; the structured counters and reason are in `refusal`. */
  readonly code = "OMEGA_COMPACTION_REFUSED" as const;
  /** Construct a stop from the invocation's compaction counters and reason. */
  constructor(readonly refusal: OmegaAgentCompactionRefusal) {
    const recovery = refusal.reason === "summary_input_limit"
      ? "The complete older span exceeds the bounded summary input; retrying the same history or raising atTokens cannot enlarge that bound. Keep this session for inspection and start a new session with a concise task. For large tool reads, enable --compact --offload (SDK: context.compaction and context.offload) from the start; offload does not archive user/assistant dialogue."
      : refusal.reason === "summary_call_limit"
        ? "The explicit helper-call cap was reached. Continue the saved session in a new invocation, or deliberately raise context.compaction.maxSummaryCalls in the SDK (maximum 32); the shared maxModelCalls budget still applies."
        : refusal.reason === "summary_unavailable"
          ? "A failed summary left too little shared model-call budget for another attempt and a primary turn. To retry, run a new invocation with a higher maxModelCalls (CLI --max-model-calls)."
          : "Repeated summaries failed or did not shrink the transcript; no further helper is dispatched in this invocation. Retry in a new invocation, or start a new session with a concise task.";
    super(`Context compaction refused (${refusal.reason}); summary calls ${refusal.summaryCalls}/${refusal.maxSummaryCalls}, consecutive failures ${refusal.consecutiveFailures}/${refusal.maxConsecutiveFailures}.${describeCompactionFailure(refusal.lastFailure)} The last committed transcript is retained. ${recovery}`);
    this.name = "OmegaAgentCompactionError";
  }
}

/** Invocation-local circuit breaker. A paid attempt is successful only if core adopts a smaller transcript. */
export class CompactionBudget {
  calls = 0;
  private failures = 0;
  private lastFailure: OmegaAgentCompactionFailure | undefined;
  /** The cause noted for the attempt in flight; settle() keeps it, or `not_adopted`, when the attempt is not adopted. */
  private attemptFailure: OmegaAgentCompactionFailure | undefined;
  private stopped: OmegaAgentCompactionError | undefined;

  constructor(readonly maxSummaryCalls: number, readonly maxConsecutiveFailures: number) {}

  get refusal(): OmegaAgentCompactionRefusal | undefined { return this.stopped?.refusal; }

  assertAvailable(): void {
    this.assertNotStopped();
    if (this.calls >= this.maxSummaryCalls) this.stop("summary_call_limit");
  }

  assertNotStopped(): void { if (this.stopped) throw this.stopped; }

  /** Called synchronously, after the shared ledger grants a helper and before provider.generate. */
  claim(): void { this.assertAvailable(); this.calls++; }

  /** Record why the summary attempt in flight failed (a provider error or an empty answer). */
  noteFailure(failure: OmegaAgentCompactionFailure): void { this.attemptFailure = failure; }

  /** Skipped helpers are not attempts. Non-shrinking, empty and throwing helpers all count as failures. */
  settle(callsBefore: number, adopted: boolean): void {
    if (this.calls === callsBefore) { this.attemptFailure = undefined; return; }
    this.lastFailure = adopted ? undefined : this.attemptFailure ?? { kind: "not_adopted" };
    this.attemptFailure = undefined;
    this.failures = adopted ? 0 : this.failures + 1;
    if (this.failures >= this.maxConsecutiveFailures) this.stop("consecutive_failures");
  }

  stop(reason: OmegaAgentCompactionRefusal["reason"]): never {
    this.stopped ??= new OmegaAgentCompactionError({
      code: "OMEGA_COMPACTION_REFUSED", reason, summaryCalls: this.calls,
      consecutiveFailures: this.failures, maxSummaryCalls: this.maxSummaryCalls,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      ...(this.lastFailure ? { lastFailure: this.lastFailure } : {})
    });
    throw this.stopped;
  }
}

/** One sentence naming the latest unadopted attempt's cause, or "" when no attempt failed. Status and code only. */
function describeCompactionFailure(failure: OmegaAgentCompactionFailure | undefined): string {
  if (!failure) return "";
  if (failure.kind === "empty_summary") return " Last summary call: an empty answer.";
  if (failure.kind === "not_adopted") return " Last summary call: the summary was not adopted as a shorter transcript.";
  const status = failure.status !== undefined ? `HTTP ${failure.status}` : "a provider error";
  return ` Last summary call: ${status}${failure.code !== undefined ? ` (${failure.code})` : ""}.`;
}
