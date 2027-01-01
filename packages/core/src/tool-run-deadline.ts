/**
 * The run's wall-clock deadline as the tool context fields `deadlineAtMs` and `commandTimeoutReserveMs`.
 * Internal: the run deadline state registers its span here, and the runtime reads it when it builds a tool's context.
 */

/** A run's end (epoch ms), its total length (ms) and the clock both were read from. */
interface RunDeadlineSpan { readonly endsAt: number; readonly total: number; readonly now: () => number }

const RUN_DEADLINE_SPAN = new WeakMap<object, RunDeadlineSpan>();

const RESERVE_SHARE = 0.1;
const RESERVE_MIN_MS = 5_000;
const RESERVE_MAX_MS = 120_000;

/** Records the run's end (epoch ms) and total length (ms) for `state`, and returns `state`. `now` is the run's clock. */
export function registerRunDeadlineSpan<T extends object>(state: T, endsAt: number, total: number, now: () => number = Date.now): T {
  RUN_DEADLINE_SPAN.set(state, { endsAt, total, now });
  return state;
}

/** The span registered for `state`; undefined for none, or for one whose length is not a positive finite number. */
export function runDeadlineSpan(state: object | undefined): RunDeadlineSpan | undefined {
  const span = state === undefined ? undefined : RUN_DEADLINE_SPAN.get(state);
  return span !== undefined && Number.isFinite(span.total) && span.total > 0 ? span : undefined;
}

/**
 * The deadline fields a tool sees for a run with `state`. A run deadline gives `deadlineAtMs` (the earlier of the run's end
 * and the caller's own deadline) and a command reserve of a tenth of the run, between 5 s and 120 s and at most half the
 * run, so a short run still leaves room for a command. A reserve the caller sets wins. With no run deadline the result is
 * empty, and the caller's own fields stand as they are.
 */
export function toolRunDeadline(
  state: object | undefined,
  caller: { readonly deadlineAtMs?: number; readonly commandTimeoutReserveMs?: number }
): { readonly deadlineAtMs?: number; readonly commandTimeoutReserveMs?: number } {
  const span = runDeadlineSpan(state);
  if (span === undefined) return {};
  const callerDeadline = caller.deadlineAtMs;
  const deadlineAtMs = typeof callerDeadline === "number" && Number.isFinite(callerDeadline) ? Math.min(span.endsAt, callerDeadline) : span.endsAt;
  // A derived reserve takes at most half the run, so a run of a few seconds still leaves time for its commands.
  const derivedReserve = Math.min(Math.min(RESERVE_MAX_MS, Math.max(RESERVE_MIN_MS, Math.floor(span.total * RESERVE_SHARE))), Math.floor(span.total / 2));
  const commandTimeoutReserveMs = caller.commandTimeoutReserveMs ?? derivedReserve;
  return { deadlineAtMs, commandTimeoutReserveMs };
}

/** The limit of one command, from its context's deadline. */
export interface CommandTimeLimit {
  /** False once the deadline has passed, or the reserve has begun and the context sets no `minToolTimeoutMs`. */
  readonly mayStart: boolean;
  /** Milliseconds the command may run; 0 or less means no limit, as the caller asked, and only without a deadline. */
  readonly timeoutMs: number;
  /** The deadline set the limit: the command asked for more. */
  readonly clamped: boolean;
}

/**
 * The limit a command tool gives its command: the one it asked for, cut to what the run's deadline leaves.
 *
 * @throws RangeError - When the context's deadline, reserve or floor is not a valid number.
 */
export function commandTimeLimit(context: Pick<ToolExecutionContext, "deadlineAtMs" | "commandTimeoutReserveMs" | "minToolTimeoutMs" | "signal">, requestedMs: number): CommandTimeLimit {
  const budget = toolTimeBudgetOf(context);
  const { timeoutMs, clamped } = clampToolTimeoutMs(requestedMs, budget);
  if (budget === undefined) return { mayStart: true, timeoutMs: requestedMs, clamped: false };
  // A run that was stopped gets the sandbox's own answer to that, not a message about its time.
  return { mayStart: toolMayStart(budget) || context.signal?.aborted === true, timeoutMs: Math.max(1, timeoutMs ?? 1), clamped };
}

/** The result of a command that was not started, because the run has no time left for it. */
export const COMMAND_NOT_STARTED = { exitCode: 1, timedOut: true, stdout: "", stderr: "Command not started: deadline reserve exhausted." } as const;

/** What the result of a command says when the run's deadline ended it: a longer limit would not help. */
export const CUT_BY_DEADLINE = {
  timeoutCutByDeadline: true,
  timeoutHint: "The run's deadline ended this command, and a larger timeoutMs does not change that. Use what it printed, save the best result you have, and finish."
} as const;

import { clampToolTimeoutMs, toolMayStart, toolTimeBudgetOf } from "./tool-time-budget.js";
import type { ToolExecutionContext } from "./types.js";
