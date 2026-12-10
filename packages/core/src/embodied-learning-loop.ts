/**
 * `omega-embodied-learning-loop/v0`
 *
 * The EMBODIED LEARNING LOOP: the self-improvement feed that turns task outcomes into
 * carried-forward lessons, FAIL-CLOSED, composing the REAL organs.
 *
 * Design principles:
 *   - DEFAULT-OFF: the loop is disabled unless `enabled: true` is passed explicitly.
 *   - FAIL-CLOSED: when in doubt, DROP. No lesson → nothing captured. Redaction gate
 *     rejection → dropped. The loop never leaks task-private content.
 *   - COMPOSING, NOT REIMPLEMENTING: `benchmarkOutcomeToLearningExperience` from
 *     benchmark-learning-bridge does the shape-mapping; `runOmegaSelfLearningLoop` from
 *     self-learning-loop is available for weight-training runs. This module wires them,
 *     it does not duplicate their logic.
 *   - INJECTED SINK: the learning/memory write port is injected, not hard-wired. Tests
 *     pass a deterministic in-memory sink; production passes the engine's `captureExperience`.
 *   - DETERMINISTIC: same outcome + same sink → identical capture decision (toEqual passes).
 *   - GOVERNED: every captured experience carries `benchmarkPrivate:true` (from the bridge),
 *     which the learning engine routes to REVIEW — never auto-promoted.
 */

import type { BenchmarkTaskOutcome, BenchmarkLearningBridgeOptions } from "./benchmark-learning-bridge.js";
import { benchmarkOutcomeToLearningExperience } from "./benchmark-learning-bridge.js";
import type { LearningExperience } from "./learning.js";
import type { JsonObject } from "./types.js";

export const OMEGA_EMBODIED_LEARNING_LOOP_PROTOCOL = "omega-embodied-learning-loop/v0" as const;

/**
 * Injected write port for captured experiences. The loop writes exactly one entry per
 * generalizable, redacted lesson; callers decide what to do with it (store, propagate,
 * forward to the self-learning loop, etc.). This is the seam between the loop and any
 * downstream learning engine — no hard dependency on a specific store.
 */
export interface EmbodiedLearningSink {
  /**
   * Called once per captured experience. Must be deterministic: same experience → same
   * stored state. Called at most once per `captureOutcome` call (fail-closed: never called
   * if the experience is dropped).
   */
  capture(experience: LearningExperience): Promise<void> | void;
}

/**
 * Read-only view of what the loop has carried forward. Surfaced by `summarizeLearned()`.
 * The list is ordered by capture order (oldest first) and contains only the generalizable,
 * redacted experiences that passed the fail-closed gate — never raw task content.
 */
export interface EmbodiedLearningView {
  readonly protocol: typeof OMEGA_EMBODIED_LEARNING_LOOP_PROTOCOL;
  /** How many experiences have been captured (never drops, never raw task content). */
  readonly capturedCount: number;
  /**
   * The carried-forward lessons. Each entry is the exact `LearningExperience` shape that was
   * passed to the sink — sourced from `benchmarkOutcomeToLearningExperience`, not hand-rolled.
   */
  readonly experiences: readonly LearningExperience[];
}

/**
 * Options for the embodied learning loop. All fields are optional; the loop is default-OFF.
 */
export interface EmbodiedLearningLoopOptions {
  /**
   * Master enable switch (default: false). The loop is OFF unless this is explicitly `true`.
   * Fail-closed: even a missing/undefined `enabled` means OFF.
   */
  readonly enabled?: boolean;
  /**
   * Additional redaction predicate injected ON TOP of the bridge's built-in `isRedacted` check.
   * Return `true` if the lesson is safe (generalizable, no task-private content).
   * Return `false` to DROP (fail-closed). When absent, the bridge's own gate is the only guard.
   * The bridge's gate (benchmarkPrivate review-gate + its own `isRedacted`) is ALWAYS applied
   * regardless of this field — this is an additional layer.
   */
  readonly isRedacted?: (lesson: string) => boolean;
  /**
   * Bridge options forwarded to `benchmarkOutcomeToLearningExperience` (source label, etc.).
   * The `isRedacted` above is composed with `bridgeOptions.isRedacted` if both are present:
   * both must return `true` for the lesson to be captured (AND — fail-closed).
   */
  readonly bridgeOptions?: Omit<BenchmarkLearningBridgeOptions, "isRedacted">;
}

/**
 * Outcome of a single `captureOutcome` call. Describes what happened at the gate.
 */
export interface EmbodiedCaptureOutcome {
  /** Whether the experience was captured into the sink. */
  readonly captured: boolean;
  /**
   * Why the experience was NOT captured (only present when `captured === false`).
   * Never present when `captured === true`.
   */
  readonly droppedReason?: "disabled" | "no-lesson" | "redaction-gate" | "bridge-no-experience";
  /**
   * The experience that was captured (present only when `captured === true`).
   * Shaped by `benchmarkOutcomeToLearningExperience` — the real bridge, not a hand-rolled object.
   */
  readonly experience?: LearningExperience;
}

/**
 * The EMBODIED LEARNING LOOP: turns task outcomes into carried-forward lessons.
 *
 * - Instantiate once per agent/session.
 * - Call `captureOutcome(taskOutcome, sink)` after each benchmark task.
 * - Call `summarizeLearned()` to surface what has been carried forward.
 *
 * Thread-safety: not thread-safe (single-agent, single-session use). Do not share across
 * concurrent agents without wrapping.
 */
export class EmbodiedLearningLoop {
  private readonly options: EmbodiedLearningLoopOptions;
  private readonly captured: LearningExperience[] = [];

  constructor(options: EmbodiedLearningLoopOptions = {}) {
    this.options = options;
  }

  /**
   * Map a benchmark task outcome through the fail-closed bridge and — if a generalizable,
   * redacted lesson emerges — write it to the injected sink and carry it forward.
   *
   * Fail-closed contract:
   *   1. Loop is OFF (`enabled !== true`) → drop immediately (`droppedReason: "disabled"`).
   *   2. No lesson on the outcome → drop (`droppedReason: "no-lesson"`).
   *   3. The outer `isRedacted` gate (if provided) returns false → drop
   *      (`droppedReason: "redaction-gate"`).
   *   4. `benchmarkOutcomeToLearningExperience` returns `undefined` (its own built-in gate
   *      rejected the lesson) → drop (`droppedReason: "bridge-no-experience"`).
   *   5. Otherwise → capture into sink exactly once + carry forward.
   */
  async captureOutcome(
    taskOutcome: BenchmarkTaskOutcome,
    sink: EmbodiedLearningSink
  ): Promise<EmbodiedCaptureOutcome> {
    // Gate 1: default-OFF
    if (this.options.enabled !== true) {
      return { captured: false, droppedReason: "disabled" };
    }

    // Gate 2: fail-closed outer redaction predicate (applied BEFORE calling the bridge, so
    // the bridge never even sees a lesson the outer predicate would reject).
    const lesson = (taskOutcome.lesson ?? "").trim();
    if (lesson.length === 0) {
      // No lesson at all — the bridge would also drop this, but we short-circuit here for
      // a precise droppedReason.
      return { captured: false, droppedReason: "no-lesson" };
    }

    // Gate 3: outer isRedacted predicate (additional fail-closed layer on top of the bridge).
    if (this.options.isRedacted !== undefined && !this.options.isRedacted(lesson)) {
      return { captured: false, droppedReason: "redaction-gate" };
    }

    // Gate 4: compose the outer predicate with the bridge options so the bridge applies its
    // own gate + the outer predicate together (both must pass — AND semantics, fail-closed).
    const bridgeOptions: BenchmarkLearningBridgeOptions = {
      ...this.options.bridgeOptions,
      // If an outer isRedacted is present, AND it with any pre-existing bridge isRedacted.
      // Since we already checked the outer predicate above (and it passed), we can simply
      // forward the outer predicate here as well, to ensure the bridge also sees it.
      ...(this.options.isRedacted !== undefined
        ? { isRedacted: this.options.isRedacted }
        : {})
    };

    // Gate 4 (continued): call the REAL bridge — not reimplemented here.
    const experience = benchmarkOutcomeToLearningExperience(taskOutcome, bridgeOptions);
    if (experience === undefined) {
      return { captured: false, droppedReason: "bridge-no-experience" };
    }

    // All gates passed — capture into the sink exactly once.
    await sink.capture(experience);
    this.captured.push(experience);

    return { captured: true, experience };
  }

  /**
   * Read-only view of what has been carried forward. The list is ordered by capture order
   * and contains only generalizable, redacted experiences — never raw task content.
   */
  summarizeLearned(): EmbodiedLearningView {
    return {
      protocol: OMEGA_EMBODIED_LEARNING_LOOP_PROTOCOL,
      capturedCount: this.captured.length,
      experiences: [...this.captured]
    };
  }
}

/**
 * Factory helper: create an `EmbodiedLearningLoop` with `enabled: true` and an optional
 * additional redaction predicate. This is the conventional way to opt in to the loop.
 */
export function createEmbodiedLearningLoop(
  options: Omit<EmbodiedLearningLoopOptions, "enabled"> = {}
): EmbodiedLearningLoop {
  return new EmbodiedLearningLoop({ ...options, enabled: true });
}

/**
 * An in-memory `EmbodiedLearningSink` for testing and deterministic dry-runs.
 * Captures experiences in insertion order; read them back via `.captured`.
 */
export class InMemoryEmbodiedLearningSink implements EmbodiedLearningSink {
  readonly captured: LearningExperience[] = [];

  capture(experience: LearningExperience): void {
    this.captured.push(experience);
  }
}

/**
 * A no-op `EmbodiedLearningSink` that discards every experience. Useful for governance
 * dry-runs where the caller only wants the `EmbodiedCaptureOutcome` (to audit the
 * fail-closed gate) without persisting anything.
 */
export class DevNullEmbodiedLearningSink implements EmbodiedLearningSink {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  capture(_experience: LearningExperience): void {
    /* intentionally empty — fail-closed noop */
  }
}

/**
 * Derive a concise human-readable label for a carried-forward lesson (for surface/UI use).
 * Uses the experience's `lesson`, `correction`, or `summary` in that order of preference.
 */
export function embodiedLessonLabel(experience: LearningExperience): string {
  return experience.lesson ?? experience.correction ?? experience.summary;
}

/**
 * Type guard: is this object an `EmbodiedLearningView`?
 */
export function isEmbodiedLearningView(value: unknown): value is EmbodiedLearningView {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as JsonObject)["protocol"] === OMEGA_EMBODIED_LEARNING_LOOP_PROTOCOL &&
    typeof (value as JsonObject)["capturedCount"] === "number" &&
    Array.isArray((value as JsonObject)["experiences"])
  );
}
