/**
 * Wall-clock & turn budget governor with adaptive reasoning-effort scheduling.
 *
 * Tracks elapsed wall-clock time and turn consumption across four execution phases
 * (`explore` -> `implement` -> `verify` -> `finalize`), dynamically scales reasoning
 * effort by turn kind and remaining budget, and emits `budget:phase_shift` telemetry
 * events for runtime/TUI/Console consumers.
 */

export type BudgetPhase = "explore" | "implement" | "verify" | "finalize";

export type ReasoningEffortLevel = "low" | "medium" | "high" | "max";

export type TurnKind =
  | "inspect"
  | "search"
  | "plan"
  | "edit"
  | "debug"
  | "verify"
  | "finalize";

export interface BudgetPhaseShiftEvent {
  readonly type: "budget:phase_shift";
  readonly timestampMs: number;
  readonly previousPhase: BudgetPhase;
  readonly nextPhase: BudgetPhase;
  readonly elapsedMs: number;
  readonly remainingMs: number;
  readonly wallClockRatio: number;
  readonly turnRatio: number;
  readonly effectiveRatio: number;
  readonly turnsCompleted: number;
  readonly hasEdited: boolean;
  readonly recommendedMaxEffort: ReasoningEffortLevel;
}

export interface BudgetEditNudgeEvent {
  readonly type: "budget:edit_nudge";
  readonly timestampMs: number;
  readonly elapsedMs: number;
  readonly remainingMs: number;
  readonly effectiveRatio: number;
  readonly turnsCompleted: number;
}

export type TimeBudgetEvent = BudgetPhaseShiftEvent | BudgetEditNudgeEvent;

export type TimeBudgetListener = (event: TimeBudgetEvent) => void;

export interface TimeBudgetGovernorOptions {
  /** Total wall-clock budget in milliseconds. Defaults to 900_000 (15 minutes). */
  readonly wallClockBudgetMs?: number;
  /** Optional turn-count ceiling. When omitted, phase transitions use wall-clock time only. */
  readonly maxTurns?: number;
  /** Maximum reasoning effort permitted during high-value turns. Defaults to "max". */
  readonly maxEffort?: ReasoningEffortLevel;
  /** Minimum reasoning effort floor. Defaults to "low". */
  readonly minEffort?: ReasoningEffortLevel;
  /** Budget fraction at which an edit nudge fires if no edits have been made. Defaults to 0.40. */
  readonly editNudgeThreshold?: number;
  /** Budget fraction at which execution shifts to verification. Defaults to 0.70. */
  readonly verifyThreshold?: number;
  /** Budget fraction at which execution shifts to finalization. Defaults to 0.85. */
  readonly finalizeThreshold?: number;
  /** Injectable monotonic/wall clock returning epoch ms. Defaults to Date.now. */
  readonly now?: () => number;
}

export interface TimeBudgetSnapshot {
  readonly phase: BudgetPhase;
  readonly elapsedMs: number;
  readonly remainingMs: number;
  readonly wallClockBudgetMs: number;
  readonly wallClockRatio: number;
  readonly turnsCompleted: number;
  readonly maxTurns: number | null;
  readonly turnRatio: number;
  readonly effectiveRatio: number;
  readonly hasEdited: boolean;
  readonly editNudgeIssued: boolean;
  readonly allowOptionalFalsifier: boolean;
  readonly recommendedMaxEffort: ReasoningEffortLevel;
}

const EFFORT_ORDER: readonly ReasoningEffortLevel[] = ["low", "medium", "high", "max"];

function clampEffort(
  level: ReasoningEffortLevel,
  minEffort: ReasoningEffortLevel,
  maxEffort: ReasoningEffortLevel,
): ReasoningEffortLevel {
  const idx = EFFORT_ORDER.indexOf(level);
  const minIdx = EFFORT_ORDER.indexOf(minEffort);
  const maxIdx = EFFORT_ORDER.indexOf(maxEffort);
  const clamped = Math.max(minIdx, Math.min(maxIdx, idx));
  return EFFORT_ORDER[clamped] ?? "medium";
}

function stepDownEffort(
  level: ReasoningEffortLevel,
  steps: number,
  minEffort: ReasoningEffortLevel,
): ReasoningEffortLevel {
  const idx = EFFORT_ORDER.indexOf(level);
  const minIdx = EFFORT_ORDER.indexOf(minEffort);
  const next = Math.max(minIdx, idx - steps);
  return EFFORT_ORDER[next] ?? minEffort;
}

export class TimeBudgetGovernor {
  private readonly wallClockBudgetMs: number;
  private readonly maxTurns: number | null;
  private readonly maxEffort: ReasoningEffortLevel;
  private readonly minEffort: ReasoningEffortLevel;
  private readonly editNudgeThreshold: number;
  private readonly verifyThreshold: number;
  private readonly finalizeThreshold: number;
  private readonly now: () => number;
  private readonly startedAtMs: number;
  private readonly listeners = new Set<TimeBudgetListener>();

  private phase: BudgetPhase = "explore";
  private turnsCompleted = 0;
  private hasEdited = false;
  private editNudgeIssued = false;

  constructor(options: TimeBudgetGovernorOptions = {}) {
    const budgetMs = options.wallClockBudgetMs ?? 900_000;
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
      throw new RangeError(`wallClockBudgetMs must be a positive finite number, got ${String(budgetMs)}`);
    }
    if (options.maxTurns !== undefined && (!Number.isInteger(options.maxTurns) || options.maxTurns <= 0)) {
      throw new RangeError(`maxTurns must be a positive integer, got ${String(options.maxTurns)}`);
    }
    const editNudge = options.editNudgeThreshold ?? 0.4;
    const verify = options.verifyThreshold ?? 0.7;
    const finalize = options.finalizeThreshold ?? 0.85;
    if (!(editNudge > 0 && editNudge < verify && verify < finalize && finalize <= 1)) {
      throw new RangeError(
        `Thresholds must satisfy 0 < editNudge (${editNudge}) < verify (${verify}) < finalize (${finalize}) <= 1`,
      );
    }

    this.wallClockBudgetMs = budgetMs;
    this.maxTurns = options.maxTurns ?? null;
    this.maxEffort = options.maxEffort ?? "max";
    this.minEffort = options.minEffort ?? "low";
    if (EFFORT_ORDER.indexOf(this.minEffort) > EFFORT_ORDER.indexOf(this.maxEffort)) {
      throw new RangeError(`minEffort (${this.minEffort}) cannot exceed maxEffort (${this.maxEffort})`);
    }
    this.editNudgeThreshold = editNudge;
    this.verifyThreshold = verify;
    this.finalizeThreshold = finalize;
    this.now = options.now ?? (() => Date.now());
    this.startedAtMs = this.now();
  }

  /** Subscribe to `budget:phase_shift` and `budget:edit_nudge` events. */
  subscribe(listener: TimeBudgetListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Record that the agent has performed at least one code/file edit. */
  markFirstEdit(): TimeBudgetSnapshot {
    this.hasEdited = true;
    return this.evaluate();
  }

  /** Record completion of one turn and re-evaluate phase & effort ceiling. */
  recordTurn(_kind?: TurnKind): TimeBudgetSnapshot {
    this.turnsCompleted += 1;
    return this.evaluate();
  }

  /** Re-evaluate current phase against elapsed time and turn count, emitting events on transitions. */
  evaluate(): TimeBudgetSnapshot {
    const timestampMs = this.now();
    const elapsedMs = Math.max(0, timestampMs - this.startedAtMs);
    const remainingMs = Math.max(0, this.wallClockBudgetMs - elapsedMs);
    const wallClockRatio = Math.min(1, elapsedMs / this.wallClockBudgetMs);
    const turnRatio = this.maxTurns !== null ? Math.min(1, this.turnsCompleted / this.maxTurns) : 0;
    const effectiveRatio = Math.max(wallClockRatio, turnRatio);

    const nextPhase = this.computePhase(effectiveRatio);
    if (nextPhase !== this.phase) {
      const previousPhase = this.phase;
      this.phase = nextPhase;
      this.emit({
        type: "budget:phase_shift",
        timestampMs,
        previousPhase,
        nextPhase,
        elapsedMs,
        remainingMs,
        wallClockRatio,
        turnRatio,
        effectiveRatio,
        turnsCompleted: this.turnsCompleted,
        hasEdited: this.hasEdited,
        recommendedMaxEffort: this.computePhaseMaxEffort(nextPhase),
      });
    }

    if (!this.hasEdited && !this.editNudgeIssued && effectiveRatio >= this.editNudgeThreshold) {
      this.editNudgeIssued = true;
      this.emit({
        type: "budget:edit_nudge",
        timestampMs,
        elapsedMs,
        remainingMs,
        effectiveRatio,
        turnsCompleted: this.turnsCompleted,
      });
    }

    return this.buildSnapshot(elapsedMs, remainingMs, wallClockRatio, turnRatio, effectiveRatio);
  }

  /** Return the current budget snapshot (after refreshing wall-clock state). */
  getSnapshot(): TimeBudgetSnapshot {
    return this.evaluate();
  }

  /**
   * Recommend a reasoning-effort level for the upcoming turn based on turn kind and budget phase.
   *
   * - Routine inspection/search turns run at reduced effort to conserve wall-clock budget.
   * - High-value synthesis/editing/debugging turns use the phase ceiling.
   * - Verification (`>=70%`) and finalization (`>=85%`) progressively step effort down so
   *   the agent finishes cleanly instead of hitting hard timeouts.
   */
  recommendEffort(turnKind: TurnKind): ReasoningEffortLevel {
    const snapshot = this.evaluate();
    const ceiling = snapshot.recommendedMaxEffort;

    if (snapshot.phase === "finalize") {
      return clampEffort("medium", this.minEffort, ceiling);
    }

    switch (turnKind) {
      case "inspect":
      case "search": {
        const routine = stepDownEffort(ceiling, 1, this.minEffort);
        return clampEffort(routine, this.minEffort, "high");
      }
      case "verify": {
        const verifyLevel = snapshot.phase === "verify" ? stepDownEffort(ceiling, 1, this.minEffort) : ceiling;
        return clampEffort(verifyLevel, this.minEffort, ceiling);
      }
      case "finalize":
        return clampEffort("medium", this.minEffort, ceiling);
      case "plan":
      case "edit":
      case "debug":
        return clampEffort(ceiling, this.minEffort, this.maxEffort);
    }
  }

  /** Whether optional expensive post-verification passes (e.g. extra falsifier loops) should run. */
  shouldRunOptionalPasses(): boolean {
    return this.evaluate().allowOptionalFalsifier;
  }

  /**
   * Build a concise, general runtime directive when phase or edit-progress requires steering,
   * or `null` when execution is proceeding normally within early budget.
   */
  buildPromptDirective(): string | null {
    const snap = this.evaluate();
    const pct = Math.round(snap.effectiveRatio * 100);
    const remSec = Math.round(snap.remainingMs / 1000);

    if (snap.phase === "finalize") {
      return (
        `[Budget: ${pct}% used, ~${remSec}s remaining — FINALIZE phase] ` +
        `Stop exploratory work and new refactors. Run a quick targeted sanity check, ` +
        `verify git status/diff contains only intended edits, and conclude cleanly.`
      );
    }

    if (snap.phase === "verify") {
      return (
        `[Budget: ${pct}% used, ~${remSec}s remaining — VERIFY phase] ` +
        `Prioritize targeted regression tests for modified modules and clean up any stray diff hunks. ` +
        `Avoid broad rewrites or full-repository test suites.`
      );
    }

    if (!snap.hasEdited && snap.effectiveRatio >= this.editNudgeThreshold) {
      return (
        `[Budget: ${pct}% used, ~${remSec}s remaining — no edits recorded yet] ` +
        `Synthesize your current findings into a minimal hypothesis and begin implementing your fix ` +
        `so sufficient budget remains for verification.`
      );
    }

    return null;
  }

  private computePhase(effectiveRatio: number): BudgetPhase {
    if (effectiveRatio >= this.finalizeThreshold) {
      return "finalize";
    }
    if (effectiveRatio >= this.verifyThreshold) {
      return "verify";
    }
    if (this.hasEdited) {
      return "implement";
    }
    return "explore";
  }

  private computePhaseMaxEffort(phase: BudgetPhase): ReasoningEffortLevel {
    switch (phase) {
      case "explore":
      case "implement":
        return this.maxEffort;
      case "verify":
        return stepDownEffort(this.maxEffort, 1, this.minEffort);
      case "finalize":
        return stepDownEffort(this.maxEffort, 2, this.minEffort);
    }
  }

  private buildSnapshot(
    elapsedMs: number,
    remainingMs: number,
    wallClockRatio: number,
    turnRatio: number,
    effectiveRatio: number,
  ): TimeBudgetSnapshot {
    const recommendedMaxEffort = this.computePhaseMaxEffort(this.phase);
    return {
      phase: this.phase,
      elapsedMs,
      remainingMs,
      wallClockBudgetMs: this.wallClockBudgetMs,
      wallClockRatio,
      turnsCompleted: this.turnsCompleted,
      maxTurns: this.maxTurns,
      turnRatio,
      effectiveRatio,
      hasEdited: this.hasEdited,
      editNudgeIssued: this.editNudgeIssued,
      allowOptionalFalsifier: this.phase === "explore" || this.phase === "implement",
      recommendedMaxEffort,
    };
  }

  private emit(event: TimeBudgetEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export function createTimeBudgetGovernor(
  options?: TimeBudgetGovernorOptions,
): TimeBudgetGovernor {
  return new TimeBudgetGovernor(options);
}
