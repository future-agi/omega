/**
 * Nested observer fan-out — two consumers of one nested lifecycle.
 *
 * `nested-runtime.ts` takes a SINGLE `observer`, and that is the right shape: one seam every nested run
 * passes through. Two things now want it — the observation projection (telemetry) and the finding
 * projection (evidence) — and they must stay separate modules, because they carry different content
 * under different rules.
 *
 * So the composition lives here rather than as a second option on the runtime. The runtime keeps one
 * option and stays byte-identical when nothing is attached, which is the property that lets the whole
 * observation seam be absent at zero cost.
 *
 * FAIL-SOFT PER OBSERVER, not per fan-out. If the first observer throws, the second must still run:
 * losing a member's evidence because its telemetry threw would be the defect this row exists to fix,
 * reintroduced one layer up.
 */

import type { ManagedNestedAgentRunInput, ManagedNestedRunLifecycleObserver } from "./nested-runtime.js";
import type { RunOutput } from "../../../types.js";

/**
 * Compose observers into one.
 *
 * Returns `undefined` for an empty list so a caller can spread the result and allocate nothing when
 * neither seam is attached; returns the single observer unchanged when there is exactly one, so the
 * common case adds no indirection.
 */
export function fanOutNestedRunObservers(
  observers: readonly (ManagedNestedRunLifecycleObserver | undefined)[]
): ManagedNestedRunLifecycleObserver | undefined {
  const live = observers.filter((observer): observer is ManagedNestedRunLifecycleObserver => observer !== undefined);
  if (live.length === 0) return undefined;
  if (live.length === 1) return live[0];

  const each = (call: (observer: ManagedNestedRunLifecycleObserver) => void): void => {
    for (const observer of live) {
      try {
        call(observer);
      } catch {
        // One observer's failure must not deny the others their callback.
      }
    }
  };

  return {
    queued(input: ManagedNestedAgentRunInput): void {
      each((observer) => observer.queued(input));
    },
    started(input: ManagedNestedAgentRunInput, detail: { readonly queuedMs: number; readonly activeRuns: number }): void {
      each((observer) => observer.started(input, detail));
    },
    finished(input: ManagedNestedAgentRunInput, output: RunOutput, detail: { readonly durationMs: number }): void {
      each((observer) => observer.finished(input, output, detail));
    },
    failed(
      input: ManagedNestedAgentRunInput,
      error: unknown,
      detail: { readonly durationMs: number; readonly cancelled: boolean }
    ): void {
      each((observer) => observer.failed(input, error, detail));
    }
  };
}
