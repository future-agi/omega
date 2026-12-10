// Evaluate a local function from code: run `target` over examples, score each output with local evaluator functions
// and return every output, score and error with a summary. No server runs; a dataset name reads its rows from a
// connected deployment. An example whose target or evaluator throws records the error and the run goes on.

import { randomUUID } from "node:crypto";
import type { RemoteDataset, RemoteSignalOptions } from "./remote/types.js";

/** One example to run: the input the target takes and, optionally, the reference an evaluator compares the output with. */
export interface EvaluateExample {
  readonly input: unknown;
  readonly reference?: unknown;
  readonly id?: string;
  readonly metadata?: Record<string, unknown>;
}

/** One score an evaluator gives an output. */
export interface EvaluateScore {
  readonly key: string;
  readonly score: number;
  readonly comment?: string;
}

/** What an evaluator is called with. */
export interface EvaluatorArguments {
  readonly input: unknown;
  readonly output: unknown;
  readonly reference: unknown;
  readonly example: EvaluateExample;
}

/** What an evaluator may return: a number or boolean (keyed by the evaluator's `.key`, its function name, or `score`), one score object, or an array of them. */
export type EvaluatorReturn = number | boolean | { readonly key?: string; readonly score: number | boolean; readonly comment?: string } | readonly { readonly key?: string; readonly score: number | boolean; readonly comment?: string }[];

/** A local scoring function; it may be async. Set an own `.key` string to name an evaluator in `scores` and `evaluatorErrors`. */
export type Evaluator = ((args: EvaluatorArguments) => EvaluatorReturn | Promise<EvaluatorReturn>) & { readonly key?: string };

/** The function under test: it takes an example's input and the example, and may be async. */
export type EvaluateTarget = (input: any, example: EvaluateExample) => unknown;

/** The part of a connected client that `evaluate` reads a dataset through. */
export interface EvaluateDatasetClient {
  readonly datasets: { get(name: string, options?: RemoteSignalOptions): Promise<RemoteDataset> };
}

/** Options of {@link evaluate}. */
export interface EvaluateOptions {
  readonly target: EvaluateTarget;
  /** Examples, or the name of a dataset on the deployment `client` is connected to. */
  readonly data: readonly EvaluateExample[] | string;
  readonly evaluators: readonly Evaluator[];
  /** Names the run; `evaluate-` and a short id by default. */
  readonly name?: string;
  /** How many examples run at once (default 4). */
  readonly concurrency?: number;
  /** Needed when `data` is a dataset name. */
  readonly client?: EvaluateDatasetClient;
  /**
   * Stops the run: no further example starts, and `evaluate` returns at once with the examples that finished, `aborted:
   * true` and `summary.notRun`. Targets still running are not awaited. An abort while a dataset is read rejects.
   */
  readonly signal?: AbortSignal;
}

/** An error a target threw for one example. */
export interface EvaluateError { readonly type: string; readonly message: string }

/** An evaluator that threw for one example. */
export interface EvaluatorFailure { readonly evaluator: string; readonly message: string }

/** The outcome for one example. */
export interface EvaluateRow {
  readonly index: number;
  readonly example: EvaluateExample;
  readonly output: unknown;
  readonly scores: readonly EvaluateScore[];
  /** Set when the target threw; the example then has no scores. */
  readonly error?: EvaluateError;
  readonly evaluatorErrors: readonly EvaluatorFailure[];
  readonly durationMs: number;
}

/** The scores of one key over every example that has one. */
export interface EvaluateScoreSummary { readonly count: number; readonly mean: number; readonly min: number; readonly max: number }

/** The result of {@link evaluate}. */
export interface EvaluateResult {
  readonly name: string;
  readonly startedAt: string;
  readonly durationMs: number;
  /** True when the signal aborted the run: `results` then holds only the examples that finished. */
  readonly aborted: boolean;
  /** One row per finished example, in the data's order. */
  readonly results: readonly EvaluateRow[];
  readonly summary: {
    /** Examples in the data. */
    readonly total: number;
    /** Examples whose target did not throw. */
    readonly succeeded: number;
    readonly failed: number;
    /** Examples that had not finished when the run was aborted (0 when it was not). */
    readonly notRun: number;
    /**
     * Per evaluator `.key` or name, the examples where it threw or returned a value that is not a score. Such an example adds nothing
     * to that evaluator's keys in `scores`, so their `count` is lower than `succeeded`.
     */
    readonly evaluatorErrors: Readonly<Record<string, number>>;
    readonly scores: Readonly<Record<string, EvaluateScoreSummary>>;
  };
}

const DEFAULT_CONCURRENCY = 4;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The error's type and text; `[unprintable]` when its text cannot be read (no prototype, a throwing toString or message getter). */
function errorOf(error: unknown): EvaluateError {
  let type: string = typeof error;
  try { if (error instanceof Error) type = String(error.constructor.name); } catch { /* keep typeof */ }
  try { return { type, message: String(error instanceof Error ? error.message : error) }; } catch { return { type, message: "[unprintable]" }; }
}

const SCORE_SHAPES = "return a number, a boolean, { key, score, comment? } or an array of those";

function toScores(returned: unknown, name: string): EvaluateScore[] {
  const items: readonly unknown[] = Array.isArray(returned) ? returned : [returned];
  // A hole in a returned array is a malformed score: map would keep the hole and a spread would turn it into undefined.
  for (let index = 0; index < items.length; index += 1) {
    if (!Object.hasOwn(items, index)) throw new TypeError(`it returned an array with no score at index ${index}: ${SCORE_SHAPES}`);
  }
  return Array.from(items, (item): EvaluateScore => {
    const body: Record<string, unknown> = isRecord(item) ? item : { score: item };
    const raw = body.score;
    const score = typeof raw === "boolean" ? (raw ? 1 : 0) : raw;
    if (typeof score !== "number" || !Number.isFinite(score)) throw new TypeError(`it returned a value that is not a score: ${SCORE_SHAPES}`);
    const key = typeof body.key === "string" && body.key !== "" ? body.key : name;
    return typeof body.comment === "string" ? { key, score, comment: body.comment } : { key, score };
  });
}

function checked(options: EvaluateOptions): { name: string; concurrency: number } {
  if (!isRecord(options)) throw new TypeError("evaluate takes an options object: { target, data, evaluators }.");
  if (typeof options.target !== "function") throw new TypeError("evaluate's target is a function that takes an example's input.");
  if (!Array.isArray(options.evaluators) || Array.from(options.evaluators as unknown[]).some((evaluator) => typeof evaluator !== "function")) throw new TypeError("evaluate's evaluators is an array of functions.");
  if (typeof options.data === "string") {
    if (options.data === "") throw new TypeError("evaluate's data is an array of examples, or a dataset name.");
    if (!isRecord(options.client) || !isRecord(options.client.datasets) || typeof options.client.datasets.get !== "function") throw new TypeError("evaluate reads a dataset through a connected client: pass client: connect(...) with the dataset name.");
  } else if (!Array.isArray(options.data) || Array.from(options.data as unknown[]).some((example) => !isRecord(example) || !Object.hasOwn(example, "input"))) {
    throw new TypeError("evaluate's data is an array of examples, each with an input, or a dataset name.");
  }
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError("evaluate's concurrency is a positive integer.");
  if (options.name !== undefined && (typeof options.name !== "string" || options.name === "")) throw new TypeError("evaluate's name is a non-empty string.");
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) throw new TypeError("evaluate's signal is an AbortSignal.");
  return { name: options.name ?? `evaluate-${randomUUID().slice(0, 8)}`, concurrency };
}

async function examplesOf(options: EvaluateOptions): Promise<readonly EvaluateExample[]> {
  if (typeof options.data !== "string") return options.data;
  const dataset = await options.client!.datasets.get(options.data, options.signal === undefined ? undefined : { signal: options.signal });
  return dataset.rows.map((row): EvaluateExample => ({ id: row.id, input: row.input, ...(row.output === null ? {} : { reference: row.output }) }));
}

function staticEvaluatorKey(evaluator: Evaluator): string | undefined {
  if (Object.hasOwn(evaluator, "key")) {
    const explicit = (evaluator as { readonly key?: unknown }).key;
    if (typeof explicit === "string" && explicit !== "") return explicit;
  }
  return evaluator.name === "" ? undefined : evaluator.name;
}

interface PendingEvaluatorFailure {
  readonly slot: number;
  readonly evaluator: string;
  readonly message: string;
}

interface PendingRow {
  readonly row: EvaluateRow;
  readonly failures: readonly PendingEvaluatorFailure[];
  readonly slotKeys: ReadonlyMap<number, ReadonlySet<string>>;
}

function finalizeRows(pending: readonly PendingRow[], staticKeys: readonly (string | undefined)[]): EvaluateRow[] {
  const observed = new Map<number, Set<string>>();
  for (const entry of pending) {
    for (const [slot, keys] of entry.slotKeys) {
      let seen = observed.get(slot);
      if (seen === undefined) {
        seen = new Set<string>();
        observed.set(slot, seen);
      }
      for (const key of keys) seen.add(key);
    }
  }
  const resolved = new Map<number, string>();
  for (const [slot, keys] of observed) {
    if (staticKeys[slot] === undefined && keys.size === 1) resolved.set(slot, [...keys][0]!);
  }
  return pending.map(({ row, failures }): EvaluateRow => {
    if (failures.length === 0) return row;
    const evaluatorErrors = failures.map((failure): EvaluatorFailure => ({
      evaluator: resolved.get(failure.slot) ?? failure.evaluator,
      message: failure.message
    }));
    return { ...row, evaluatorErrors };
  });
}

function summarize(rows: readonly EvaluateRow[], total: number): EvaluateResult["summary"] {
  const sums = new Map<string, { count: number; total: number; min: number; max: number }>();
  for (const row of rows) {
    for (const { key, score } of row.scores) {
      const seen = sums.get(key);
      if (seen === undefined) sums.set(key, { count: 1, total: score, min: score, max: score });
      else { seen.count += 1; seen.total += score; seen.min = Math.min(seen.min, score); seen.max = Math.max(seen.max, score); }
    }
  }
  const failed = rows.filter((row) => row.error !== undefined).length;
  const failures = new Map<string, number>();
  // Each evaluator name counts once per example, however many of its calls failed there.
  for (const row of rows) for (const evaluator of new Set(row.evaluatorErrors.map((failure) => failure.evaluator))) failures.set(evaluator, (failures.get(evaluator) ?? 0) + 1);
  return {
    total, succeeded: rows.length - failed, failed, notRun: total - rows.length, evaluatorErrors: Object.fromEntries(failures),
    scores: Object.fromEntries([...sums].map(([key, sum]) => [key, { count: sum.count, mean: sum.total / sum.count, min: sum.min, max: sum.max }]))
  };
}

/**
 * Runs `target` on each example and scores each output with `evaluators`, up to `concurrency` examples at once. A
 * target that throws records `error` for that example (it gets no scores); an evaluator that throws records an
 * entry in `evaluatorErrors` and the other evaluators' scores stay. Results are in the data's order. When `signal`
 * aborts, it returns the examples that finished with `aborted: true`.
 */
export async function evaluate(options: EvaluateOptions): Promise<EvaluateResult> {
  const { name, concurrency } = checked(options);
  const { target, evaluators, signal } = options;
  const examples = await examplesOf(options);
  const startedAt = new Date().toISOString();
  const clock = performance.now();
  const staticKeys = evaluators.map(staticEvaluatorKey);
  const pending: (PendingRow | undefined)[] = new Array<PendingRow | undefined>(examples.length);
  let next = 0;

  async function runOne(index: number): Promise<PendingRow> {
    const example = examples[index]!;
    const began = performance.now();
    let output: unknown;
    try {
      output = await target(example.input, example);
    } catch (error) {
      return {
        row: { index, example, output: undefined, scores: [], error: errorOf(error), evaluatorErrors: [], durationMs: performance.now() - began },
        failures: [],
        slotKeys: new Map()
      };
    }
    const scores: EvaluateScore[] = [];
    const failures: PendingEvaluatorFailure[] = [];
    const slotKeys = new Map<number, Set<string>>();
    for (let slot = 0; slot < evaluators.length; slot += 1) {
      const evaluator = evaluators[slot]!;
      const fallbackName = staticKeys[slot] ?? "score";
      try {
        const produced = toScores(await evaluator({ input: example.input, output, reference: example.reference, example }), fallbackName);
        scores.push(...produced);
        if (staticKeys[slot] === undefined) {
          let seen = slotKeys.get(slot);
          if (seen === undefined) {
            seen = new Set<string>();
            slotKeys.set(slot, seen);
          }
          for (const entry of produced) seen.add(entry.key);
        }
      } catch (error) {
        failures.push({ slot, evaluator: fallbackName, message: errorOf(error).message });
      }
    }
    return { row: { index, example, output, scores, evaluatorErrors: [], durationMs: performance.now() - began }, failures, slotKeys };
  }

  const stopped = (): boolean => signal?.aborted === true;
  async function worker(): Promise<void> {
    for (;;) {
      if (stopped()) return;
      const index = next++;
      if (index >= examples.length) return;
      const entry = await runOne(index);
      if (!stopped()) pending[index] = entry; // a row that ends after the abort is not part of the result
    }
  }

  // An abort ends the run at once, without waiting for targets that are still running.
  let stop: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    if (signal === undefined) return;
    stop = resolve;
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    await Promise.race([Promise.all(Array.from({ length: Math.min(concurrency, examples.length) }, worker)), aborted]);
  } finally {
    if (stop !== undefined) signal?.removeEventListener("abort", stop);
  }
  const finished = finalizeRows(pending.filter((entry): entry is PendingRow => entry !== undefined), staticKeys);
  return { name, startedAt, durationMs: performance.now() - clock, aborted: stopped(), results: finished, summary: summarize(finished, examples.length) };
}
