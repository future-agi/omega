/**
 * Graceful Finalization Hook & Runtime Harness Telemetry Bridge (`GracefulFinalizationHook`).
 *
 * Coordinates clean, bounded-time shutdown on `SIGTERM` / `SIGINT` or budget-boundary
 * expiration: aborts active in-flight work, runs `WorkingTreeHygieneGuard.reconcile()` to
 * strip unintentional test-runner side effects, evaluates `DiffScopeGuard`, flushes runtime
 * state, and emits structured telemetry events for TUI and Console consumers.
 */

import type {
  DiffScopeEvent,
  DiffScopeGuard,
  DiffScopeReport,
  TimeBudgetEvent,
  TimeBudgetGovernor,
  WorkingTreeHygieneEvent,
  WorkingTreeHygieneGuard,
  WorkingTreeHygieneReport,
} from "@omega/core";

export type FinalizationTrigger = "SIGTERM" | "SIGINT" | "budget_exhausted" | "manual";

export interface FinalizationStartedEvent {
  readonly type: "finalization:started";
  readonly timestampMs: number;
  readonly trigger: FinalizationTrigger;
  readonly graceWindowMs: number;
}

export interface FinalizationCompletedEvent {
  readonly type: "finalization:completed";
  readonly timestampMs: number;
  readonly trigger: FinalizationTrigger;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly revertedPaths: readonly string[];
  readonly diffScopeStatus: DiffScopeReport["status"] | null;
  readonly errors: readonly string[];
}

export type GracefulFinalizationEvent =
  | FinalizationStartedEvent
  | FinalizationCompletedEvent;

export type GracefulFinalizationListener = (event: GracefulFinalizationEvent) => void;

export interface FinalizationResult {
  readonly trigger: FinalizationTrigger;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly hygieneReport: WorkingTreeHygieneReport | null;
  readonly diffScopeReport: DiffScopeReport | null;
  readonly errors: readonly string[];
}

export interface SignalTarget {
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  off(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

export interface GracefulFinalizationHookOptions {
  /** Maximum time allowed for finalization steps in ms. Defaults to 15_000. */
  readonly graceWindowMs?: number;
  /** Optional WorkingTreeHygieneGuard to reconcile dirty tracked side effects. */
  readonly hygieneGuard?: WorkingTreeHygieneGuard;
  /** Optional DiffScopeGuard to evaluate final diff cleanliness. */
  readonly diffScopeGuard?: DiffScopeGuard;
  /** Optional callback to abort active model/tool execution before cleanup. */
  readonly onAbortActiveWork?: (trigger: FinalizationTrigger) => Promise<void> | void;
  /** Optional callback to flush trajectories, logs, or checkpoint state. */
  readonly onFlushState?: (result: {
    readonly trigger: FinalizationTrigger;
    readonly hygieneReport: WorkingTreeHygieneReport | null;
    readonly diffScopeReport: DiffScopeReport | null;
  }) => Promise<void> | void;
  /** Injectable clock returning epoch ms. */
  readonly now?: () => number;
}

async function runWithTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
): Promise<{ readonly value?: T; readonly timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      work().then((value) => ({ value, timedOut: false as const })),
      new Promise<{ readonly timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
    return result;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class GracefulFinalizationHook {
  private readonly graceWindowMs: number;
  private readonly hygieneGuard: WorkingTreeHygieneGuard | undefined;
  private readonly diffScopeGuard: DiffScopeGuard | undefined;
  private readonly onAbortActiveWork:
    | ((trigger: FinalizationTrigger) => Promise<void> | void)
    | undefined;
  private readonly onFlushState:
    | ((result: {
        readonly trigger: FinalizationTrigger;
        readonly hygieneReport: WorkingTreeHygieneReport | null;
        readonly diffScopeReport: DiffScopeReport | null;
      }) => Promise<void> | void)
    | undefined;
  private readonly now: () => number;
  private readonly listeners = new Set<GracefulFinalizationListener>();

  private activePromise: Promise<FinalizationResult> | null = null;

  constructor(options: GracefulFinalizationHookOptions = {}) {
    const grace = options.graceWindowMs ?? 15_000;
    if (!Number.isFinite(grace) || grace <= 0) {
      throw new RangeError(`graceWindowMs must be a positive finite number, got ${String(grace)}`);
    }
    this.graceWindowMs = grace;
    this.hygieneGuard = options.hygieneGuard;
    this.diffScopeGuard = options.diffScopeGuard;
    this.onAbortActiveWork = options.onAbortActiveWork;
    this.onFlushState = options.onFlushState;
    this.now = options.now ?? (() => Date.now());
  }

  subscribe(listener: GracefulFinalizationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Whether finalization has already been triggered. */
  isFinalizing(): boolean {
    return this.activePromise !== null;
  }

  /**
   * Execute graceful finalization idempotently. Subsequent calls return the
   * same in-flight/completed promise.
   */
  finalize(trigger: FinalizationTrigger): Promise<FinalizationResult> {
    if (this.activePromise !== null) {
      return this.activePromise;
    }
    this.activePromise = this.executeFinalization(trigger);
    return this.activePromise;
  }

  /**
   * Register `SIGTERM` and `SIGINT` handlers on `target` (defaults to `process`).
   * Returns a disposer that removes both listeners.
   */
  installSignalHandlers(
    target: SignalTarget = process,
    onCompleted?: (result: FinalizationResult) => void,
  ): () => void {
    const handleTerm = (): void => {
      void this.finalize("SIGTERM").then((res) => onCompleted?.(res));
    };
    const handleInt = (): void => {
      void this.finalize("SIGINT").then((res) => onCompleted?.(res));
    };
    target.on("SIGTERM", handleTerm);
    target.on("SIGINT", handleInt);
    return () => {
      target.off("SIGTERM", handleTerm);
      target.off("SIGINT", handleInt);
    };
  }

  private async executeFinalization(trigger: FinalizationTrigger): Promise<FinalizationResult> {
    const startedAtMs = this.now();
    this.emit({
      type: "finalization:started",
      timestampMs: startedAtMs,
      trigger,
      graceWindowMs: this.graceWindowMs,
    });

    const errors: string[] = [];
    const state: {
      hygieneReport: WorkingTreeHygieneReport | null;
      diffScopeReport: DiffScopeReport | null;
    } = {
      hygieneReport: null,
      diffScopeReport: null,
    };

    const outcome = await runWithTimeout(async () => {
      if (this.onAbortActiveWork) {
        try {
          await this.onAbortActiveWork(trigger);
        } catch (err) {
          errors.push(`abort: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (this.hygieneGuard) {
        try {
          const report = await this.hygieneGuard.reconcile();
          state.hygieneReport = report;
          for (const revErr of report.revertErrors) {
            errors.push(`hygiene(${revErr.path}): ${revErr.error}`);
          }
        } catch (err) {
          errors.push(`hygiene: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (this.diffScopeGuard) {
        try {
          state.diffScopeReport = await this.diffScopeGuard.evaluateWorkingTree();
        } catch (err) {
          errors.push(`diff_scope: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (this.onFlushState) {
        try {
          await this.onFlushState({
            trigger,
            hygieneReport: state.hygieneReport,
            diffScopeReport: state.diffScopeReport,
          });
        } catch (err) {
          errors.push(`flush: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }, this.graceWindowMs);

    if (outcome.timedOut) {
      errors.push(`finalization exceeded grace window (${this.graceWindowMs}ms)`);
    }

    const completedAtMs = this.now();
    const durationMs = Math.max(0, completedAtMs - startedAtMs);
    const result: FinalizationResult = {
      trigger,
      startedAtMs,
      completedAtMs,
      durationMs,
      timedOut: outcome.timedOut,
      hygieneReport: state.hygieneReport,
      diffScopeReport: state.diffScopeReport,
      errors,
    };

    this.emit({
      type: "finalization:completed",
      timestampMs: completedAtMs,
      trigger,
      durationMs,
      timedOut: outcome.timedOut,
      revertedPaths: state.hygieneReport?.revertedPaths ?? [],
      diffScopeStatus: state.diffScopeReport?.status ?? null,
      errors,
    });

    return result;
  }

  private emit(event: GracefulFinalizationEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export type RuntimeHarnessTelemetryEvent =
  | TimeBudgetEvent
  | WorkingTreeHygieneEvent
  | DiffScopeEvent
  | GracefulFinalizationEvent;

export type RuntimeHarnessTelemetrySink = (event: RuntimeHarnessTelemetryEvent) => void;

export interface RuntimeHarnessTelemetryOptions {
  readonly budgetGovernor?: TimeBudgetGovernor;
  readonly hygieneGuard?: WorkingTreeHygieneGuard;
  readonly diffScopeGuard?: DiffScopeGuard;
  readonly finalizationHook?: GracefulFinalizationHook;
  readonly sink: RuntimeHarnessTelemetrySink;
}

/**
 * Subscribe a single TUI/Console telemetry sink to all budget, hygiene, diff-scope,
 * and graceful-finalization runtime events. Returns a disposer function.
 */
export function wireRuntimeHarnessTelemetry(
  options: RuntimeHarnessTelemetryOptions,
): () => void {
  const unsubscribes: Array<() => void> = [];
  if (options.budgetGovernor) {
    unsubscribes.push(options.budgetGovernor.subscribe((ev) => options.sink(ev)));
  }
  if (options.hygieneGuard) {
    unsubscribes.push(options.hygieneGuard.subscribe((ev) => options.sink(ev)));
  }
  if (options.diffScopeGuard) {
    unsubscribes.push(options.diffScopeGuard.subscribe((ev) => options.sink(ev)));
  }
  if (options.finalizationHook) {
    unsubscribes.push(options.finalizationHook.subscribe((ev) => options.sink(ev)));
  }
  return () => {
    for (const unsub of unsubscribes) {
      unsub();
    }
  };
}

export function createGracefulFinalizationHook(
  options?: GracefulFinalizationHookOptions,
): GracefulFinalizationHook {
  return new GracefulFinalizationHook(options);
}
