/**
 * Self-correcting query engine: re-run a query engine when an evaluator rejects its answer (LlamaIndex
 * `RetryQueryEngine`, `RetrySourceQueryEngine` and `RetryGuidelineQueryEngine`).
 *
 * {@link createSelfCorrectingQueryEngine} wraps a {@link QueryEngine}. Each answer is checked by an evaluator: the
 * built-in faithfulness or answer-relevancy judge (see `evaluateFaithfulness` and `evaluateAnswerRelevancy`) or a
 * function you supply. A rejected answer is retried, at most `maxRetries` times, with one of three strategies:
 *
 * - `"rewrite"`: one model call writes a new search query from the original question and the evaluator's
 *   feedback, and the engine answers the new query.
 * - `"guideline"`: the same, and the prompt also holds your guidelines.
 * - `"drop_sources"`: each source is judged against the answer, the sources that do not support it are dropped, and
 *   the original question is answered again from the kept sources only, with {@link synthesizeResponse} and the
 *   query engine's defaults (`mode: "compact"`, `maxInputTokens: 4000`, citations on). There is no re-retrieval.
 *
 * The loop runs in the calling process: it writes no checkpoint and cannot resume, and `attempts` on the result is
 * the whole record. Errors are {@link SelfCorrectingQueryEngineError}s whose messages carry no question, answer,
 * feedback or model text. An answer that never passes is returned with `pass: false`, not thrown.
 */
import { types } from "node:util";
import { ownField } from "./own-fields.js";
import { QUERY_ENGINE_LIMITS, QueryEngineError, type QueryEngine, type QueryEngineCallOptions, type QueryEngineResponse, type QueryEngineSource } from "./query-engine.js";
import { evaluateAnswerRelevancy, evaluateFaithfulness } from "./rag-evaluators.js";
import { synthesizeResponse } from "./response-synthesis.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "./types.js";

/** The bounds {@link createSelfCorrectingQueryEngine} enforces. */
export const SELF_CORRECTING_QUERY_ENGINE_LIMITS = Object.freeze({
  /** The largest `maxRetries`. */
  maxRetries: 8,
  /** The longest `guidelines`, in UTF-16 code units. */
  guidelines: 10_000,
  /** The longest feedback text that reaches a rewrite prompt, in UTF-16 code units. Longer feedback is cut. */
  feedback: 4_000,
  /** The most sources `"drop_sources"` checks. The rest are dropped. */
  sourcesChecked: 32
});

/** Why a query failed. */
export type SelfCorrectingQueryEngineErrorCode =
  /** An option or the question is missing or malformed. */
  | "invalid_option"
  /** The evaluator threw or returned something malformed. */
  | "evaluate_failed"
  /** The rewrite or re-synthesis model call failed, was declined, or returned no usable text. */
  | "model_failed"
  /** A signal aborted the query. */
  | "aborted";

/** The step a failure happened in. */
export type SelfCorrectingQueryEngineStage = "evaluate" | "rewrite" | "filter" | "resynthesize";

const MESSAGES: Readonly<Record<SelfCorrectingQueryEngineErrorCode, string>> = Object.freeze({
  invalid_option: "an option or the question is missing or malformed",
  evaluate_failed: "the evaluator failed or returned a malformed result",
  model_failed: "the model call failed or returned no usable text",
  aborted: "the query was aborted"
});

/** A typed failure. The message is fixed per code: it carries no question, answer, feedback or model text, and no `cause` is kept. */
export class SelfCorrectingQueryEngineError extends Error {
  override readonly name = "SelfCorrectingQueryEngineError";
  /** What went wrong. */
  readonly code: SelfCorrectingQueryEngineErrorCode;
  /** The step the failure happened in, when it happened in one. */
  readonly stage: SelfCorrectingQueryEngineStage | undefined;

  /** Creates the error for `code`, with its fixed message. */
  constructor(code: SelfCorrectingQueryEngineErrorCode, options?: { readonly stage?: SelfCorrectingQueryEngineStage; readonly detail?: string }) {
    super(`self-correcting query engine: ${MESSAGES[code]}${options?.detail === undefined ? "" : ` (${options.detail})`}`);
    this.code = code;
    this.stage = options?.stage;
  }
}

/** Why an answer was rejected. */
export type SelfCorrectingFeedbackCode = "empty_answer" | "unsupported_claims" | "low_relevancy" | "rejected";

/** What the evaluator returns for one answer. */
export interface SelfCorrectingEvaluation {
  /** Whether the answer is accepted. */
  readonly pass: boolean;
  /** Why it was rejected. It reaches the rewrite prompt and nowhere else. */
  readonly feedback?: string;
}

/** A custom evaluator. Its own model calls are not counted in the result's `calls` and `usage`. */
export type SelfCorrectingEvaluator = (
  question: string,
  response: QueryEngineResponse,
  context: { readonly signal: AbortSignal }
) => Promise<SelfCorrectingEvaluation>;

/** Options for {@link createSelfCorrectingQueryEngine}. Only own data properties are read. */
export interface SelfCorrectingQueryEngineOptions {
  /** The engine whose answers are checked. */
  readonly engine: QueryEngine;
  /** The judge and rewrite model. */
  readonly model: ModelProvider;
  /** Model id sent in each request. Defaults to the provider's `id`. */
  readonly modelName?: string;
  /** The check: `"faithfulness"` (default; claims against the sources), `"relevancy"` or a function. */
  readonly evaluate?: "faithfulness" | "relevancy" | SelfCorrectingEvaluator;
  /** What to do with a rejected answer. Defaults to `"rewrite"`. */
  readonly strategy?: "rewrite" | "drop_sources" | "guideline";
  /** Guidelines for the rewrite. Not blank, at most {@link SELF_CORRECTING_QUERY_ENGINE_LIMITS}.guidelines. Required by `"guideline"` and refused by the other strategies. */
  readonly guidelines?: string;
  /** The score a built-in evaluator must reach, from 0 to 1. Defaults to 0.8. */
  readonly minScore?: number;
  /** Most retries after the first answer, from 0 to 8. Defaults to 2. */
  readonly maxRetries?: number;
  /** Cancels every query of the engine. */
  readonly signal?: AbortSignal;
}

/** One answer's record. It holds no answer, feedback or source text. */
export interface SelfCorrectingAttempt {
  /** The query the answer was produced for. `"drop_sources"` re-answers the original question. */
  readonly query: string;
  /** Whether the answer passed. */
  readonly pass: boolean;
  /** Why it failed. Absent when it passed. */
  readonly feedbackCode?: SelfCorrectingFeedbackCode;
}

/**
 * The last answer, with `pass` and one record per answer. `calls` and `usage` sum every model call of the run
 * (engine answers, built-in judge calls, rewrites and re-syntheses), but not a custom evaluator's own calls.
 */
export type SelfCorrectingQueryResponse = QueryEngineResponse & {
  readonly pass: boolean;
  readonly attempts: readonly SelfCorrectingAttempt[];
};

/** A query engine that retries a rejected answer. There is no `streamQuery` yet. */
export interface SelfCorrectingQueryEngine {
  /**
   * Answers, checks the answer and retries while it fails and retries remain.
   *
   * @throws SelfCorrectingQueryEngineError (see {@link SelfCorrectingQueryEngineErrorCode})
   * @throws whatever the wrapped engine throws, other than an abort.
   */
  query(question: string, call?: QueryEngineCallOptions): Promise<SelfCorrectingQueryResponse>;
}

const DEFAULT_MIN_SCORE = 0.8;
const DEFAULT_MAX_RETRIES = 2;
const STRATEGIES = ["rewrite", "drop_sources", "guideline"] as const;
type Strategy = (typeof STRATEGIES)[number];
const NO_SUPPORT_FEEDBACK = "The answer was not supported by the documents found.";
const LOW_RELEVANCY_FEEDBACK = "The answer does not address the question directly.";
const RESYNTHESIS_MAX_INPUT_TOKENS = 4_000;
// The most source texts one faithfulness judgment reads, matching evaluateFaithfulness's default cap.
const JUDGED_CONTEXTS = 100;
const USAGE_FIELDS = [
  "inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens", "cacheWrite1hInputTokens", "providerReportedCost", "costUsd"
] as const;

function invalid(what: string): never {
  throw new SelfCorrectingQueryEngineError("invalid_option", { detail: what });
}

// An own data property only: neither a prototype's field nor an accessor is read.
function option(value: object, key: string, label: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(`${label} is an accessor`);
  return descriptor.value;
}

function record(value: unknown, label: string): object {
  if (value === null || typeof value !== "object" || types.isProxy(value)) invalid(label);
  return value;
}

function retries(value: unknown): number {
  const result = value === undefined ? DEFAULT_MAX_RETRIES : value;
  if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0 || result > SELF_CORRECTING_QUERY_ENGINE_LIMITS.maxRetries) {
    invalid(`maxRetries: expected a whole number from 0 to ${SELF_CORRECTING_QUERY_ENGINE_LIMITS.maxRetries}`);
  }
  return result;
}

function aborted(): SelfCorrectingQueryEngineError {
  return new SelfCorrectingQueryEngineError("aborted");
}

// Settles with `aborted` when the signal aborts, even if the work ignores it.
async function cancellable<T>(work: () => T | PromiseLike<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw aborted();
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(aborted());
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve().then(work).then((value) => (signal.aborted ? reject(aborted()) : resolve(value)), reject);
    });
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content as unknown[]) {
    if (part === null || typeof part !== "object") continue;
    const value: unknown = ownField(part, "text");
    if (ownField(part, "type") === "text" && typeof value === "string") text += value;
  }
  return text;
}

function cut(text: string, max: number): string {
  return text.length > max ? textStart(text, max) : text;
}

interface Settings {
  readonly engine: object;
  readonly query: (question: string, call?: QueryEngineCallOptions) => unknown;
  readonly model: ModelProvider;
  readonly generate: ModelProvider["generate"];
  readonly modelName: string;
  readonly evaluate: "faithfulness" | "relevancy" | SelfCorrectingEvaluator;
  readonly strategy: Strategy;
  readonly guidelines: string | undefined;
  readonly minScore: number;
  readonly maxRetries: number;
  readonly signal: AbortSignal | undefined;
}

function settings(options: unknown): Settings {
  const root = record(options, "options");
  const engine = record(option(root, "engine", "engine"), "engine");
  const query = ownField(engine, "query");
  if (typeof query !== "function") invalid("engine (expected a query function)");
  const model = record(option(root, "model", "model"), "model");
  const generate = ownField(model, "generate");
  if (typeof generate !== "function") invalid("model (expected a generate function)");
  const modelName = option(root, "modelName", "modelName") ?? ownField(model, "id");
  if (typeof modelName !== "string" || modelName.trim() === "") invalid("modelName");
  const evaluate = option(root, "evaluate", "evaluate") ?? "faithfulness";
  if (evaluate !== "faithfulness" && evaluate !== "relevancy" && typeof evaluate !== "function") invalid("evaluate (expected faithfulness, relevancy or a function)");
  const strategy = option(root, "strategy", "strategy") ?? "rewrite";
  if (typeof strategy !== "string" || !(STRATEGIES as readonly string[]).includes(strategy)) invalid(`strategy (expected one of ${STRATEGIES.join(", ")})`);
  const guidelines = option(root, "guidelines", "guidelines");
  if (guidelines !== undefined) {
    if (typeof guidelines !== "string" || guidelines.trim() === "" || guidelines.length > SELF_CORRECTING_QUERY_ENGINE_LIMITS.guidelines) {
      invalid(`guidelines (expected non-blank text of at most ${SELF_CORRECTING_QUERY_ENGINE_LIMITS.guidelines} characters)`);
    }
    if (strategy !== "guideline") invalid("guidelines (only the guideline strategy takes them)");
  } else if (strategy === "guideline") {
    invalid("guidelines (required by the guideline strategy)");
  }
  const minScore = option(root, "minScore", "minScore") ?? DEFAULT_MIN_SCORE;
  if (typeof minScore !== "number" || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) invalid("minScore: expected a number from 0 to 1");
  const maxRetries = retries(option(root, "maxRetries", "maxRetries"));
  const signal = option(root, "signal", "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal");
  return {
    engine,
    query: query as Settings["query"],
    model: model as ModelProvider,
    generate: generate as ModelProvider["generate"],
    modelName,
    evaluate: evaluate as Settings["evaluate"],
    strategy: strategy as Strategy,
    guidelines: guidelines as string | undefined,
    minScore,
    maxRetries,
    signal: signal as AbortSignal | undefined
  };
}

function callSignal(call: unknown): AbortSignal | undefined {
  if (call === undefined) return undefined;
  const signal = option(record(call, "call options"), "signal", "call options.signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("call options.signal");
  return signal as AbortSignal | undefined;
}

function checkQuestion(question: unknown): string {
  if (typeof question !== "string" || question.trim() === "" || question.length > QUERY_ENGINE_LIMITS.question) {
    invalid(`question: expected non-blank text of at most ${QUERY_ENGINE_LIMITS.question} characters`);
  }
  return question;
}

/** The totals of a run: model calls and each usage field any call reported. */
class Tally {
  calls = 0;
  private readonly usage: Record<string, number> = {};

  add(calls: unknown, usage: unknown): void {
    if (typeof calls === "number" && Number.isFinite(calls) && calls > 0) this.calls += calls;
    if (usage === null || typeof usage !== "object") return;
    for (const field of USAGE_FIELDS) {
      const value: unknown = ownField(usage, field);
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) this.usage[field] = (this.usage[field] ?? 0) + value;
    }
  }

  totals(): ModelUsage {
    return { ...this.usage };
  }
}

/** The part of an engine answer the loop reads and returns, copied from what the engine handed back. */
interface Answer {
  readonly answer: string;
  readonly sources: QueryEngineSource[];
  readonly sourceIds: string[];
  readonly citedDocuments: number[];
  readonly unknownCitations: number;
}

function readAnswer(value: unknown): Answer {
  if (value === null || typeof value !== "object" || types.isProxy(value)) throw new SelfCorrectingQueryEngineError("evaluate_failed", { stage: "evaluate" });
  const answer: unknown = ownField(value, "answer");
  const sources: unknown = ownField(value, "sources");
  if (typeof answer !== "string" || !Array.isArray(sources) || types.isProxy(sources)) throw new SelfCorrectingQueryEngineError("evaluate_failed", { stage: "evaluate" });
  const sourceIds: unknown = ownField(value, "sourceIds");
  const citedDocuments: unknown = ownField(value, "citedDocuments");
  const unknownCitations: unknown = ownField(value, "unknownCitations");
  return {
    answer,
    sources: sources.filter((source): source is QueryEngineSource => source !== null && typeof source === "object" && typeof ownField(source, "pageContent") === "string"),
    sourceIds: Array.isArray(sourceIds) ? (sourceIds as string[]) : [],
    citedDocuments: Array.isArray(citedDocuments) ? (citedDocuments as number[]) : [],
    unknownCitations: typeof unknownCitations === "number" ? unknownCitations : 0
  };
}

function pageContent(source: QueryEngineSource): string {
  const text: unknown = ownField(source, "pageContent");
  return typeof text === "string" ? text : "";
}

interface Verdict {
  readonly pass: boolean;
  readonly code?: SelfCorrectingFeedbackCode;
  readonly feedback: string;
}

/**
 * Wraps `options.engine` so a rejected answer is retried.
 *
 * @throws SelfCorrectingQueryEngineError with code `invalid_option`, when an option is malformed.
 */
export function createSelfCorrectingQueryEngine(options: SelfCorrectingQueryEngineOptions): SelfCorrectingQueryEngine {
  const config = settings(options);

  const run = async (question: string, signal: AbortSignal): Promise<SelfCorrectingQueryResponse> => {
    const tally = new Tally();

    const fail = (error: unknown, code: SelfCorrectingQueryEngineErrorCode, stage: SelfCorrectingQueryEngineStage): SelfCorrectingQueryEngineError => {
      if (signal.aborted) return aborted();
      if (error instanceof SelfCorrectingQueryEngineError) return error;
      return new SelfCorrectingQueryEngineError(code, { stage });
    };

    const ask = async (query: string): Promise<Answer> => {
      let response: unknown;
      try {
        response = await cancellable(() => config.query.call(config.engine, query, { signal }), signal);
      } catch (error) {
        if (signal.aborted || (error instanceof QueryEngineError && error.code === "aborted")) throw aborted();
        throw error;
      }
      if (signal.aborted) throw aborted();
      const answer = readAnswer(response);
      tally.add(ownField(response as object, "calls"), ownField(response as object, "usage"));
      return answer;
    };

    const judge = async (current: Answer): Promise<Verdict> => {
      if (current.answer.trim() === "") return { pass: false, code: "empty_answer", feedback: NO_SUPPORT_FEEDBACK };
      const base = { provider: config.model, model: config.modelName, signal };
      try {
        if (config.evaluate === "faithfulness") {
          const contexts = current.sources.map(pageContent).filter((text) => text.trim() !== "").slice(0, JUDGED_CONTEXTS);
          if (contexts.length === 0) return { pass: false, code: "unsupported_claims", feedback: NO_SUPPORT_FEEDBACK };
          const result = await evaluateFaithfulness({ ...base, answer: current.answer, contexts });
          tally.add(result.calls, result.usage);
          if (result.score >= config.minScore) return { pass: true, feedback: "" };
          const unsupported = result.details.claims.filter((claim) => !claim.supported).map((claim) => claim.claim);
          return {
            pass: false,
            code: "unsupported_claims",
            feedback: unsupported.length === 0 ? NO_SUPPORT_FEEDBACK : `These claims in the answer were not supported by the documents found: ${unsupported.join("; ")}`
          };
        }
        if (config.evaluate === "relevancy") {
          const result = await evaluateAnswerRelevancy({ ...base, question, answer: current.answer });
          tally.add(result.calls, result.usage);
          return result.score >= config.minScore ? { pass: true, feedback: "" } : { pass: false, code: "low_relevancy", feedback: LOW_RELEVANCY_FEEDBACK };
        }
        const evaluator = config.evaluate;
        const response: QueryEngineResponse = { ...current, sources: [...current.sources], calls: 0, usage: {} };
        const result: unknown = await cancellable(() => evaluator(question, response, { signal }), signal);
        if (result === null || typeof result !== "object" || types.isProxy(result)) throw new SelfCorrectingQueryEngineError("evaluate_failed", { stage: "evaluate" });
        const pass = Object.getOwnPropertyDescriptor(result, "pass")?.value as unknown;
        const feedback = Object.getOwnPropertyDescriptor(result, "feedback")?.value as unknown;
        if (typeof pass !== "boolean" || (feedback !== undefined && typeof feedback !== "string")) throw new SelfCorrectingQueryEngineError("evaluate_failed", { stage: "evaluate" });
        if (pass) return { pass: true, feedback: "" };
        return { pass: false, code: "rejected", feedback: typeof feedback === "string" && feedback.trim() !== "" ? feedback : NO_SUPPORT_FEEDBACK };
      } catch (error) {
        throw fail(error, "evaluate_failed", "evaluate");
      }
    };

    const rewrite = async (feedback: string): Promise<string> => {
      const prompt =
        "A search query was answered, but the answer failed a check. Write one new search query that is more likely to find documents that answer the original question.\n\n" +
        `Original question:\n${question}\n\nFeedback on the answer:\n${cut(feedback, SELF_CORRECTING_QUERY_ENGINE_LIMITS.feedback)}\n\n` +
        (config.guidelines === undefined ? "" : `Guidelines:\n${config.guidelines}\n\n`) +
        "Reply with only the new search query.";
      const request: ModelRequest = {
        agent: { id: "self-correcting-query-engine", name: "Self-correcting query engine", instructions: "", model: config.modelName },
        messages: [{ role: "user", content: prompt }],
        tools: [],
        modalities: ["text"],
        signal
      };
      let response: ModelResponse;
      try {
        response = await cancellable(() => config.generate.call(config.model, request), signal);
      } catch (error) {
        throw fail(error, "model_failed", "rewrite");
      }
      if (signal.aborted) throw aborted();
      const usage: unknown = response === null || typeof response !== "object" ? undefined : ownField(response, "usage");
      tally.add(1, usage);
      const decline: unknown = response === null || typeof response !== "object" ? undefined : Object.getOwnPropertyDescriptor(response, "decline")?.value;
      if (decline !== undefined && decline !== null) throw new SelfCorrectingQueryEngineError("model_failed", { stage: "rewrite" });
      const text = contentText(response === null || typeof response !== "object" ? undefined : ownField(response, "content")).trim();
      if (text === "" || text.length > QUERY_ENGINE_LIMITS.question) throw new SelfCorrectingQueryEngineError("model_failed", { stage: "rewrite" });
      return text;
    };

    /** The answer re-made from the sources that support it, or `undefined` when nothing useful can be kept. */
    const dropSources = async (current: Answer): Promise<Answer | undefined> => {
      if (current.answer.trim() === "") return undefined;
      const checked = current.sources.slice(0, SELF_CORRECTING_QUERY_ENGINE_LIMITS.sourcesChecked);
      const kept: QueryEngineSource[] = [];
      for (const source of checked) {
        const text = pageContent(source);
        if (text.trim() === "") continue;
        try {
          const result = await evaluateFaithfulness({ provider: config.model, model: config.modelName, signal, answer: current.answer, contexts: [text] });
          tally.add(result.calls, result.usage);
          if (result.score > 0) kept.push(source);
        } catch (error) {
          throw fail(error, "evaluate_failed", "filter");
        }
      }
      if (kept.length === 0 || kept.length === current.sources.length) return undefined;
      try {
        const result = await synthesizeResponse(
          question,
          kept.map((source) => {
            const id: unknown = ownField(source, "id");
            return { ...(typeof id === "string" ? { id } : {}), pageContent: pageContent(source), metadata: {} };
          }),
          { model: config.model, modelName: config.modelName, maxInputTokens: RESYNTHESIS_MAX_INPUT_TOKENS, mode: "compact", citations: true, signal }
        );
        tally.add(result.calls, result.usage);
        return { answer: result.answer, sources: kept, sourceIds: result.sourceIds, citedDocuments: result.citedDocuments, unknownCitations: result.unknownCitations };
      } catch (error) {
        throw fail(error, "model_failed", "resynthesize");
      }
    };

    const attempts: SelfCorrectingAttempt[] = [];
    let query = question;
    let current = await ask(query);
    for (let retry = 0; ; retry++) {
      const verdict = await judge(current);
      attempts.push({ query, pass: verdict.pass, ...(verdict.code === undefined ? {} : { feedbackCode: verdict.code }) });
      if (verdict.pass || retry >= config.maxRetries) {
        return { ...current, calls: tally.calls, usage: tally.totals(), pass: verdict.pass, attempts };
      }
      if (config.strategy === "drop_sources") {
        const next = await dropSources(current);
        if (next === undefined) return { ...current, calls: tally.calls, usage: tally.totals(), pass: false, attempts };
        current = next;
      } else {
        query = await rewrite(verdict.feedback);
        current = await ask(query);
      }
    }
  };

  return {
    async query(question: string, call?: QueryEngineCallOptions): Promise<SelfCorrectingQueryResponse> {
      const own = callSignal(call);
      const outer = config.signal !== undefined && own !== undefined && config.signal !== own ? AbortSignal.any([config.signal, own]) : own ?? config.signal;
      if (outer?.aborted) throw aborted();
      return await run(checkQuestion(question), outer ?? new AbortController().signal);
    }
  };
}
import { textStart } from "./society-text-cut.js";
