/**
 * What the executed verifier knows about a verdict whose isolated copy could not be opened or removed. The verdict
 * itself refuses with a fixed sentence, whatever the settings, and stays as it is for every caller; the runtime reads
 * the rest here, by the verdict's identity, when `exhaustion: "deliver_refuted"` lets it deliver the answer.
 */
import type { AdversarialVerifyResult } from "./adversarial-verify.js";
import type { SpecVerifyResult } from "./spec-grounded-verify.js";

export interface ExecutedAttemptFailure {
  /**
   * `staging`: no copy could be opened. `execution_and_cleanup`: the copy ran no check to its end and could not be
   * removed either, as when Docker is down. `cleanup`: the checks ran, and only the removal of the copy failed.
   */
  readonly phase: "staging" | "cleanup" | "execution_and_cleanup";
  /** `cleanup` only: what the checks that failed found. */
  readonly failedCheck?: string | undefined;
}

const failures = new WeakMap<AdversarialVerifyResult, ExecutedAttemptFailure>();

/** `verdict` as given, remembered with the lifecycle failure it stands for, if there is one. */
export function withExecutedAttemptFailure(
  failure: ExecutedAttemptFailure | undefined,
  verdict: AdversarialVerifyResult,
): AdversarialVerifyResult {
  if (failure !== undefined) failures.set(verdict, failure);
  return verdict;
}

export function executedAttemptFailure(
  verdict: AdversarialVerifyResult,
): ExecutedAttemptFailure | undefined {
  return failures.get(verdict);
}

/** A failed check as a refutation states it. */
export function failedCheckText(failure: {
  readonly reason: string;
  readonly observed: string;
}): string {
  return `${failure.reason}\nObserved:\n${failure.observed}`;
}

/** What the failed checks of a result found, the missing files only when the caller counts them; undefined when none failed. */
export function failedCheckOf(
  result: SpecVerifyResult,
  missingDeliverablesFail: boolean,
): string | undefined {
  const failed = result.failures ?? [];
  const missing = missingDeliverablesFail
    ? failed.filter((failure) => failure.kind === "deliverable")
    : [];
  if (result.executedVerificationStatus !== "failed" && missing.length === 0) return undefined;
  return [...failed.filter((failure) => failure.strength === "strong"), ...missing]
    .map(failedCheckText)
    .join("\n\n");
}
