/**
 * Incremental reveal cadence (ST1a) with two-gear adaptive draining and hysteresis (Codex pattern):
 *
 *  - `Smooth` gear: advances 1 complete line per tick (`STREAM_REVEAL_CADENCE_MS = 45ms`), or by
 *    one word on an unterminated tail line, giving a calm live reading cadence without repainting
 *    on every sub-frame delta.
 *  - `CatchUp` gear: enters when queued complete lines >= 8 OR oldest unrevealed line age >= 120ms,
 *    draining the entire committed line backlog in 1 tick so fast models never fall seconds behind.
 *  - Hysteresis prevents gear flapping: exits `CatchUp` only when `queued <= 2 && oldest <= 40ms`
 *    sustained for `250ms` (`REVEAL_CATCH_UP_EXIT_HOLD_MS`), and enforces a `250ms` re-entry
 *    cooldown (`REVEAL_CATCH_UP_REENTER_COOLDOWN_MS`) unless backlog is severe (`>= 64 lines` or
 *    `>= 300ms`).
 *
 * Pure + testable; components hold the timer/policy ref.
 */

/** Default live cadence (ms per whole-line reveal in Smooth gear). */
export const STREAM_REVEAL_CADENCE_MS = 45;

/** Enter CatchUp gear when at least this many complete lines are waiting. */
export const REVEAL_CATCH_UP_ENTER_LINES = 8;
/** Enter CatchUp gear when the oldest unrevealed complete line has waited at least this long (ms). */
export const REVEAL_CATCH_UP_ENTER_AGE_MS = 120;
/** Calm depth ceiling required to begin counting down CatchUp exit hold. */
export const REVEAL_CATCH_UP_EXIT_LINES = 2;
/** Calm age ceiling (ms) required to begin counting down CatchUp exit hold. */
export const REVEAL_CATCH_UP_EXIT_AGE_MS = 40;
/** How long calm conditions must hold continuously before exiting CatchUp back to Smooth (ms). */
export const REVEAL_CATCH_UP_EXIT_HOLD_MS = 250;
/** Cooldown after exiting CatchUp before re-entering on moderate backlog (ms). */
export const REVEAL_CATCH_UP_REENTER_COOLDOWN_MS = 250;
/** Severe backlog line threshold that bypasses re-entry cooldown immediately. */
export const REVEAL_CATCH_UP_SEVERE_LINES = 64;
/** Severe backlog age threshold (ms) that bypasses re-entry cooldown immediately. */
export const REVEAL_CATCH_UP_SEVERE_AGE_MS = 300;

export type RevealGear = "smooth" | "catch-up";

export interface AdvanceRevealInput {
  /** The whole assistant text accumulated so far. */
  readonly fullText: string;
  /** How many characters are already committed (revealed) to the view. */
  readonly committedLength: number;
  /** Current clock (ms). */
  readonly now: number;
  /** When the last commit advanced (ms); the cadence gates on `now - lastTickAt >= tickMs`. */
  readonly lastTickAt: number;
  /** The minimum interval between commits (ms). */
  readonly tickMs: number;
  /** When true, the stream has settled — commit everything at once (no lingering lag). */
  readonly streamEnded?: boolean;
}

export interface AdaptiveRevealState {
  readonly gear: RevealGear;
  /** Timestamp when the oldest currently unrevealed complete line was first observed waiting. */
  readonly oldestQueuedAt: number | undefined;
  /** Timestamp when calm exit conditions first became continuously true while in `catch-up`. */
  readonly exitHoldSince: number | undefined;
  /** Timestamp when the policy last exited `catch-up` back into `smooth` (re-entry cooldown). */
  readonly lastExitedCatchUpAt: number | undefined;
}

export interface AdaptiveRevealStepInput extends AdvanceRevealInput {
  readonly state: AdaptiveRevealState;
  /** Optional explicit oldest-queued timestamp override (useful for deterministic clock tests). */
  readonly oldestQueuedAt?: number | undefined;
}

export interface AdaptiveRevealDecision {
  readonly nextCommittedLength: number;
  readonly gear: RevealGear;
  readonly drainedLines: number;
  readonly state: AdaptiveRevealState;
}

export function createAdaptiveRevealState(): AdaptiveRevealState {
  return {
    gear: "smooth",
    oldestQueuedAt: undefined,
    exitHoldSince: undefined,
    lastExitedCatchUpAt: undefined,
  };
}

/** The end index (exclusive) of the next word after `from`: the char past the next space, else the end. */
function nextWordBoundary(text: string, from: number): number {
  const nextSpace = text.indexOf(" ", from);
  return nextSpace >= 0 ? nextSpace + 1 : text.length;
}

/** Count complete newline-terminated lines after `from`, and locate the exclusive end of the last one. */
function scanCompleteLines(
  text: string,
  from: number,
): { readonly count: number; readonly lastCompleteEnd: number } {
  let count = 0;
  let lastCompleteEnd = from;
  let idx = text.indexOf("\n", from);
  while (idx >= 0) {
    count += 1;
    lastCompleteEnd = idx + 1;
    idx = text.indexOf("\n", lastCompleteEnd);
  }
  return { count, lastCompleteEnd };
}

/**
 * Pure two-gear adaptive reveal step with hysteresis.
 * Never returns less than the clamped `committedLength` and never exceeds `fullText.length`.
 */
export function stepAdaptiveReveal(input: AdaptiveRevealStepInput): AdaptiveRevealDecision {
  const {
    fullText,
    committedLength,
    now,
    lastTickAt,
    tickMs,
    streamEnded = false,
    state,
    oldestQueuedAt: explicitOldestAt,
  } = input;
  const clamped = Math.min(Math.max(committedLength, 0), fullText.length);
  const { count: queuedLines, lastCompleteEnd } = scanCompleteLines(fullText, clamped);

  // Stream settled → drain everything immediately and return to smooth.
  if (streamEnded) {
    return {
      nextCommittedLength: fullText.length,
      gear: "smooth",
      drainedLines: queuedLines,
      state: createAdaptiveRevealState(),
    };
  }

  const trackedOldestAt =
    explicitOldestAt !== undefined
      ? explicitOldestAt
      : queuedLines > 0
        ? (state.oldestQueuedAt ?? now)
        : undefined;

  // Already caught up to the entire buffer.
  if (clamped >= fullText.length) {
    let gear = state.gear;
    let exitHoldSince = state.exitHoldSince;
    let lastExitedCatchUpAt = state.lastExitedCatchUpAt;
    if (gear === "catch-up") {
      const holdStart = exitHoldSince ?? now;
      if (now - holdStart >= REVEAL_CATCH_UP_EXIT_HOLD_MS) {
        gear = "smooth";
        exitHoldSince = undefined;
        lastExitedCatchUpAt = now;
      } else {
        exitHoldSince = holdStart;
      }
    }
    return {
      nextCommittedLength: fullText.length,
      gear,
      drainedLines: 0,
      state: { gear, oldestQueuedAt: undefined, exitHoldSince, lastExitedCatchUpAt },
    };
  }

  // Bounded cadence: hold until tick budget has elapsed, preserving oldest-queued tracking.
  if (now - lastTickAt < tickMs) {
    return {
      nextCommittedLength: clamped,
      gear: state.gear,
      drainedLines: 0,
      state: { ...state, oldestQueuedAt: trackedOldestAt },
    };
  }

  const oldestAgeMs = trackedOldestAt === undefined ? 0 : Math.max(0, now - trackedOldestAt);
  const isSevere =
    queuedLines >= REVEAL_CATCH_UP_SEVERE_LINES || oldestAgeMs >= REVEAL_CATCH_UP_SEVERE_AGE_MS;
  const shouldEnter =
    queuedLines >= REVEAL_CATCH_UP_ENTER_LINES || oldestAgeMs >= REVEAL_CATCH_UP_ENTER_AGE_MS;
  const isCalm =
    queuedLines <= REVEAL_CATCH_UP_EXIT_LINES && oldestAgeMs <= REVEAL_CATCH_UP_EXIT_AGE_MS;

  let gear: RevealGear = state.gear;
  let exitHoldSince = state.exitHoldSince;
  let lastExitedCatchUpAt = state.lastExitedCatchUpAt;

  if (gear === "smooth") {
    const inCooldown =
      lastExitedCatchUpAt !== undefined &&
      now - lastExitedCatchUpAt < REVEAL_CATCH_UP_REENTER_COOLDOWN_MS;
    if (isSevere || (shouldEnter && !inCooldown)) {
      gear = "catch-up";
      exitHoldSince = undefined;
    }
  } else {
    // Currently in catch-up: only exit after sustained calm for EXIT_HOLD_MS.
    if (isCalm) {
      const holdStart = exitHoldSince ?? now;
      if (now - holdStart >= REVEAL_CATCH_UP_EXIT_HOLD_MS) {
        gear = "smooth";
        exitHoldSince = undefined;
        lastExitedCatchUpAt = now;
      } else {
        exitHoldSince = holdStart;
      }
    } else {
      exitHoldSince = undefined;
    }
  }

  // In CatchUp gear, drain the entire committed line backlog in 1 tick.
  if (gear === "catch-up" && queuedLines > 0) {
    return {
      nextCommittedLength: lastCompleteEnd,
      gear,
      drainedLines: queuedLines,
      state: {
        gear,
        oldestQueuedAt: undefined,
        exitHoldSince,
        lastExitedCatchUpAt,
      },
    };
  }

  // Smooth gear (or CatchUp with only an unterminated trailing line): advance 1 complete line or 1 word.
  const nextNewline = fullText.indexOf("\n", clamped);
  if (nextNewline >= 0) {
    const nextCommitted = nextNewline + 1;
    const remainingComplete = scanCompleteLines(fullText, nextCommitted).count;
    return {
      nextCommittedLength: nextCommitted,
      gear,
      drainedLines: 1,
      state: {
        gear,
        oldestQueuedAt: remainingComplete > 0 ? trackedOldestAt : undefined,
        exitHoldSince,
        lastExitedCatchUpAt,
      },
    };
  }

  const nextCommitted = nextWordBoundary(fullText, clamped);
  return {
    nextCommittedLength: nextCommitted,
    gear,
    drainedLines: 0,
    state: {
      gear,
      oldestQueuedAt: undefined,
      exitHoldSince,
      lastExitedCatchUpAt,
    },
  };
}

/**
 * Stateful two-gear adaptive reveal policy wrapping {@link stepAdaptiveReveal}.
 * Components hold one instance per active turn and call `reset()` when a new segment begins.
 */
export class AdaptiveRevealPolicy {
  private current: AdaptiveRevealState = createAdaptiveRevealState();

  get gear(): RevealGear {
    return this.current.gear;
  }

  get state(): AdaptiveRevealState {
    return this.current;
  }

  reset(): void {
    this.current = createAdaptiveRevealState();
  }

  step(
    input: AdvanceRevealInput & { readonly oldestQueuedAt?: number | undefined },
  ): AdaptiveRevealDecision {
    const decision = stepAdaptiveReveal({ ...input, state: this.current });
    this.current = decision.state;
    return decision;
  }
}

/**
 * Compute the next committed length for the reveal cadence. Never returns less than the clamped current
 * commit (monotonic within a turn) and never exceeds `fullText.length`.
 */
export function advanceReveal(input: AdvanceRevealInput): number {
  const { fullText, committedLength, now, lastTickAt, tickMs, streamEnded = false } = input;
  const clamped = Math.min(Math.max(committedLength, 0), fullText.length);
  // Stream settled → reveal all of it immediately.
  if (streamEnded) {
    return fullText.length;
  }
  // Already caught up.
  if (clamped >= fullText.length) {
    return fullText.length;
  }
  // Bounded cadence: hold until the tick budget has elapsed since the last advance.
  if (now - lastTickAt < tickMs) {
    return clamped;
  }
  // Advance to the end of the next COMPLETE line (whole-line reveal — never a partial line).
  const nextNewline = fullText.indexOf("\n", clamped);
  if (nextNewline >= 0) {
    return nextNewline + 1;
  }
  // No newline ahead: the remainder is an unterminated tail line. Advance by one word so a long
  // newline-free stream still progresses (callers that must hold partial lines clamp on render).
  return nextWordBoundary(fullText, clamped);
}
