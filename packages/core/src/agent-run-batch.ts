import type { OmegaAppRunOptions, OmegaRunValue } from "./framework.js";
import { ownCopy, ownField } from "./own-fields.js";
import type { AgentId, RunOutput } from "./types.js";

/** What {@link runBatch} needs from an app or session: the `run` method, in both of its forms. */
export interface RunBatchTarget {
  run(input: OmegaRunValue, options?: OmegaAppRunOptions): Promise<RunOutput>;
  run(agentId: AgentId, input: OmegaRunValue, options?: OmegaAppRunOptions): Promise<RunOutput>;
}

/** Options of {@link runBatch} and {@link runBatchAsCompleted}. */
export interface RunBatchOptions {
  /** The agent that runs every input; when absent, the app's (or session's) default agent runs. */
  readonly agentId?: AgentId;
  /** Most runs in flight at once, counting finished runs the consumer has not taken yet; defaults to 4. A positive safe integer. */
  readonly concurrency?: number;
  /** Cancels the whole batch, even when `returnExceptions` is true. Every run shares one batch signal that follows this one; the batch also aborts it on a fail-fast failure, on an early `return()` or `throw()`, and when it closes. An input that is a full `RunInput` with its own `signal` keeps it: that run is cancelled by either signal. */
  readonly signal?: AbortSignal;
  /** Report a run's failure in its own slot instead of failing the batch on the first one. Defaults to false. */
  readonly returnExceptions?: boolean;
  /** Run options shared by every input, such as `sessionId` or `maxHandoffs`. The batch sets `signal` itself. `journal`, `pendingToolTurn`, `receiptCarry` and `handoffResume` belong to one execution and throw a `TypeError` before any run. Read once: the check and every run use one copy of its own enumerable fields. */
  readonly run?: Omit<OmegaAppRunOptions, "signal" | "agentId">;
}

/** One input's result when `returnExceptions` is true: the run's output, or the error it failed with. */
export type RunBatchResult =
  | { readonly ok: true; readonly output: RunOutput }
  | { readonly ok: false; readonly error: unknown };

/** A {@link RunBatchResult} with the position of its input, as yielded by {@link runBatchAsCompleted}. */
export type IndexedRunBatchResult = RunBatchResult & { readonly index: number };

interface Settings {
  readonly agentId: AgentId | undefined;
  readonly concurrency: number;
  readonly signal: AbortSignal | undefined;
  readonly returnExceptions: boolean;
  readonly run: Omit<OmegaAppRunOptions, "signal" | "agentId"> | undefined;
}

// Only own fields count, so an inherited or polluted `concurrency` or `signal` is ignored.
function field<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function settings(options: RunBatchOptions): Settings {
  const configured = field(options, "concurrency");
  const concurrency = configured === undefined ? 4 : configured;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be a positive safe integer");
  const given = field(options, "run");
  // One copy of the caller's own enumerable fields, read once: the check below and every run use only this copy, so a
  // getter or Proxy cannot answer differently after the check. Any other field is never applied, and is still refused.
  const run = given === undefined ? undefined : ownCopy(given);
  // Resume state and a journal belong to one execution; sharing them across every input's run is refused, as the swarms do.
  if (given !== undefined) {
    for (const key of ["journal", "pendingToolTurn", "receiptCarry", "handoffResume"] as const) {
      const value = Object.hasOwn(run!, key) ? ownField(run!, key) : ownField(given, key);
      if (value !== undefined) throw new TypeError(`Batch run options do not support ${key}.`);
    }
  }
  return { agentId: field(options, "agentId"), concurrency, signal: field(options, "signal"), returnExceptions: field(options, "returnExceptions") === true, run };
}

/**
 * Runs the app once per input and returns the outputs in input order, like LangChain's `.batch(inputs, { maxConcurrency })`.
 * With `returnExceptions: true` it returns one {@link RunBatchResult} per input instead. Without it, the first failed run
 * rejects the batch and cancels the runs still in flight. A caller abort always rejects, with the signal's reason.
 */
export function runBatch(app: RunBatchTarget, inputs: readonly OmegaRunValue[], options: RunBatchOptions & { readonly returnExceptions: true }): Promise<RunBatchResult[]>;
export function runBatch(app: RunBatchTarget, inputs: readonly OmegaRunValue[], options?: RunBatchOptions & { readonly returnExceptions?: false }): Promise<RunOutput[]>;
export function runBatch(app: RunBatchTarget, inputs: readonly OmegaRunValue[], options: RunBatchOptions): Promise<RunOutput[] | RunBatchResult[]>;
export async function runBatch(app: RunBatchTarget, inputs: readonly OmegaRunValue[], options: RunBatchOptions = {}): Promise<RunOutput[] | RunBatchResult[]> {
  const config = settings(options);
  const outputs: RunOutput[] = [];
  const slots: RunBatchResult[] = [];
  for await (const result of iterate(app, inputs, config)) {
    if (config.returnExceptions) slots[result.index] = result.ok ? { ok: true, output: result.output } : { ok: false, error: result.error };
    else if (result.ok) outputs[result.index] = result.output;
  }
  return config.returnExceptions ? slots : outputs;
}

/**
 * Like {@link runBatch}, but yields each input's {@link IndexedRunBatchResult} as its run finishes, so slots arrive in
 * completion order (LangChain's `batch_as_completed`). Finished results the consumer has not taken count against
 * `concurrency`, so a slow consumer pauses new runs. Stopping early with `return()` cancels the runs in flight.
 */
export function runBatchAsCompleted(app: RunBatchTarget, inputs: readonly OmegaRunValue[], options: RunBatchOptions = {}): AsyncGenerator<IndexedRunBatchResult, void, unknown> {
  return iterate(app, inputs, settings(options));
}

function iterate(app: RunBatchTarget, inputs: readonly OmegaRunValue[], config: Settings): AsyncGenerator<IndexedRunBatchResult, void, unknown> {
  let close: (() => void) | undefined;
  const iterator = (async function* () {
    const batch = schedule(app, inputs, config);
    close = batch.close;
    try {
      batch.start();
      for (;;) {
        const result = await batch.next();
        if (result === undefined) return;
        yield result;
      }
    } finally {
      batch.close();
    }
  })();
  // A native return() or throw() waits behind a pending next(); cancel first so that next() wakes up.
  const nativeReturn = iterator.return.bind(iterator);
  const nativeThrow = iterator.throw.bind(iterator);
  iterator.return = (value) => { close?.(); return nativeReturn(value); };
  iterator.throw = (error: unknown) => { close?.(); return nativeThrow(error); };
  return iterator;
}

// An input's own `signal` (own field only) joins the batch signal, so either one cancels that run.
function runSignal(value: OmegaRunValue, batchSignal: AbortSignal): AbortSignal {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, "signal")) return batchSignal;
  const own = ownField(value as { signal?: unknown }, "signal");
  return own instanceof AbortSignal ? AbortSignal.any([batchSignal, own]) : batchSignal;
}

function schedule(app: RunBatchTarget, inputs: readonly OmegaRunValue[], config: Settings) {
  const controller = new AbortController();
  const queue: IndexedRunBatchResult[] = [];
  let active = 0;
  let cursor = 0;
  let completed = 0;
  let stopped = false;
  let failure: { error: unknown } | undefined;
  let wake: (() => void) | undefined;
  const notify = () => { const pending = wake; wake = undefined; pending?.(); };
  const stop = (reason: unknown) => {
    if (stopped) return;
    stopped = true;
    queue.length = 0;
    config.signal?.removeEventListener("abort", onAbort);
    controller.abort(reason);
    notify();
  };
  const fail = (error: unknown) => {
    if (stopped) return;
    failure = { error }; // An undefined rejection reason is still a failure.
    stop(error);
  };
  const onAbort = () => fail(config.signal?.reason);

  const launch = (index: number) => {
    active += 1;
    let pending: Promise<RunOutput>;
    try {
      const value = inputs[index]!;
      const runOptions: OmegaAppRunOptions = { ...config.run, signal: runSignal(value, controller.signal) };
      pending = config.agentId === undefined ? app.run(value, runOptions) : app.run(config.agentId, value, runOptions);
    } catch (error) {
      pending = Promise.reject(error);
    }
    const settle = (result: RunBatchResult) => {
      active -= 1;
      if (stopped) return;
      if (!result.ok && !config.returnExceptions) { fail(result.error); return; }
      queue.push({ index, ...result });
      completed += 1;
      pump();
      notify();
    };
    void pending.then((output) => settle({ ok: true, output }), (error: unknown) => settle({ ok: false, error }));
  };
  const pump = () => {
    // Results not yet taken by the consumer hold their slot, so memory stays bounded while it pauses.
    while (!stopped && cursor < inputs.length && active + queue.length < config.concurrency) {
      const index = cursor;
      cursor += 1;
      launch(index);
    }
  };

  return {
    start() {
      config.signal?.addEventListener("abort", onAbort, { once: true });
      if (config.signal?.aborted) onAbort();
      else pump();
    },
    close: () => stop(new DOMException("Batch iterator closed", "AbortError")),
    async next(): Promise<IndexedRunBatchResult | undefined> {
      for (;;) {
        if (failure !== undefined) throw failure.error;
        if (stopped) return undefined;
        const result = queue.shift();
        if (result !== undefined) { pump(); return result; }
        if (completed === inputs.length) return undefined;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    }
  };
}
