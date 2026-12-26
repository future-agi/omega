/**
 * metacognition-gate.ts
 *
 * One concern: WHEN the context manager may spend a model call on feeling-of-knowing, and how
 * long the turn loop will wait for it.
 *
 * The model-backed monitor used to run after every tool round. Its number only changes a
 * decision under Rule 5 (low FOK), and the cheap signals the runtime already computes —
 * repetition, turns without progress, token pressure, rot — say when the agent is actually in
 * trouble. So the default policy consults the model only when one of those signals fires; a
 * healthy run uses the proxy FOK (recall coverage + dual-process agreement) with no model call.
 * One more signal is the proxy itself: when Rule 5 is armed and the proxy alone is already
 * below its threshold, the turn is about to fresh-start or escalate on the proxy, so the model is
 * consulted — its answer is exactly what can confirm or rescue that decision.
 * When the model IS consulted, the wait is bounded: past the timeout the in-flight call is
 * aborted and the turn continues on the proxy value. Cancellation of the owning run always
 * propagates with its original reason.
 */

import { computeFeelingOfKnowing } from "./context-manager-monitor.js";
import type { MetacognitionAssessment, MetacognitionPort } from "./metacognition-port.js";
import type { OmegaContextRotSignal } from "./types.js";

/** Cheap-signal thresholds that make a model FOK call worth its latency. */
export interface MetacognitionTriggerPolicy {
  /**
   * How many identical tool-call turns in a row trigger a model confidence check (the first
   * occurrence counts as 1).
   *
   * @default 2
   */
  readonly repeatCount?: number;
  /**
   * How many turns since the last successful tool call with new arguments or a new result trigger a model confidence check.
   *
   * @default 3
   */
  readonly turnsSinceProgress?: number;
  /**
   * The estimated prompt size (transcript plus instructions and tool schemas), as a share of the
   * context window, that triggers a model confidence check.
   *
   * @default 0.6
   */
  readonly tokenFraction?: number;
}

export const DEFAULT_METACOGNITION_TRIGGER: Required<MetacognitionTriggerPolicy> = {
  repeatCount: 2,
  turnsSinceProgress: 3,
  tokenFraction: 0.6
};

/** Longest the turn loop waits on one model FOK call before falling back to the proxy. */
export const DEFAULT_METACOGNITION_TIMEOUT_MS = 6_000;

export interface MetacognitionTroubleSignals {
  readonly repeatCount: number;
  readonly repeatedToolKey?: string | undefined;
  readonly turnsSinceCoreProgress: number;
  /** Total prompt estimate: transcript + instructions/tool-schema overhead. */
  readonly totalEstTokens: number;
  readonly windowMax: number;
  readonly rotSignals: readonly OmegaContextRotSignal[];
  /**
   * Rule 5's threshold (`MonitorThresholds.lowConfidence`). When set together with
   * `recallCoverage`, Rule 5 is armed and a proxy FOK below it is trouble. Absent ⇒ Rule 5 cannot
   * fire and the model FOK cannot change a decision, so this branch never consults.
   */
  readonly lowConfidence?: number | undefined;
  /** The proxy FOK sources Rule 5 would average without a model answer. */
  readonly recallCoverage?: number | undefined;
  readonly dualProcessAgreement?: number | undefined;
}

/**
 * The first cheap signal that says the agent may be in trouble, as a short reason, or
 * `undefined` for a healthy turn. `"always"` restores the historical consult-every-turn policy.
 * Pure: reads only its arguments and never throws on missing policy fields.
 */
export function metacognitionTrouble(
  signals: MetacognitionTroubleSignals,
  policy: MetacognitionTriggerPolicy | "always" | undefined
): string | undefined {
  if (policy === "always") return "policy: always";
  const repeatAt = policy?.repeatCount ?? DEFAULT_METACOGNITION_TRIGGER.repeatCount;
  const stallAt = policy?.turnsSinceProgress ?? DEFAULT_METACOGNITION_TRIGGER.turnsSinceProgress;
  const tokenFraction = policy?.tokenFraction ?? DEFAULT_METACOGNITION_TRIGGER.tokenFraction;
  if (signals.repeatedToolKey !== undefined && signals.repeatCount >= repeatAt) {
    return `repeat: '${signals.repeatedToolKey}' x${signals.repeatCount}`;
  }
  if (signals.turnsSinceCoreProgress >= stallAt) {
    return `stall: ${signals.turnsSinceCoreProgress} turns without new progress`;
  }
  if (signals.windowMax > 0 && signals.totalEstTokens / signals.windowMax >= tokenFraction) {
    return `token pressure: ${signals.totalEstTokens}/${signals.windowMax}`;
  }
  // Rule 5 armed and the proxy alone already under its threshold: without a model answer the
  // monitor would fresh-start or escalate on the proxy (recall coverage is 0 whenever nothing was
  // recalled), so this turn is exactly where the model FOK decides. Same proxy Rule 5 derives.
  if (signals.lowConfidence !== undefined && signals.recallCoverage !== undefined) {
    const proxyFok = computeFeelingOfKnowing({
      recallCoverage: signals.recallCoverage,
      dualProcessAgreement: signals.dualProcessAgreement
    });
    if (proxyFok < signals.lowConfidence) {
      return `low proxy FOK: ${proxyFok.toFixed(3)} < ${signals.lowConfidence}`;
    }
  }
  // A rot signal the detector only logged is not trouble; one it wanted to pause or halt on is.
  // On the OmegaRuntime turn loop this branch is dormant: a pause/halt_needs_review signal breaks
  // the loop (contextRotHalts) before reviewTurn runs, so only continue_logged rot reaches it. It
  // serves direct reviewTurn callers (e.g. RSI member context managers) that feed rot through.
  const rot = signals.rotSignals.find((signal) => signal.disposition !== "continue_logged");
  if (rot !== undefined) return `rot: ${rot.kind} (${rot.disposition})`;
  return undefined;
}

export type MetacognitionConsultResult =
  | { readonly kind: "model"; readonly assessment: MetacognitionAssessment }
  | { readonly kind: "timeout" }
  | { readonly kind: "error" };

export interface MetacognitionConsultContext {
  readonly admitted: readonly string[];
  readonly anchor?: string;
  readonly lastAction: string;
  readonly lastOutcome?: string;
}

function timeoutError(timeoutMs: number): Error {
  const error = new Error(`metacognition monitor timed out after ${timeoutMs} ms`);
  error.name = "TimeoutError";
  return error;
}

/**
 * Ask the port for a confidence assessment, bounded by `timeoutMs`.
 *
 * The port receives a signal of its own, linked to the run signal: a timeout aborts only the
 * monitor call (the result is `timeout` and the caller uses the proxy FOK), while a run abort
 * aborts the monitor call AND rethrows the run's original reason. Ordinary port failures are
 * `error` (fail-soft). The timer and the run-signal listener are always released.
 */
export async function consultMetacognition(
  port: MetacognitionPort,
  goal: string,
  context: MetacognitionConsultContext,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
): Promise<MetacognitionConsultResult> {
  const runSignal = options.signal;
  runSignal?.throwIfAborted();
  const requested = options.timeoutMs;
  const timeoutMs =
    requested !== undefined && Number.isFinite(requested) && requested > 0
      ? requested
      : DEFAULT_METACOGNITION_TIMEOUT_MS;
  const controller = new AbortController();
  const onRunAbort = (): void => controller.abort(runSignal?.reason);
  runSignal?.addEventListener("abort", onRunAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError(timeoutMs));
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  // Settles on the monitor's own abort (timeout or run), even when the port ignores its signal.
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  try {
    const assessment = await Promise.race([
      port.assessConfidence(goal, { ...context, signal: controller.signal }),
      aborted
    ]);
    runSignal?.throwIfAborted();
    return { kind: "model", assessment };
  } catch {
    runSignal?.throwIfAborted();
    return timedOut ? { kind: "timeout" } : { kind: "error" };
  } finally {
    clearTimeout(timer);
    runSignal?.removeEventListener("abort", onRunAbort);
  }
}
