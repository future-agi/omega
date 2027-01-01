/**
 * One run's time, as its tool calls see it: the fields of their context, the limit each call runs with, and what their
 * results say once its end is near. The rule itself is in `tool-time-budget.ts`. Internal: the runtime makes one for each run.
 *
 * The deadline is the first to come of the run's own (`deadline`) and its budget controller's (`PidBudgetController`,
 * which `OMEGA_WALL_BUDGET_MS` sets). A run with neither gets no field, no limit and no message.
 */
import { ownField } from "./own-fields.js";
import { runDeadlineSpan, toolRunDeadline } from "./tool-run-deadline.js";
import {
  clampToolTimeoutMs,
  DEFAULT_MIN_TOOL_TIMEOUT_MS,
  toolTimeBudgetNotice,
  type ToolTimeBudget,
} from "./tool-time-budget.js";
import type { ToolRegistryExecutionOptions } from "./tools.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "./types.js";

/** The deadline fields of a tool's context. */
type TimeFields = Pick<
  ToolExecutionContext,
  "deadlineAtMs" | "commandTimeoutReserveMs" | "minToolTimeoutMs"
>;

/** The name a failed result gives for a limit that the run's deadline set. */
export const RUN_DEADLINE_LIMIT = "the run's deadline";

/**
 * Tools that cut their own limit to the run's time and then return what they have, such as a command's output so far. The
 * registry's limit, which returns nothing but an error, comes a little later for them and only ends a call that hangs.
 */
const LIMIT_THEMSELVES: ReadonlySet<string> = new Set([
  "shell",
  "shell_output",
  "terminal_exec",
  "python_session",
]);
const SETTLE_GRACE_MS = 2_000;
/** The longest delay a Node timer takes; a longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** See the module comment. */
export interface RunToolTime {
  /** What the run adds to a tool's context; empty without a deadline. `caller` holds the fields the caller set. */
  contextFields(caller: TimeFields): TimeFields;
  /** The options of one registry call, with the run's time as its hard limit. Without a deadline they are `options` itself. */
  limit(
    tool: ToolDefinition | undefined,
    name: string,
    context: TimeFields,
    options: ToolRegistryExecutionOptions,
  ): ToolRegistryExecutionOptions;
  /** A finished call's result, with the notice about the run's time when there is one to give. Without a deadline it is `result` itself. */
  note(result: ToolResult, context: TimeFields): ToolResult;
  /**
   * The run's one warning that its reserve is near, as the data of a `runtime.budget_warning` event; undefined before that,
   * after it was taken, and without a deadline. It goes to the trace: the model reads the notice in a command's result, and
   * the run's own message at 90% of the deadline, so a run with a deadline sends the same requests as one without.
   */
  takeWarning(): JsonObject | undefined;
}

/**
 * @param states - The run's deadline state and its budget controller, either of which may be missing or have no deadline.
 * @param caller - The deadline fields the caller put into the run's context: an earlier deadline of theirs, and their reserve, win.
 */
export function createRunToolTime(
  states: readonly (object | undefined)[],
  caller: TimeFields,
): RunToolTime {
  const [first] = states
    .map((state) => ({ state, span: runDeadlineSpan(state) }))
    .filter(
      (entry): entry is { state: object; span: NonNullable<ReturnType<typeof runDeadlineSpan>> } =>
        entry.span !== undefined,
    )
    .sort((left, right) => left.span.endsAt - right.span.endsAt);

  const contextFields = (own: TimeFields): TimeFields => {
    const fields = toolRunDeadline(first?.state, own);
    if (fields.deadlineAtMs === undefined) return {};
    const reserve = fields.commandTimeoutReserveMs ?? 0;
    return {
      ...fields,
      minToolTimeoutMs:
        own.minToolTimeoutMs ?? Math.min(DEFAULT_MIN_TOOL_TIMEOUT_MS, Math.floor(reserve / 2)),
    };
  };
  if (first === undefined) {
    return {
      contextFields,
      limit: (_tool, _name, _context, options) => options,
      note: (result) => result,
      takeWarning: () => undefined,
    };
  }

  const budgetOf = (fields: TimeFields): ToolTimeBudget => ({
    remainingBudgetMs: fields.deadlineAtMs! - first.span.now(),
    finalizationReserveMs: fields.commandTimeoutReserveMs ?? 0,
    minToolTimeoutMs: fields.minToolTimeoutMs ?? 0,
  });
  let warned = false;
  return {
    contextFields,
    limit(tool, name, context, options) {
      const budget = budgetOf(context);
      const limitsItself = LIMIT_THEMSELVES.has(name);
      const ceiling = clampToolTimeoutMs(undefined, budget).timeoutMs!;
      const deadlineMs = Math.max(
        1,
        limitsItself
          ? ceiling + Math.min(SETTLE_GRACE_MS, Math.floor(budget.finalizationReserveMs / 4))
          : ceiling,
      );
      // The call's own limit, as the registry reads it: the tool's, else the run's.
      const own =
        (tool === undefined
          ? undefined
          : ownField(ownField(tool, "annotations") ?? {}, "timeoutMs")) ?? options.timeoutMs;
      const ownIsShorter = [own, options.maxTimeoutMs].some(
        (limit) => limit !== undefined && limit <= deadlineMs,
      );
      return ownIsShorter || deadlineMs > MAX_TIMER_MS
        ? options
        : { ...options, maxTimeoutMs: deadlineMs, timeoutSource: RUN_DEADLINE_LIMIT };
    },
    note: (result, context) => withNotice(result, budgetOf(context)),
    takeWarning() {
      if (warned) return undefined;
      const notice = toolTimeBudgetNotice(budgetOf(contextFields(caller)));
      if (notice === undefined) return undefined;
      warned = true;
      return { limitSource: "deadline", ...notice };
    },
  };
}

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Adds the notice to the result's metadata, and to the content of a command tool, whose result is a record the model reads. */
function withNotice(result: ToolResult, budget: ToolTimeBudget): ToolResult {
  const content = result.content;
  const cut =
    result.metadata?.timeoutLimitSource === RUN_DEADLINE_LIMIT ||
    (isRecord(content) && content.timeoutCutByDeadline === true);
  const notice = toolTimeBudgetNotice(budget, cut);
  if (notice === undefined) return result;
  const timeBudget: JsonObject = { ...notice };
  return {
    ...result,
    ...(LIMIT_THEMSELVES.has(result.name) && isRecord(content)
      ? { content: { ...content, timeBudget } }
      : {}),
    metadata: { ...result.metadata, timeBudget },
  };
}
