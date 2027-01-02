/**
 * @module tool-time-budget
 *
 * How long a tool call may take in a run that has a deadline.
 *
 * A tool's own limit (60 s, 300 s, ...) knows nothing of the run around it. A command started with 90 s left and a limit of
 * 300 s holds the run past its deadline, and whoever set the deadline then stops the run in the middle of the call, with
 * nothing saved and no answer. So each call's limit is cut to the time left, less a reserve at the end of the run for the
 * final answer:
 *
 *     max(minToolTimeoutMs, remainingBudgetMs - finalizationReserveMs)
 *
 * The floor keeps a short last step possible, such as copying a result into place, once the reserve has begun.
 */

/** The least time a call gets while the run still has time left, in milliseconds; a run with a short reserve uses half of it. */
export const DEFAULT_MIN_TOOL_TIMEOUT_MS = 5_000;

/** The time a run has left, as one tool call sees it. All values are milliseconds. */
export interface ToolTimeBudget {
  /** Until the run's deadline; 0 or less once it has passed. */
  readonly remainingBudgetMs: number;
  /** The end of the run that is kept for the final answer. */
  readonly finalizationReserveMs: number;
  /** The least time a call gets, however little is left before the reserve. */
  readonly minToolTimeoutMs: number;
}

/** The limit one call runs with. */
export interface ToolTimeoutDecision {
  /** The limit in milliseconds; undefined when the call asked for none and the run has no deadline. */
  readonly timeoutMs: number | undefined;
  /** The run's deadline set this limit: the call asked for more, or for no limit at all. */
  readonly clamped: boolean;
}

/** What a tool result says about the run's time (`ToolResult.metadata.timeBudget`, and `timeBudget` in a command's result). */
export interface ToolTimeBudgetNotice {
  /** Milliseconds the run had left when the call ended. */
  readonly remainingBudgetMs: number;
  /** The end of the run that is kept for the final answer, in milliseconds. */
  readonly finalizationReserveMs: number;
  /** The most a call started now would get, in milliseconds; 0 once the deadline has passed. */
  readonly nextToolTimeoutMs: number;
  /** `approaching`: the reserve begins soon. `reserve`: it has begun. `cut`: the deadline ended this call early. */
  readonly phase: "approaching" | "reserve" | "cut";
  /** The same in one or two sentences, for the model. */
  readonly message: string;
}

function finite(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new RangeError(`${name} must be a finite number of milliseconds.`);
  return value;
}

/**
 * The most a tool call may take: `max(minToolTimeoutMs, remainingBudgetMs - finalizationReserveMs)`, in whole milliseconds.
 *
 * @throws RangeError - When a value is not finite, or the reserve or the floor is negative.
 */
export function toolTimeoutCeilingMs(budget: ToolTimeBudget): number {
  const remaining = finite(budget.remainingBudgetMs, "remainingBudgetMs");
  const reserve = finite(budget.finalizationReserveMs, "finalizationReserveMs");
  const floor = finite(budget.minToolTimeoutMs, "minToolTimeoutMs");
  if (reserve < 0 || floor < 0)
    throw new RangeError("finalizationReserveMs and minToolTimeoutMs must not be negative.");
  return Math.max(floor, Math.floor(remaining - reserve));
}

/**
 * The limit a call runs with. Without a `budget` (the run has no deadline) it is the one the call asked for, unchanged.
 *
 * @param requestedMs - The call's own limit; undefined, 0 or less means that it has none.
 * @param budget - The time the run has left, or undefined for a run without a deadline.
 */
export function clampToolTimeoutMs(
  requestedMs: number | undefined,
  budget: ToolTimeBudget | undefined,
): ToolTimeoutDecision {
  if (budget === undefined) return { timeoutMs: requestedMs, clamped: false };
  const ceiling = toolTimeoutCeilingMs(budget);
  if (requestedMs !== undefined && requestedMs > 0 && requestedMs <= ceiling)
    return { timeoutMs: requestedMs, clamped: false };
  return { timeoutMs: ceiling, clamped: true };
}

/** Whether a call may still start: the deadline has not passed, and the reserve or the floor leaves it some time. */
export function toolMayStart(budget: ToolTimeBudget): boolean {
  return budget.remainingBudgetMs > 0 && toolTimeoutCeilingMs(budget) > 0;
}

/**
 * The time budget in a tool's context, or undefined when the context has no deadline. Without `minToolTimeoutMs` there is no
 * floor, so a call in the reserve may not start ({@link toolMayStart}).
 *
 * @throws RangeError - When the deadline, the reserve or the floor is not a finite number, or a reserve or floor is negative.
 */
export function toolTimeBudgetOf(
  context: {
    readonly deadlineAtMs?: number;
    readonly commandTimeoutReserveMs?: number;
    readonly minToolTimeoutMs?: number;
  },
  now: number = Date.now(),
): ToolTimeBudget | undefined {
  if (context.deadlineAtMs === undefined) return undefined;
  const reserve = context.commandTimeoutReserveMs ?? 120_000;
  const floor = context.minToolTimeoutMs ?? 0;
  if (
    !Number.isFinite(context.deadlineAtMs) ||
    !Number.isFinite(reserve) ||
    reserve < 0 ||
    !Number.isFinite(floor) ||
    floor < 0
  ) {
    throw new RangeError("Invalid command deadline or reserve.");
  }
  return {
    remainingBudgetMs: context.deadlineAtMs - now,
    finalizationReserveMs: reserve,
    minToolTimeoutMs: floor,
  };
}

const seconds = (ms: number): string => `${Math.max(0, Math.round(ms / 1_000))} s`;

/**
 * What to say about the run's time after a call, or undefined while there is plenty: from twice the reserve on, and always
 * after a call that the deadline ended early.
 *
 * @param budget - The time left when the call ended.
 * @param cut - The call ran into a limit that the deadline had set.
 */
export function toolTimeBudgetNotice(
  budget: ToolTimeBudget,
  cut = false,
): ToolTimeBudgetNotice | undefined {
  const { remainingBudgetMs, finalizationReserveMs } = budget;
  const inReserve = remainingBudgetMs <= finalizationReserveMs;
  if (!cut && !inReserve && remainingBudgetMs > 2 * finalizationReserveMs) return undefined;
  const next = toolMayStart(budget) ? toolTimeoutCeilingMs(budget) : 0;
  const left = inReserve
    ? `About ${seconds(remainingBudgetMs)} of this run are left: the time kept for the final answer.`
    : `About ${seconds(remainingBudgetMs)} of this run are left, and the last ${seconds(finalizationReserveMs)} are kept for the final answer.`;
  const then = inReserve
    ? "Save the best result you have now and give your final answer."
    : `Save the best result you have before you go on; a call started now gets at most ${seconds(next)}.`;
  return {
    remainingBudgetMs: Math.max(0, Math.round(remainingBudgetMs)),
    finalizationReserveMs: Math.round(finalizationReserveMs),
    nextToolTimeoutMs: next,
    phase: cut ? "cut" : inReserve ? "reserve" : "approaching",
    message: `${cut ? "The run's deadline ended this call early. " : ""}${left} ${then}`,
  };
}
