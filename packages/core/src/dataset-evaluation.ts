import { types } from "node:util";
import { canonicalJson } from "./canonical-json.js";
import { runBounded } from "./eval-repeats.js";
import { createId } from "./id.js";
import type { OmegaWeakTaskDatasetRow } from "./learning-dataset.js";
import type { ModelGradedEvaluatorScorer } from "./model-graded-evaluator.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/**
 * Dataset evaluation: run any function over a dataset, score every run with evaluator functions (custom code,
 * an LLM judge, or an existing {@link ModelGradedEvaluatorScorer}), then score the whole run with summary
 * evaluators. In-process and in memory: nothing is stored, sent or executed beyond the caller's own target,
 * evaluators and judge provider.
 *
 * - {@link evaluateDataset} runs `target` once per example and repetition, then each evaluator in order.
 * - {@link createLlmAsJudge} builds an evaluator that asks a judge model for a strict-JSON verdict.
 * - {@link scorerEvaluator} wraps a string scorer such as `deterministicStringSimilarityScorer`.
 * - {@link datasetExamplesFromWeakTaskRows} turns weak-task rows into examples.
 *
 * Every error and every row error carries a code, a stage and counts only: never a thrown message, an input, an
 * output, a prompt or a judge reply. Options, examples, scores and replies are read as own data properties.
 */

/** The protocol tag of a {@link DatasetExperimentResult}. */
export const OMEGA_DATASET_EXPERIMENT_PROTOCOL = "omega-dataset-experiment/v0" as const;

/** Why evaluation or one of its parts failed. */
export type DatasetEvaluationErrorCode =
  | "invalid_option"
  | "too_large"
  | "aborted"
  | "target_failed"
  | "evaluator_failed"
  | "invalid_score"
  | "invalid_judge_reply"
  | "model_failed"
  | "max_calls";

/**
 * The error {@link evaluateDataset} and {@link createLlmAsJudge} throw. `evaluateDataset` throws only
 * `invalid_option`, `too_large` and `aborted`; the other codes appear on rows. The message never holds payload text.
 */
export class DatasetEvaluationError extends Error {
  /** What went wrong. */
  readonly code: DatasetEvaluationErrorCode;
  constructor(code: DatasetEvaluationErrorCode, message: string) {
    super(message);
    this.name = "DatasetEvaluationError";
    this.code = code;
  }
}

/** One dataset example. */
export interface DatasetExample {
  /** 1 to 200 characters. Default `example-<index>`. */
  readonly id?: string;
  /** What the target receives. */
  readonly inputs: JsonObject;
  /** What evaluators compare against. The target never sees it. */
  readonly referenceOutputs?: JsonObject;
  /** Notes for your own evaluators. {@link createLlmAsJudge} never sends it to a model. */
  readonly metadata?: JsonObject;
}

/** What the target is told about the run. It never carries the reference outputs. */
export interface EvaluationTargetContext {
  /** The example's id. */
  readonly exampleId: string;
  /** Zero-based repetition. */
  readonly repetition: number;
  /** The run's signal. */
  readonly signal?: AbortSignal;
}

/**
 * The function under evaluation. Its result must be JSON; a result that is not a plain object is wrapped as
 * `{ output: value }`. Every repetition of an example receives the same `inputs` object: do not change it.
 */
export type EvaluationTarget = (inputs: JsonObject, context: EvaluationTargetContext) => JsonValue | Promise<JsonValue>;

/** One score. `key` is 1 to 64 characters of `A-Z a-z 0-9 _ . -`; `score` or `value` is required. */
export interface EvaluatorScore {
  /** Names the metric; scores with one key are aggregated together. */
  readonly key: string;
  /** A finite number. */
  readonly score?: number;
  /** A verdict: a string of 1 to 200 characters, or a boolean. */
  readonly value?: string | boolean;
  /** An explanation, at most 2,000 characters. */
  readonly comment?: string;
}

/** What a {@link DatasetEvaluator} receives for one run. */
export interface DatasetEvaluatorRun {
  /** The example's inputs. */
  readonly inputs: JsonObject;
  /** The target's outputs. */
  readonly outputs: JsonObject;
  /** The example's reference outputs, when it has them. */
  readonly referenceOutputs?: JsonObject;
  /** The whole example, metadata included. */
  readonly example: DatasetExample;
  /** The run's signal. */
  readonly signal?: AbortSignal;
}

/** One score, or up to 20 scores. */
export type EvaluatorResult = EvaluatorScore | readonly EvaluatorScore[];

/** Scores one run. */
export type DatasetEvaluator = (run: DatasetEvaluatorRun) => EvaluatorResult | Promise<EvaluatorResult>;

/** Scores the whole experiment from its rows. */
export type SummaryEvaluator = (rows: readonly DatasetEvaluationRow[], signal?: AbortSignal) => EvaluatorResult | Promise<EvaluatorResult>;

/** A failure on one row: the stage, a code and, for an evaluator, its index. */
export interface DatasetEvaluationRowError {
  /** `target` or `evaluator`. */
  readonly stage: "target" | "evaluator";
  /** Why. `target_failed`, `evaluator_failed`, `invalid_score`, or a judge code. */
  readonly code: DatasetEvaluationErrorCode;
  /** Index into `evaluators`, for the `evaluator` stage. */
  readonly evaluator?: number;
}

/** A failed summary evaluator. */
export interface DatasetSummaryError {
  /** Why. */
  readonly code: DatasetEvaluationErrorCode;
  /** Index into `summaryEvaluators`. */
  readonly evaluator: number;
}

/** One run of the target over one example. */
export interface DatasetEvaluationRow {
  /** The example's id. */
  readonly exampleId: string;
  /** Zero-based repetition. */
  readonly repetition: number;
  /** The example's inputs. */
  readonly inputs: JsonObject;
  /** The target's outputs; absent when `includeOutputs` is false or the target failed. */
  readonly outputs?: JsonObject;
  /** The example's reference outputs. */
  readonly referenceOutputs?: JsonObject;
  /** Every valid score from this row's evaluators. */
  readonly scores: EvaluatorScore[];
  /** Every failure on this row. */
  readonly errors: DatasetEvaluationRowError[];
  /** Milliseconds from the target's start to the last evaluator's end. */
  readonly durationMs: number;
}

/** What one score key came to over all rows. */
export interface DatasetAggregate {
  /** Scores with this key. */
  readonly count: number;
  /** Mean of the numeric scores; null when there are none. */
  readonly meanScore: number | null;
  /** Share of boolean values that are true; null when there are none. */
  readonly trueRate: number | null;
}

/** The result of {@link evaluateDataset}. */
export interface DatasetExperimentResult {
  /** {@link OMEGA_DATASET_EXPERIMENT_PROTOCOL}. */
  readonly protocol: typeof OMEGA_DATASET_EXPERIMENT_PROTOCOL;
  /** The prefix, a dash and a fresh id. */
  readonly experimentName: string;
  /** One row per example and repetition, in dataset then repetition order. */
  readonly rows: DatasetEvaluationRow[];
  /** Scores from the summary evaluators. */
  readonly summary: EvaluatorScore[];
  /** Failed summary evaluators. */
  readonly summaryErrors: DatasetSummaryError[];
  /** Per score key over the rows. */
  readonly aggregates: Record<string, DatasetAggregate>;
  /** Counts: examples, runs, rows with a target error, and evaluator errors. */
  readonly stats: { readonly examples: number; readonly runs: number; readonly targetErrors: number; readonly evaluatorErrors: number };
  /** ISO time the run started. */
  readonly startedAt: string;
  /** ISO time the run finished. */
  readonly finishedAt: string;
}

/** Options for {@link evaluateDataset}. All fields must be own data properties. */
export interface EvaluateDatasetOptions {
  /** 1 to 10,000 examples. */
  readonly data: readonly DatasetExample[];
  /** Up to 32. Default none. */
  readonly evaluators?: readonly DatasetEvaluator[];
  /** Up to 16. Default none. */
  readonly summaryEvaluators?: readonly SummaryEvaluator[];
  /** 1 to 64 characters of `A-Z a-z 0-9 _ . -`. Default `experiment`. */
  readonly experimentPrefix?: string;
  /** Runs in flight, 1 to 32. Default 4. */
  readonly maxConcurrency?: number;
  /** Times each example runs, 1 to 10. Default 1. */
  readonly numRepetitions?: number;
  /** Keep the target's outputs on the rows. Exactly `true` or `false`. Default `true`. */
  readonly includeOutputs?: boolean;
  /** Cancels the run: no further call starts and the promise rejects with `aborted`. */
  readonly signal?: AbortSignal;
}

const MAX_EXAMPLES = 10_000;
const MAX_EVALUATORS = 32;
const MAX_SUMMARY_EVALUATORS = 16;
const MAX_SCORES_PER_CALL = 20;
const MAX_ID_CHARS = 200;
const MAX_KEY_CHARS = 64;
const MAX_VALUE_CHARS = 200;
const MAX_COMMENT_CHARS = 2_000;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 100_000;
const ROW_CODES: ReadonlySet<string> = new Set(["invalid_score", "invalid_judge_reply", "model_failed", "max_calls", "too_large"]);

// ---------------------------------------------------------------------------
// Own-property reads and validation
// ---------------------------------------------------------------------------

function invalidOption(label: string): never {
  throw new DatasetEvaluationError("invalid_option", `Dataset evaluation: invalid ${label}`);
}
/** Whether the signal has fired; a function, so a check before a call is not narrowed away by one after it. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}
function aborted(): DatasetEvaluationError {
  return new DatasetEvaluationError("aborted", "Dataset evaluation: cancelled");
}

/** Reads an own data property without running accessors or consulting prototypes. Throws `invalid_option` on a bad holder. */
function option(source: unknown, key: string): unknown {
  if (source === null || typeof source !== "object" || types.isProxy(source)) invalidOption("options");
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalidOption(`${key} (accessor)`);
  return descriptor.value;
}

function boundedInteger(value: unknown, label: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalidOption(`${label} (expected an integer from ${min} to ${max})`);
  return value;
}

function exactBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") invalidOption(`${label} (expected true or false)`);
  return value;
}

function isKeyChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 46 || code === 45;
}

/** 1 to 64 characters of `A-Z a-z 0-9 _ . -`, checked one character at a time. */
function isKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_CHARS) return false;
  for (let i = 0; i < value.length; i += 1) if (!isKeyChar(value.charCodeAt(i))) return false;
  return true;
}

function list(value: unknown, label: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || types.isProxy(value)) invalidOption(label);
  const length = value.length;
  if (length < min) invalidOption(`${label} (too few)`);
  if (length > max) throw new DatasetEvaluationError("too_large", `Dataset evaluation: ${label} holds more than ${max} entries`);
  const items: unknown[] = [];
  for (let i = 0; i < length; i += 1) {
    if (!Object.hasOwn(value, i)) invalidOption(`${label} (sparse array)`);
    items.push(value[i]);
  }
  return items;
}

function isPlainRecord(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value) || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** A JSON value with plain objects only, finite numbers, bounded depth and size. */
function isJsonValue(value: unknown): value is JsonValue {
  let nodes = 0;
  const visit = (item: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return false;
    if (item === null || typeof item === "string" || typeof item === "boolean") return true;
    if (typeof item === "number") return Number.isFinite(item);
    if (Array.isArray(item)) {
      if (types.isProxy(item)) return false;
      for (let i = 0; i < item.length; i += 1) if (!Object.hasOwn(item, i) || !visit(item[i], depth + 1)) return false;
      return true;
    }
    if (!isPlainRecord(item)) return false;
    for (const key of Object.keys(item)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || !visit(descriptor.value, depth + 1)) return false;
    }
    return true;
  };
  return visit(value, 0);
}

interface PreparedExample {
  readonly example: DatasetExample;
  readonly id: string;
}

function prepareExample(raw: unknown, index: number): PreparedExample {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) invalidOption("example");
  const idOption = option(raw, "id");
  if (idOption !== undefined && (typeof idOption !== "string" || idOption.length === 0 || idOption.length > MAX_ID_CHARS)) invalidOption("example id");
  const id = idOption ?? `example-${index}`;
  const inputs = option(raw, "inputs");
  if (!isPlainRecord(inputs) || !isJsonValue(inputs)) invalidOption("example inputs");
  const referenceOutputs = option(raw, "referenceOutputs");
  if (referenceOutputs !== undefined && (!isPlainRecord(referenceOutputs) || !isJsonValue(referenceOutputs))) invalidOption("example referenceOutputs");
  const metadata = option(raw, "metadata");
  if (metadata !== undefined && (!isPlainRecord(metadata) || !isJsonValue(metadata))) invalidOption("example metadata");
  return {
    id: id as string,
    example: {
      id: id as string,
      inputs,
      ...(referenceOutputs === undefined ? {} : { referenceOutputs }),
      ...(metadata === undefined ? {} : { metadata })
    }
  };
}

// ---------------------------------------------------------------------------
// Scores
// ---------------------------------------------------------------------------

/** Validates one evaluator's return value; any fault is `invalid_score`. */
function normalizeScores(result: unknown): EvaluatorScore[] {
  const bad = (): never => { throw new DatasetEvaluationError("invalid_score", "Dataset evaluation: an evaluator returned an invalid score"); };
  const items = Array.isArray(result) ? result as unknown[] : [result];
  if (Array.isArray(result) && (types.isProxy(result) || result.length > MAX_SCORES_PER_CALL)) bad();
  const scores: EvaluatorScore[] = [];
  for (const item of items) {
    if (item === null || typeof item !== "object" || Array.isArray(item) || types.isProxy(item)) bad();
    const read = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (descriptor === undefined) return undefined;
      if (!Object.hasOwn(descriptor, "value")) bad();
      return descriptor.value;
    };
    const key = read("key");
    const score = read("score");
    const value = read("value");
    const comment = read("comment");
    if (!isKey(key)) bad();
    if (score !== undefined && (typeof score !== "number" || !Number.isFinite(score))) bad();
    if (value !== undefined && typeof value !== "boolean" && (typeof value !== "string" || value.length === 0 || value.length > MAX_VALUE_CHARS)) bad();
    if (comment !== undefined && (typeof comment !== "string" || comment.length > MAX_COMMENT_CHARS)) bad();
    if (score === undefined && value === undefined) bad();
    scores.push({
      key: key as string,
      ...(score === undefined ? {} : { score: score as number }),
      ...(value === undefined ? {} : { value: value as string | boolean }),
      ...(comment === undefined ? {} : { comment: comment as string })
    });
  }
  return scores;
}

/** The row or summary code for a failed evaluator; a cancellation is rethrown. */
function failureCode(error: unknown, signal: AbortSignal | undefined): DatasetEvaluationErrorCode {
  if (error instanceof DatasetEvaluationError && error.code === "aborted") throw error;
  if (isAborted(signal)) throw aborted();
  if (error instanceof DatasetEvaluationError && ROW_CODES.has(error.code)) return error.code;
  return "evaluator_failed";
}

// A cancellation rejects at once, even when the caller's function ignores the signal; its late result is still observed.
async function cancellable<T>(work: () => PromiseLike<T> | T, signal: AbortSignal | undefined): Promise<T> {
  if (isAborted(signal)) throw aborted();
  if (signal === undefined) return await work();
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(aborted());
      signal.addEventListener("abort", onAbort, { once: true });
      // Checked again in the queued step: a run started in the same tick may have fired the signal first.
      Promise.resolve().then(() => { if (isAborted(signal)) throw aborted(); return work(); }).then((value) => {
        if (isAborted(signal)) reject(aborted());
        else resolve(value);
      }, reject);
    });
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function aggregate(rows: readonly DatasetEvaluationRow[]): Record<string, DatasetAggregate> {
  const sums = new Map<string, { count: number; sum: number; numeric: number; booleans: number; trues: number }>();
  for (const row of rows) {
    for (const score of row.scores) {
      const entry = sums.get(score.key) ?? { count: 0, sum: 0, numeric: 0, booleans: 0, trues: 0 };
      entry.count += 1;
      if (score.score !== undefined) { entry.sum += score.score; entry.numeric += 1; }
      if (typeof score.value === "boolean") { entry.booleans += 1; if (score.value) entry.trues += 1; }
      sums.set(score.key, entry);
    }
  }
  const out: Record<string, DatasetAggregate> = {};
  for (const [key, entry] of sums) {
    defineOwn(out, key, {
      count: entry.count,
      meanScore: entry.numeric === 0 ? null : entry.sum / entry.numeric,
      trueRate: entry.booleans === 0 ? null : entry.trues / entry.booleans
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// evaluateDataset
// ---------------------------------------------------------------------------

/**
 * Runs `target` once per example and repetition, scores each run with every evaluator in order, then runs the
 * summary evaluators over all rows. Rows come back in dataset then repetition order whatever order the runs
 * finish. A target or evaluator that throws is recorded on its row as a code, and the run continues.
 *
 * Rejects with {@link DatasetEvaluationError}: `invalid_option` for a bad option, `too_large` for more than
 * 10,000 examples, `aborted` when `signal` fires.
 */
export async function evaluateDataset(target: EvaluationTarget, options: EvaluateDatasetOptions): Promise<DatasetExperimentResult> {
  if (typeof target !== "function") invalidOption("target");
  const examples = list(option(options, "data"), "data", MAX_EXAMPLES, 1).map(prepareExample);
  const evaluators = optionalFunctions<DatasetEvaluator>(option(options, "evaluators"), "evaluators", MAX_EVALUATORS);
  const summaryEvaluators = optionalFunctions<SummaryEvaluator>(option(options, "summaryEvaluators"), "summaryEvaluators", MAX_SUMMARY_EVALUATORS);
  const prefix = option(options, "experimentPrefix") ?? "experiment";
  if (!isKey(prefix)) invalidOption("experimentPrefix");
  const maxConcurrency = boundedInteger(option(options, "maxConcurrency"), "maxConcurrency", 4, 1, 32);
  const numRepetitions = boundedInteger(option(options, "numRepetitions"), "numRepetitions", 1, 1, 10);
  const includeOutputs = exactBoolean(option(options, "includeOutputs"), "includeOutputs", true);
  const signalOption = option(options, "signal");
  if (signalOption !== undefined && !(signalOption instanceof AbortSignal)) invalidOption("signal");
  const signal = signalOption as AbortSignal | undefined;
  const startedAt = new Date().toISOString();
  if (isAborted(signal)) throw aborted();

  const tasks: Array<() => Promise<DatasetEvaluationRow>> = [];
  for (const prepared of examples) {
    for (let repetition = 0; repetition < numRepetitions; repetition += 1) {
      tasks.push(() => runOne(target, evaluators, prepared, repetition, includeOutputs, signal));
    }
  }
  const rows = await runBounded(tasks, maxConcurrency);
  if (isAborted(signal)) throw aborted();

  const summary: EvaluatorScore[] = [];
  const summaryErrors: DatasetSummaryError[] = [];
  for (let index = 0; index < summaryEvaluators.length; index += 1) {
    if (isAborted(signal)) throw aborted();
    try {
      const evaluator = summaryEvaluators[index]!;
      summary.push(...normalizeScores(await cancellable(() => evaluator(rows, signal), signal)));
    } catch (error) {
      summaryErrors.push({ code: failureCode(error, signal), evaluator: index });
    }
  }
  return {
    protocol: OMEGA_DATASET_EXPERIMENT_PROTOCOL,
    experimentName: `${prefix}-${createId("run")}`,
    rows,
    summary,
    summaryErrors,
    aggregates: aggregate(rows),
    stats: {
      examples: examples.length,
      runs: rows.length,
      targetErrors: rows.filter((row) => row.errors.some((error) => error.stage === "target")).length,
      evaluatorErrors: rows.reduce((sum, row) => sum + row.errors.filter((error) => error.stage === "evaluator").length, 0)
    },
    startedAt,
    finishedAt: new Date().toISOString()
  };
}

function optionalFunctions<T>(value: unknown, label: string, max: number): T[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.length > max) invalidOption(`${label} (at most ${max})`);
  const items = list(value, label, max);
  for (const item of items) if (typeof item !== "function") invalidOption(`${label} (expected functions)`);
  return items as T[];
}

// Each task catches its own target and evaluator failures: runBounded stops starting tasks after the first throw,
// so only a cancellation may escape.
async function runOne(
  target: EvaluationTarget,
  evaluators: readonly DatasetEvaluator[],
  prepared: PreparedExample,
  repetition: number,
  includeOutputs: boolean,
  signal: AbortSignal | undefined
): Promise<DatasetEvaluationRow> {
  const { example, id } = prepared;
  const started = Date.now();
  const scores: EvaluatorScore[] = [];
  const errors: DatasetEvaluationRowError[] = [];
  const finish = (outputs: JsonObject | undefined): DatasetEvaluationRow => ({
    exampleId: id,
    repetition,
    inputs: example.inputs,
    ...(includeOutputs && outputs !== undefined ? { outputs } : {}),
    ...(example.referenceOutputs === undefined ? {} : { referenceOutputs: example.referenceOutputs }),
    scores,
    errors,
    durationMs: Date.now() - started
  });
  if (isAborted(signal)) throw aborted();
  let outputs: JsonObject;
  try {
    const context: EvaluationTargetContext = { exampleId: id, repetition, ...(signal === undefined ? {} : { signal }) };
    const raw = await cancellable(() => target(example.inputs, context), signal);
    if (!isJsonValue(raw)) throw new DatasetEvaluationError("target_failed", "Dataset evaluation: the target returned a value that is not JSON");
    outputs = isPlainRecord(raw) ? raw : { output: raw };
  } catch (error) {
    if (error instanceof DatasetEvaluationError && error.code === "aborted") throw error;
    if (isAborted(signal)) throw aborted();
    errors.push({ stage: "target", code: "target_failed" });
    return finish(undefined);
  }
  for (let index = 0; index < evaluators.length; index += 1) {
    if (isAborted(signal)) throw aborted();
    const evaluator = evaluators[index]!;
    try {
      const run: DatasetEvaluatorRun = {
        inputs: example.inputs,
        outputs,
        ...(example.referenceOutputs === undefined ? {} : { referenceOutputs: example.referenceOutputs }),
        example,
        ...(signal === undefined ? {} : { signal })
      };
      scores.push(...normalizeScores(await cancellable(() => evaluator(run), signal)));
    } catch (error) {
      errors.push({ stage: "evaluator", code: failureCode(error, signal), evaluator: index });
    }
  }
  return finish(outputs);
}

// ---------------------------------------------------------------------------
// LLM judge
// ---------------------------------------------------------------------------

/** Options for {@link createLlmAsJudge}. All fields must be own data properties. */
export interface LlmAsJudgeOptions {
  /** The judge model's provider. */
  readonly provider: ModelProvider;
  /** Model id sent in each request. Default: the provider's id. */
  readonly model?: string;
  /** 1 to 20,000 characters holding at least one of the placeholders `{inputs}`, `{outputs}` and `{reference_outputs}`. */
  readonly prompt: string;
  /** The score's key. Default `score`. */
  readonly feedbackKey?: string;
  /** `false` (default): a boolean verdict, as value true or false and score 1 or 0. `true`: a number from 0 to 1. */
  readonly continuous?: boolean;
  /** 1 to 20 finite numbers; any other score is `invalid_judge_reply`. Replaces the 0 to 1 check. */
  readonly choices?: readonly number[];
  /** Keep the judge's reasoning as the comment (cut to 2,000 characters). Exactly `true` or `false`. Default `true`. */
  readonly useReasoning?: boolean;
  /** Most judge calls this evaluator makes in total. Default 1,000. The call that would pass it is not sent (`max_calls`). */
  readonly maxCalls?: number;
  /** Longest reply, in characters, that is parsed; a longer one is `invalid_judge_reply`. Default 32,768. */
  readonly maxReplyChars?: number;
  /** Longest JSON text, in characters, inserted for one placeholder; a longer one is `too_large`. Default 20,000. */
  readonly maxFieldChars?: number;
}

const PLACEHOLDERS = ["{inputs}", "{outputs}", "{reference_outputs}"] as const;

/** Fills each placeholder once, in a single pass, so a value that holds a placeholder is not filled again. No pattern runs over the text. */
function fillPrompt(template: string, values: Readonly<Record<(typeof PLACEHOLDERS)[number], () => string>>): string {
  let out = "";
  let position = 0;
  for (;;) {
    let best = -1;
    let name: (typeof PLACEHOLDERS)[number] | undefined;
    for (const candidate of PLACEHOLDERS) {
      const at = template.indexOf(candidate, position);
      if (at !== -1 && (best === -1 || at < best)) { best = at; name = candidate; }
    }
    if (name === undefined) return out + template.slice(position);
    out += template.slice(position, best) + values[name]();
    position = best + name.length;
  }
}

/**
 * An evaluator that asks a judge model for a strict-JSON verdict `{"reasoning": string, "score": boolean | number}`.
 * The prompt gets the run's inputs, outputs and reference outputs as canonical JSON; example metadata is never sent.
 * The reply is length-capped before it is parsed. Throws `invalid_option` for a bad option. A failing call is a row
 * error: `invalid_judge_reply`, `model_failed`, `max_calls` or `too_large`.
 */
export function createLlmAsJudge(options: LlmAsJudgeOptions): DatasetEvaluator {
  const provider = option(options, "provider");
  if (provider === null || typeof provider !== "object") invalidOption("provider");
  const generate = ownField(provider as object, "generate");
  const providerId = ownField(provider as object, "id");
  if (typeof generate !== "function") invalidOption("provider.generate");
  const modelOption = option(options, "model");
  if (modelOption !== undefined && (typeof modelOption !== "string" || modelOption.trim() === "")) invalidOption("model");
  if (modelOption === undefined && (typeof providerId !== "string" || providerId.trim() === "")) invalidOption("provider.id");
  const model = (modelOption ?? providerId) as string;
  const template = option(options, "prompt");
  if (typeof template !== "string" || template.length === 0 || template.length > 20_000) invalidOption("prompt");
  if (!PLACEHOLDERS.some((name) => template.includes(name))) invalidOption("prompt (needs {inputs}, {outputs} or {reference_outputs})");
  const feedbackKey = option(options, "feedbackKey") ?? "score";
  if (!isKey(feedbackKey)) invalidOption("feedbackKey");
  const continuous = exactBoolean(option(options, "continuous"), "continuous", false);
  const useReasoning = exactBoolean(option(options, "useReasoning"), "useReasoning", true);
  const choicesOption = option(options, "choices");
  let choices: number[] | undefined;
  if (choicesOption !== undefined) {
    choices = list(choicesOption, "choices", 20, 1) as number[];
    for (const choice of choices) if (typeof choice !== "number" || !Number.isFinite(choice)) invalidOption("choices");
  }
  const maxCalls = boundedInteger(option(options, "maxCalls"), "maxCalls", 1_000, 1, Number.MAX_SAFE_INTEGER);
  const maxReplyChars = boundedInteger(option(options, "maxReplyChars"), "maxReplyChars", 32_768, 1, Number.MAX_SAFE_INTEGER);
  const maxFieldChars = boundedInteger(option(options, "maxFieldChars"), "maxFieldChars", 20_000, 1, Number.MAX_SAFE_INTEGER);
  const shape = choices !== undefined || continuous ? "a number" : "true or false";
  const reasoningShape = useReasoning ? '"reasoning": a short explanation, "score": ' : '"score": ';
  const instruction = `\n\nRespond with only a JSON object: {${reasoningShape}${shape}}.`;
  let calls = 0;

  const field = (value: unknown): string => {
    const json = canonicalJson(value);
    if (json.length > maxFieldChars) throw new DatasetEvaluationError("too_large", "Dataset evaluation: a judge field is over maxFieldChars");
    return json;
  };

  return async (run: DatasetEvaluatorRun): Promise<EvaluatorScore> => {
    const signal = run.signal;
    if (isAborted(signal)) throw aborted();
    const prompt = fillPrompt(template, {
      "{inputs}": () => field(run.inputs),
      "{outputs}": () => field(run.outputs),
      "{reference_outputs}": () => field(run.referenceOutputs ?? null)
    }) + instruction;
    if (calls >= maxCalls) throw new DatasetEvaluationError("max_calls", "Dataset evaluation: the judge reached maxCalls");
    calls += 1;
    const request: ModelRequest = {
      agent: { id: "dataset-judge", name: "Dataset judge", instructions: "", model },
      messages: [{ role: "user", content: prompt }],
      tools: [],
      modalities: ["text"],
      ...(signal === undefined ? {} : { signal })
    };
    let response: unknown;
    try {
      response = await cancellable(() => (generate as (request: ModelRequest) => PromiseLike<ModelResponse>).call(provider, request), signal);
    } catch (error) {
      if (error instanceof DatasetEvaluationError) throw error;
      if (isAborted(signal)) throw aborted();
      throw new DatasetEvaluationError("model_failed", "Dataset evaluation: the judge model call failed");
    }
    const verdict = parseVerdict(replyText(response), maxReplyChars);
    return toScore(verdict, feedbackKey, continuous, choices, useReasoning);
  };
}

function invalidReply(label: string): never {
  throw new DatasetEvaluationError("invalid_judge_reply", `Dataset evaluation: the judge reply is not valid (${label})`);
}

function replyText(response: unknown): string {
  if (response === null || typeof response !== "object" || types.isProxy(response)) invalidReply("response");
  const content = Object.getOwnPropertyDescriptor(response, "content")?.value as unknown;
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || types.isProxy(content)) invalidReply("content");
  let result = "";
  for (let i = 0; i < content.length; i += 1) {
    const part = Object.hasOwn(content, i) ? content[i] as unknown : undefined;
    if (part === null || typeof part !== "object" || types.isProxy(part)) continue;
    if (Object.getOwnPropertyDescriptor(part, "type")?.value !== "text") continue;
    const value = Object.getOwnPropertyDescriptor(part, "text")?.value as unknown;
    if (typeof value !== "string") invalidReply("content part");
    result += value;
  }
  return result;
}

interface Verdict {
  readonly score: unknown;
  readonly reasoning: unknown;
}

/** Parses a bounded JSON reply, with or without one surrounding code fence. The length cap applies before JSON.parse. */
function parseVerdict(reply: string, maxReplyChars: number): Verdict {
  if (reply.length > maxReplyChars) invalidReply("too long");
  let body = reply.trim();
  if (body.startsWith("```") && body.endsWith("```") && body.length >= 6) {
    body = body.slice(3, -3);
    const newline = body.indexOf("\n");
    if (newline !== -1 && !body.slice(0, newline).includes("{")) body = body.slice(newline + 1);
    body = body.trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return invalidReply("not JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) invalidReply("not an object");
  if (!Object.hasOwn(parsed, "score")) invalidReply("no score");
  const record = parsed as Record<string, unknown>;
  return { score: record.score, reasoning: Object.hasOwn(parsed, "reasoning") ? record.reasoning : undefined };
}

function toScore(verdict: Verdict, key: string, continuous: boolean, choices: readonly number[] | undefined, useReasoning: boolean): EvaluatorScore {
  const { score, reasoning } = verdict;
  if (reasoning !== undefined && typeof reasoning !== "string") invalidReply("reasoning");
  const comment = useReasoning && typeof reasoning === "string" && reasoning.trim() !== "" ? { comment: textStart(reasoning.trim(), MAX_COMMENT_CHARS) } : {};
  if (choices !== undefined) {
    if (typeof score !== "number" || !choices.includes(score)) invalidReply("score is not a choice");
    return { key, score, ...comment };
  }
  if (continuous) {
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) invalidReply("score is not from 0 to 1");
    return { key, score, ...comment };
  }
  if (typeof score !== "boolean") invalidReply("score is not a boolean");
  return { key, score: score ? 1 : 0, value: score, ...comment };
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

/** Options for {@link scorerEvaluator}. */
export interface ScorerEvaluatorOptions {
  /** The outputs field holding the candidate text. Default `output`. */
  readonly outputKey?: string;
  /** The reference outputs field holding the expected text. Default `answer`. */
  readonly referenceKey?: string;
}

/**
 * Wraps a {@link ModelGradedEvaluatorScorer}, such as `deterministicStringSimilarityScorer`, as an evaluator. It
 * scores `scorer(expected, actual)` from a string field of the reference outputs and a string field of the outputs;
 * a missing or non-string field is `invalid_score`.
 */
export function scorerEvaluator(key: string, scorer: ModelGradedEvaluatorScorer, options: ScorerEvaluatorOptions = {}): DatasetEvaluator {
  if (!isKey(key)) invalidOption("key");
  if (typeof scorer !== "function") invalidOption("scorer");
  const outputKey = option(options, "outputKey") ?? "output";
  const referenceKey = option(options, "referenceKey") ?? "answer";
  if (typeof outputKey !== "string" || typeof referenceKey !== "string") invalidOption("field key");
  return async (run) => {
    const actual = Object.hasOwn(run.outputs, outputKey as string) ? run.outputs[outputKey as string] : undefined;
    const expectedHolder = run.referenceOutputs;
    const expected = expectedHolder !== undefined && Object.hasOwn(expectedHolder, referenceKey as string) ? expectedHolder[referenceKey as string] : undefined;
    if (typeof actual !== "string" || typeof expected !== "string") throw new DatasetEvaluationError("invalid_score", "Dataset evaluation: the scorer needs a string output and a string reference");
    return { key, score: await scorer(expected, actual) };
  };
}

/** Maps weak-task rows to examples: `{ id: rowId, inputs: { question: taskInput }, referenceOutputs: { answer: correction } }`. */
export function datasetExamplesFromWeakTaskRows(rows: readonly OmegaWeakTaskDatasetRow[]): DatasetExample[] {
  return rows.map((row) => ({
    id: row.rowId,
    inputs: { question: row.taskInput },
    referenceOutputs: { answer: row.correction }
  }));
}
import { textStart } from "./society-text-cut.js";
