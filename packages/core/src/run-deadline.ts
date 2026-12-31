import { ownField } from "./own-fields.js";

/**
 * A run's wall-clock deadline: `{ inMs }` (from the start of the run) or `{ at }` (epoch milliseconds). `now` is a
 * clock seam for tests; it defaults to `Date.now`.
 */
export type OmegaRunDeadline =
  | { readonly inMs: number; readonly at?: undefined; readonly now?: () => number }
  | { readonly at: number; readonly inMs?: undefined; readonly now?: () => number };

/** The toggles a deadline carries. The finish message is on once `deadline` is set. */
export interface OmegaRunDeadlineToggles {
  /** The single "finish" system message at 90%. Default on. */
  readonly deadlineFinishNudge?: boolean;
}

/**
 * What a deadline did to a run, counted as it happens. The caller passes this object as `deadlineCounters`; the run zeroes it
 * when it starts and updates it after each count, so it is complete even when the run rejects.
 */
export interface OmegaRunDeadlineCounters {
  /** 1 once the finish message was sent, else 0. */
  deadlineNudgeFired: number;
}

export const DEADLINE_NUDGE_AT = 0.9;
export const DEADLINE_FINISH_NOW = "Finish now: give your final answer or run your last command.";

/** What the loop reads each turn; every method is cheap and pure apart from the one-shot nudge. */
export interface RunDeadlineState {
  /** The finish text once at 90% (then `undefined`), or `undefined` before it or when the nudge is off. */
  takeNudge(): string | undefined;
  /** True once the deadline has passed: the loop then ends the run with its best answer so far. */
  endsRun(): boolean;
}

function toggle(options: unknown, key: keyof OmegaRunDeadlineToggles): boolean | undefined {
  const value = ownField(options, key);
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`${key} must be a boolean.`);
  return value;
}

/**
 * Reads the run's `deadline` option as own fields and returns its state, or `undefined` when no deadline is set (the
 * run is then unchanged). Throws a TypeError or RangeError before any model call for a bad value.
 */
export function createRunDeadline(options: unknown): RunDeadlineState | undefined {
  const deadline = ownField(options, "deadline");
  const nudge = toggle(options, "deadlineFinishNudge");
  if (deadline === undefined) return undefined;
  if (typeof deadline !== "object" || deadline === null || Array.isArray(deadline)) throw new TypeError("deadline must be an object.");
  const inMs = ownField(deadline, "inMs");
  const at = ownField(deadline, "at");
  const clock = ownField(deadline, "now") ?? Date.now;
  if (typeof clock !== "function") throw new TypeError("deadline.now must be a function.");
  if ((inMs === undefined) === (at === undefined)) throw new TypeError("deadline must set exactly one of inMs or at.");
  const value = inMs ?? at;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`deadline.${inMs === undefined ? "at" : "inMs"} must be a positive finite number.`);
  }
  const startedAt = clock();
  const endsAt = inMs === undefined ? value : startedAt + value;
  const total = endsAt - startedAt;
  if (!(total > 0)) throw new RangeError("deadline.at must be after the start of the run.");
  const used = (): number => (clock() - startedAt) / total;
  const nudgeOn = nudge ?? true;
  const sink = ownField(options, "deadlineCounters");
  if (sink !== undefined && (typeof sink !== "object" || sink === null || Array.isArray(sink))) throw new TypeError("deadlineCounters must be an object.");
  const counters = sink as OmegaRunDeadlineCounters | undefined;
  if (counters !== undefined) counters.deadlineNudgeFired = 0;
  let nudged = false;
  return registerRunDeadlineSpan({
    takeNudge() {
      if (!nudgeOn || nudged || used() < DEADLINE_NUDGE_AT) return undefined;
      nudged = true;
      if (counters !== undefined) counters.deadlineNudgeFired = 1;
      return DEADLINE_FINISH_NOW;
    },
    // Once the deadline has passed, the run ends and the answer in hand is delivered.
    endsRun: () => endsAt - clock() <= 0
  }, endsAt, total, () => clock());
}

import { registerRunDeadlineSpan } from "./tool-run-deadline.js";
