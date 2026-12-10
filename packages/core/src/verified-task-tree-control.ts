/**
 * verified-task-tree-control.ts — cancellation and the whole-tree budget of `runVerifiedTaskTree`.
 *
 * One controller per tree run. It owns the signal every port receives, which aborts when the caller's `signal`
 * aborts or when the first error escapes a node, so a sibling that is still running learns that the tree stopped and
 * a queued sibling never starts. It also counts every port call and the tokens ports report, charges both to the
 * node that made the call and to all its ancestors, and refuses a port call once the tree's `budget` is spent.
 *
 * Task knowledge stays out: the tree decides what a refused call means for its node (it is abandoned, fail-closed).
 */
import type { ModelUsage } from "./types.js";

/**
 * One budget for the whole verified tree. `maxCalls` and `maxTokens` are checked before every port call, `maxNodes`
 * before every decomposition or dynamic add. Once one is reached, the node that asked is abandoned (its evidence starts
 * `tree budget spent: <limit> <n>`; a refused dynamic add reads `dynamic add rejected: ... reason=max-nodes`), every
 * later counted port call anywhere in the tree is refused, abandoning its node with `tree budget spent: <limit> <n>`, and the
 * result's `reason` names the limit. A call already running then finishes, so `maxTokens` can be passed by its tokens.
 */
export interface VerifiedTaskTreeBudget {
  /** Most port calls the whole tree makes. Every `solve`, `certify`, `decompose`, `replan` and `fanOut.decide` call counts one. A non-negative integer. */
  readonly maxCalls?: number;
  /**
   * Most tokens the whole tree spends, as its ports report them in `usage` on a `SolveResult`, `CertifyResult` or
   * `DecomposeResult` (`totalTokens`, else input + output + reasoning). A port that reports no usage adds nothing,
   * so bound such a port by `maxCalls`. `agentNodeSolver` and `llmNodeDecomposer` report their model usage. A
   * non-negative integer.
   */
  readonly maxTokens?: number;
  /** Most nodes the tree may hold, the root included. A decomposition or dynamic add that would pass it is refused, and so is every later counted port call. A positive integer. */
  readonly maxNodes?: number;
}

/** The port calls and reported tokens charged to a node: its own calls and those of every node below it. */
export interface TaskTreeUsage {
  /** Port calls made by this node and its descendants. */
  readonly calls: number;
  /** Tokens those calls reported. */
  readonly tokens: number;
}

/** The usage of a whole verified tree run. */
export interface TaskTreeRunUsage extends TaskTreeUsage {
  /** Nodes the tree holds, the root included. */
  readonly nodes: number;
}

/** What `runVerifiedTaskTree` hands every port call, as the `ctx` of `certify` and `decompose` and inside `solve`'s context. */
export interface TaskTreePortContext {
  /**
   * Aborts when the tree stops: the caller's `signal` aborted, or a `solve`, `certify`, `decompose`, `replan` or `reorganize` threw
   * (a throwing `fanOut.decide`, or the `decompose` it asked for, only skips the fan-out). Pass it to model calls and tools; the tree does not wait for a port that ignores it: it rejects at once and starts no other port.
   */
  readonly signal: AbortSignal;
}

/** Thrown inside the traversal when a port call or a new node is refused by the budget; the tree turns it into an abandon. */
export class TaskTreeBudgetSpentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskTreeBudgetSpentError";
  }
}

interface UsageCarrier {
  readonly id: string;
  readonly parentId?: string;
  usage?: TaskTreeUsage;
}

export interface TaskTreeControl {
  /** The signal handed to every port. */
  readonly signal: AbortSignal;
  /** Throws when the tree must stop: an AbortError when the caller aborted, else the first error that escaped a node. */
  checkpoint(): void;
  /** Record the first error that escaped a node and abort `signal`. */
  fail(error: unknown): void;
  /** One port call: checkpoint, budget check, count it, race it against the stop, charge the tokens it reports. */
  port<T>(node: UsageCarrier, call: () => Promise<T> | T): Promise<T>;
  /** The budget refusal for adding `adding` nodes to a tree of `current`, or undefined when they fit. */
  refuseNodes(current: number, adding: number): string | undefined;
  /** The first budget limit the tree reached, as `tree budget spent: <limit> <n>`. */
  spentReason(): string | undefined;
  usage(): TaskTreeUsage;
  /** Detach from the caller's signal. */
  dispose(): void;
}

function checkLimit(name: string, value: number | undefined, min: number): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) {
    throw new RangeError(`runVerifiedTaskTree budget.${name} must be a ${min === 0 ? "non-negative" : "positive"} safe integer.`);
  }
}

/** Tokens a port reported: `usage.totalTokens`, else input + output + reasoning; 0 when it reported none. */
export function reportedTokens(result: unknown): number {
  if (typeof result !== "object" || result === null || !("usage" in result)) return 0;
  const usage = (result as { readonly usage?: ModelUsage }).usage;
  if (usage === undefined || (usage as unknown) === null) return 0;
  const total = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const message = reason instanceof Error ? reason.message
    : typeof reason === "string" && reason.length > 0 ? reason : "Verified task tree run aborted.";
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function createTaskTreeControl(input: {
  readonly signal?: AbortSignal;
  readonly budget?: VerifiedTaskTreeBudget;
  readonly nodeById: (id: string) => UsageCarrier | undefined;
}): TaskTreeControl {
  const budget = input.budget;
  checkLimit("maxCalls", budget?.maxCalls, 0);
  checkLimit("maxTokens", budget?.maxTokens, 0);
  checkLimit("maxNodes", budget?.maxNodes, 1);
  const outer = input.signal;
  const controller = new AbortController();
  let failure: { readonly error: unknown } | undefined;
  let spent: string | undefined;
  let calls = 0;
  let tokens = 0;
  const onOuterAbort = (): void => { if (!controller.signal.aborted) controller.abort(outer?.reason); };
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  if (outer?.aborted === true) onOuterAbort();

  const stopError = (): unknown | undefined => {
    if (outer?.aborted === true) return abortErrorOf(outer);
    return failure?.error;
  };
  const checkpoint = (): void => {
    const error = stopError();
    if (error !== undefined) throw error;
  };
  const charge = (node: UsageCarrier, addCalls: number, addTokens: number): void => {
    for (let cursor: UsageCarrier | undefined = node, hops = 0; cursor !== undefined && hops < 100_000; hops += 1) {
      const before = cursor.usage ?? { calls: 0, tokens: 0 };
      cursor.usage = { calls: before.calls + addCalls, tokens: before.tokens + addTokens };
      cursor = cursor.parentId !== undefined ? input.nodeById(cursor.parentId) : undefined;
    }
  };
  const refuseCall = (): string | undefined => {
    if (budget?.maxCalls !== undefined && calls >= budget.maxCalls) return `tree budget spent: maxCalls ${budget.maxCalls}`;
    if (budget?.maxTokens !== undefined && tokens >= budget.maxTokens) return `tree budget spent: maxTokens ${budget.maxTokens}`;
    return spent; // Latched: once a split or add passed maxNodes, every later port call is refused as well.
  };
  const raceStop = async <T>(work: Promise<T>): Promise<T> => {
    let onStop: (() => void) | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        onStop = () => reject(stopError() ?? abortErrorOf(controller.signal));
        controller.signal.addEventListener("abort", onStop, { once: true });
        if (controller.signal.aborted) onStop();
      })]);
    } finally {
      if (onStop !== undefined) controller.signal.removeEventListener("abort", onStop);
    }
  };

  return {
    signal: controller.signal,
    checkpoint,
    fail(error) {
      if (failure !== undefined || outer?.aborted === true) return;
      failure = { error };
      controller.abort(error);
    },
    async port<T>(node: UsageCarrier, call: () => Promise<T> | T): Promise<T> {
      checkpoint();
      const refusal = refuseCall();
      if (refusal !== undefined) {
        spent ??= refusal;
        throw new TaskTreeBudgetSpentError(refusal);
      }
      calls += 1;
      charge(node, 1, 0);
      // A port that throws synchronously rejects like one that rejects.
      const result = await raceStop(Promise.resolve().then(call));
      const used = reportedTokens(result);
      if (used > 0) { tokens += used; charge(node, 0, used); }
      checkpoint();
      return result;
    },
    refuseNodes(current, adding) {
      if (budget?.maxNodes === undefined || current + adding <= budget.maxNodes) return undefined;
      const refusal = `tree budget spent: maxNodes ${budget.maxNodes}`;
      spent ??= refusal;
      return refusal;
    },
    spentReason: () => spent,
    usage: () => ({ calls, tokens }),
    dispose() { outer?.removeEventListener("abort", onOuterAbort); },
  };
}

/**
 * Run `fn` over `items` with at most `limit` in flight. Stops taking items at the first error or once the control
 * says the tree must stop; the first error escaping an item is recorded on the control, which aborts every port.
 */
export async function mapUntilStopped<T, R>(
  items: readonly T[],
  limit: number,
  control: TaskTreeControl,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      control.checkpoint();
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (error) {
        control.fail(error);
        throw error;
      }
    }
  });
  await Promise.all(workers);
  return results;
}
