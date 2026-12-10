/**
 * Sub-question query engine: answer a question that spans several named sources by splitting it into one
 * sub-question per source, answering each from its own retriever with cited response synthesis, and combining
 * the sub-answers into one answer whose citations reach the underlying document ids.
 *
 * {@link createSubQuestionEngine} makes one model call to plan the sub-questions, then answers them with
 * bounded concurrency through {@link synthesizeResponse}, then makes one more synthesis over the sub-answers.
 * Every model call, in every step, counts against one `maxCalls` cap. Errors are {@link SubQuestionEngineError}s
 * whose messages carry no question, document, plan or answer text.
 */
import { types } from "node:util";
import { ownField } from "./own-fields.js";
import {
  RESPONSE_SYNTHESIS_MAX_CALLS,
  RESPONSE_SYNTHESIS_MAX_INPUT_TOKENS,
  ResponseSynthesisError,
  synthesizeResponse,
  type ResponseSynthesisMode
} from "./response-synthesis.js";
import type { TokenTokenizer } from "./token-splitter.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "./types.js";
import type { Doc } from "./vector-store.js";

/** The bounds {@link createSubQuestionEngine} enforces. */
export const SUB_QUESTION_ENGINE_LIMITS = Object.freeze({
  /** The most sources one engine accepts. */
  sources: 32,
  /** The longest source name, in UTF-16 code units. */
  sourceName: 128,
  /** The longest source description, in UTF-16 code units. */
  sourceDescription: 2_000,
  /** The largest `maxSubQuestions`. */
  maxSubQuestions: 8,
  /** The largest `concurrency`. */
  concurrency: 8,
  /** The longest question `ask` accepts, in UTF-16 code units. */
  question: 32_768,
  /** The longest planning reply that is parsed, in UTF-16 code units; a longer one is `invalid_plan`. */
  planReply: 32_768,
  /** The longest planned sub-question, in UTF-16 code units; a longer one is `invalid_plan`. */
  subQuestion: 8_192
});

/**
 * The planning prompt. `{sources}` is filled with one line per source (its name as a JSON string, a colon and
 * its description), `{max}` with `maxSubQuestions` and `{question}` with the question, in one pass.
 */
export const SUB_QUESTION_ENGINE_PROMPT =
  "Split the question below into sub-questions. Each sub-question is answered from exactly one of these sources:\n" +
  "{sources}\n" +
  "Write at most {max} sub-questions, only as many as the question needs. Reply with only a JSON array, such as " +
  "[{\"source\": \"<source name>\", \"question\": \"<sub-question>\"}], using the source names exactly as written above.\n" +
  "Question: {question}\nJSON:";

/** Why a sub-question run failed. */
export type SubQuestionEngineErrorCode =
  /** An option is missing or malformed. */
  | "invalid_options"
  /** The question is not a non-empty string within {@link SUB_QUESTION_ENGINE_LIMITS}.question. */
  | "invalid_question"
  /** The planning call failed; the provider's error is the `cause`. */
  | "model_failed"
  /** The provider declined the planning call (`ModelResponse.decline`). */
  | "model_declined"
  /** The planning reply had content that is not text. */
  | "invalid_response"
  /** The planning reply is too long, is not JSON, or is not an array of `{ source, question }` string records. */
  | "invalid_plan"
  /** The plan named no known source, so there is nothing to answer. */
  | "no_sub_questions"
  /** A source's retriever failed or returned something that is not documents; its error is the `cause`. */
  | "retrieval_failed"
  /** A sub-answer or the final answer failed in {@link synthesizeResponse}; its `ResponseSynthesisError` is the `cause`. */
  | "synthesis_failed"
  /** The next model call would exceed `maxCalls`; no such call is made. */
  | "max_calls_exceeded";

/** A typed failure. The message never contains question, document, plan or answer text. */
export class SubQuestionEngineError extends Error {
  override readonly name = "SubQuestionEngineError";
  /** What went wrong. */
  readonly code: SubQuestionEngineErrorCode;
  /** For `retrieval_failed` and a sub-answer's `synthesis_failed`: the 1-based number of the sub-question. */
  readonly subQuestion: number | undefined;

  constructor(code: SubQuestionEngineErrorCode, message: string, options?: { cause?: unknown; subQuestion?: number }) {
    super(`sub-question engine: ${message}`, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.subQuestion = options?.subQuestion;
  }
}

/** One named source the planner can route a sub-question to. */
export interface SubQuestionSource {
  /** A unique, non-empty name; the planner must use it exactly. */
  readonly name: string;
  /** What the source holds, shown to the planner. */
  readonly description: string;
  /** Retrieves the documents for one sub-question, such as `asRetriever(store)` or a BM25 retriever. */
  readonly retriever: { invoke(query: string): Promise<readonly Doc[]> };
}

/** How each sub-answer and the final answer are synthesized. Only own data properties are read. */
export interface SubQuestionSynthesisOptions {
  /** The {@link synthesizeResponse} mode for every synthesis. @default "compact" */
  readonly mode?: ResponseSynthesisMode;
  /** The most tokens one synthesis call's prompt may hold. @default 4000 */
  readonly maxInputTokens?: number;
  /** Counts prompt tokens. @default approximateTokenizer */
  readonly tokenizer?: TokenTokenizer;
}

/** Options for {@link createSubQuestionEngine}. Only own data properties are read. */
export interface SubQuestionEngineOptions {
  /** The sources, from 1 to {@link SUB_QUESTION_ENGINE_LIMITS}.sources, with unique names. */
  readonly sources: readonly SubQuestionSource[];
  /** The model that plans, answers each sub-question and writes the final answer. */
  readonly model: ModelProvider;
  /** The model name sent in each request (`agent.model`). @default the provider's id */
  readonly modelName?: string;
  /** The most sub-questions kept from the plan, from 1 to 8; later ones are dropped and counted. @default 4 */
  readonly maxSubQuestions?: number;
  /** How many sub-questions are retrieved and answered at once, from 1 to 8. @default 2 */
  readonly concurrency?: number;
  /** How the sub-answers and the final answer are synthesized. Citations are always on. */
  readonly synthesis?: SubQuestionSynthesisOptions;
  /** The most model calls one `ask` makes, planning and every synthesis included. @default 32 */
  readonly maxCalls?: number;
  /** Cancels every `ask`: no call starts after it aborts, and the run rejects with its reason. */
  readonly signal?: AbortSignal;
}

/** One planned sub-question and its answer. */
export interface SubQuestionAnswer {
  /** The source it was routed to. */
  readonly source: string;
  /** The sub-question. */
  readonly question: string;
  /** The answer from that source's documents; its `[n]` citations refer to those documents. Empty when none were retrieved. */
  readonly answer: string;
  /** The ids of the documents the sub-answer cited, in order of first citation. */
  readonly sourceIds: string[];
}

/** Sub-questions the plan proposed that were not answered. */
export interface DroppedSubQuestions {
  /** Named a source that is not configured. */
  readonly unknownSource: number;
  /** Repeated an earlier sub-question to the same source. */
  readonly duplicate: number;
  /** Came after `maxSubQuestions` were already kept. */
  readonly overLimit: number;
}

/** What {@link SubQuestionEngine.ask} returns. */
export interface SubQuestionEngineResult {
  /** The final answer. Its `[n]` citations refer to `subQuestions[n - 1]`; numbers that match none are removed. */
  readonly answer: string;
  /** Each answered sub-question, in plan order. */
  readonly subQuestions: SubQuestionAnswer[];
  /** The 1-based numbers of the sub-questions the final answer cited, in order of first citation. */
  readonly citedSubQuestions: number[];
  /** The document ids the cited sub-answers cited, in order of first citation, each once. */
  readonly sourceIds: string[];
  /** Planned sub-questions that were dropped. */
  readonly dropped: DroppedSubQuestions;
  /** The number of model calls made. */
  readonly calls: number;
  /** Each usage field any call reported, summed over the calls. */
  readonly usage: ModelUsage;
}

/** A sub-question engine. */
export interface SubQuestionEngine {
  /**
   * Plans, answers and combines. `options.signal` cancels this call as well as the engine's own signal.
   *
   * @throws SubQuestionEngineError (see {@link SubQuestionEngineErrorCode})
   * @throws the signal's reason when a signal aborts; no call starts after that.
   */
  ask(question: string, options?: { readonly signal?: AbortSignal }): Promise<SubQuestionEngineResult>;
}

const DEFAULT_MAX_CALLS = 32;
const DEFAULT_MAX_SUB_QUESTIONS = 4;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_MAX_INPUT_TOKENS = 4_000;
const MODES: readonly ResponseSynthesisMode[] = ["compact", "refine", "tree_summarize", "simple", "accumulate"];
const USAGE_FIELDS = [
  "inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens", "providerReportedCost", "costUsd"
] as const;

function invalid(what: string): never {
  throw new SubQuestionEngineError("invalid_options", `invalid ${what}`);
}

// An own data property only: neither a prototype's field nor an accessor is read.
function option(value: object, key: string, label: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(`${label} (an accessor)`);
  return descriptor.value;
}

function record(value: unknown, label: string): object {
  if (value === null || typeof value !== "object" || types.isProxy(value)) invalid(label);
  return value;
}

function integer(value: unknown, label: string, fallback: number, max: number): number {
  const result = value === undefined ? fallback : value;
  if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 1 || result > max) {
    invalid(`${label} (expected a whole number from 1 to ${max})`);
  }
  return result;
}

function boundedText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) invalid(`${label} (expected a non-empty string of at most ${max} characters)`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Settles with the signal's reason when it aborts, even if the work ignores the signal.
async function cancellable<T>(work: () => T | PromiseLike<T>, signal: AbortSignal | undefined): Promise<T> {
  signal?.throwIfAborted();
  if (signal === undefined) return await work();
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve().then(work).then((value) => (signal.aborted ? reject(signal.reason) : resolve(value)), reject);
    });
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function responseText(response: unknown): string {
  const bad = () => new SubQuestionEngineError("invalid_response", "the planning call returned content that is not text");
  if (response === null || typeof response !== "object") throw bad();
  const content = Object.getOwnPropertyDescriptor(response, "content")?.value as unknown;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw bad();
  let text = "";
  for (const part of content as unknown[]) {
    if (part === null || typeof part !== "object") throw bad();
    const type = Object.getOwnPropertyDescriptor(part, "type")?.value as unknown;
    if (type === "image" || type === "audio" || type === "video" || type === "file" || type === "event") continue;
    const value = Object.getOwnPropertyDescriptor(part, "text")?.value as unknown;
    if (type !== "text" || typeof value !== "string") throw bad();
    text += value;
  }
  return text;
}

/** The call count and usage one `ask` shares across planning and every synthesis. */
class Ledger {
  calls = 0;
  private readonly usage: Record<string, number> = {};

  constructor(readonly maxCalls: number) {}

  /** Takes one call, or throws `max_calls_exceeded` without taking it. */
  take(): void {
    if (this.calls >= this.maxCalls) {
      throw new SubQuestionEngineError("max_calls_exceeded", `the run needs more than maxCalls (${this.maxCalls}) model calls`);
    }
    this.calls += 1;
  }

  record(response: unknown): void {
    const usage = response === null || typeof response !== "object" ? undefined : (Object.getOwnPropertyDescriptor(response, "usage")?.value as unknown);
    if (usage === null || typeof usage !== "object") return;
    for (const field of USAGE_FIELDS) {
      const value = Object.getOwnPropertyDescriptor(usage, field)?.value as unknown;
      if (typeof value === "number" && Number.isFinite(value)) this.usage[field] = (this.usage[field] ?? 0) + value;
    }
  }

  totals(): ModelUsage {
    return { ...this.usage };
  }
}

/** The text between the first line and a closing fence, when the reply is a fenced block; found with indexOf only. */
function unfence(reply: string): string {
  const text = reply.trim();
  if (!text.startsWith("```")) return text;
  const firstLineEnd = text.indexOf("\n");
  if (firstLineEnd === -1 || !text.endsWith("```") || text.length < firstLineEnd + 4) return text;
  return text.slice(firstLineEnd + 1, text.length - 3).trim();
}

interface Plan {
  readonly items: { readonly source: string; readonly question: string }[];
  readonly dropped: DroppedSubQuestions;
}

function parsePlan(reply: string, names: ReadonlySet<string>, max: number): Plan {
  const bad = (what: string) => new SubQuestionEngineError("invalid_plan", `the planning reply ${what}`);
  if (reply.length > SUB_QUESTION_ENGINE_LIMITS.planReply) throw bad(`is longer than ${SUB_QUESTION_ENGINE_LIMITS.planReply} characters`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfence(reply)) as unknown;
  } catch {
    throw bad("is not JSON");
  }
  if (!Array.isArray(parsed)) throw bad("is not a JSON array");
  const items: { source: string; question: string }[] = [];
  const seen = new Set<string>();
  let unknownSource = 0;
  let duplicate = 0;
  let overLimit = 0;
  for (let index = 0; index < parsed.length; index++) {
    const item: unknown = parsed[index];
    const shape = () => bad(`item ${index + 1} is not a { source, question } record of non-empty strings`);
    if (!isRecord(item)) throw shape();
    const keys = Object.keys(item);
    if (keys.length !== 2 || !Object.hasOwn(item, "source") || !Object.hasOwn(item, "question")) throw shape();
    const source = item["source"];
    const question = item["question"];
    if (typeof source !== "string" || typeof question !== "string" || question.trim() === "") throw shape();
    if (question.length > SUB_QUESTION_ENGINE_LIMITS.subQuestion) throw bad(`item ${index + 1} has a sub-question longer than ${SUB_QUESTION_ENGINE_LIMITS.subQuestion} characters`);
    if (!names.has(source)) {
      unknownSource += 1;
      continue;
    }
    const key = JSON.stringify([source, question.trim()]);
    if (seen.has(key)) {
      duplicate += 1;
      continue;
    }
    if (items.length >= max) {
      overLimit += 1;
      continue;
    }
    seen.add(key);
    items.push({ source, question: question.trim() });
  }
  return { items, dropped: { unknownSource, duplicate, overLimit } };
}

/** A bracketed list of numbers, `[1]` or `[3, 9]`: the citation form {@link synthesizeResponse} writes. */
const CITATION = /\[\d+(?:\s*,\s*\d+)*\]/g;
const WORD = /[A-Za-z0-9_]/;

/**
 * The sub-answer without its own document citations, so the final prompt's numbers are the only ones the model
 * sees. As in response synthesis, a bracketed number right after an ASCII letter, digit or underscore is kept.
 */
function withoutCitations(answer: string): string {
  let text = "";
  let last = 0;
  for (const match of answer.matchAll(CITATION)) {
    const start = match.index;
    const before = start === 0 ? "" : (answer[start - 1] as string);
    if (WORD.test(before)) continue;
    let end = start;
    while (end > last && (answer[end - 1] === " " || answer[end - 1] === "\t")) end -= 1;
    text += answer.slice(last, end);
    last = start + match[0].length;
  }
  return text + answer.slice(last);
}

const FINAL_TEMPLATE =
  "Answers to sub-questions of the query are below. Each starts with its number in brackets.\n---------------------\n{context}\n---------------------\n" +
  "Using only these answers and no prior knowledge, answer the query. " +
  "Cite each answer you use by its bracketed number, such as [1] or [2][3].\nQuery: {query}\nAnswer:";
const FINAL_REFINE_TEMPLATE =
  "The original query is: {query}\nThe existing answer is: {answer}\n" +
  "Refine the existing answer, only if needed, with the additional sub-question answers below. Each starts with its number in brackets. " +
  "Keep the existing citations and cite each new answer you use by its bracketed number. " +
  "If they do not help, return the existing answer unchanged.\n---------------------\n{context}\n---------------------\nRefined answer:";

interface Settings {
  readonly sources: ReadonlyMap<string, { readonly description: string; readonly retriever: object; readonly invoke: (query: string) => unknown }>;
  readonly provider: ModelProvider;
  readonly generate: ModelProvider["generate"];
  readonly modelName: string;
  readonly maxSubQuestions: number;
  readonly concurrency: number;
  readonly maxCalls: number;
  readonly mode: ResponseSynthesisMode;
  readonly maxInputTokens: number;
  readonly tokenizer: TokenTokenizer | undefined;
  readonly signal: AbortSignal | undefined;
}

function settings(options: unknown): Settings {
  const root = record(options, "options");
  const list = option(root, "sources", "sources");
  if (!Array.isArray(list) || types.isProxy(list) || list.length < 1 || list.length > SUB_QUESTION_ENGINE_LIMITS.sources) {
    invalid(`sources (expected an array of 1 to ${SUB_QUESTION_ENGINE_LIMITS.sources} sources)`);
  }
  const sources = new Map<string, { description: string; retriever: object; invoke: (query: string) => unknown }>();
  for (let index = 0; index < list.length; index++) {
    const label = `sources[${index}]`;
    const source = record(option(list, String(index), label), label);
    const name = boundedText(option(source, "name", `${label}.name`), `${label}.name`, SUB_QUESTION_ENGINE_LIMITS.sourceName);
    if (sources.has(name)) invalid(`${label}.name (names must be unique)`);
    const description = boundedText(option(source, "description", `${label}.description`), `${label}.description`, SUB_QUESTION_ENGINE_LIMITS.sourceDescription);
    const retriever = record(option(source, "retriever", `${label}.retriever`), `${label}.retriever`);
    const invoke = ownField(retriever, "invoke");
    if (typeof invoke !== "function") invalid(`${label}.retriever (expected an invoke function)`);
    sources.set(name, { description, retriever, invoke: invoke as (query: string) => unknown });
  }
  const provider = option(root, "model", "model");
  if (provider === null || typeof provider !== "object") invalid("model");
  const generate = ownField(provider, "generate");
  if (typeof generate !== "function") invalid("model (expected a generate function)");
  const modelName = option(root, "modelName", "modelName") ?? ownField(provider, "id");
  if (typeof modelName !== "string" || modelName.trim() === "") invalid("modelName");
  const maxSubQuestions = integer(option(root, "maxSubQuestions", "maxSubQuestions"), "maxSubQuestions", DEFAULT_MAX_SUB_QUESTIONS, SUB_QUESTION_ENGINE_LIMITS.maxSubQuestions);
  const concurrency = integer(option(root, "concurrency", "concurrency"), "concurrency", DEFAULT_CONCURRENCY, SUB_QUESTION_ENGINE_LIMITS.concurrency);
  const maxCalls = integer(option(root, "maxCalls", "maxCalls"), "maxCalls", DEFAULT_MAX_CALLS, RESPONSE_SYNTHESIS_MAX_CALLS);
  const signal = option(root, "signal", "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal");
  const synthesisOption = option(root, "synthesis", "synthesis");
  const synthesis = synthesisOption === undefined ? {} : record(synthesisOption, "synthesis");
  const mode = option(synthesis, "mode", "synthesis.mode") ?? "compact";
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) invalid(`synthesis.mode (expected one of ${MODES.join(", ")})`);
  const maxInputTokens = integer(option(synthesis, "maxInputTokens", "synthesis.maxInputTokens"), "synthesis.maxInputTokens", DEFAULT_MAX_INPUT_TOKENS, RESPONSE_SYNTHESIS_MAX_INPUT_TOKENS);
  const tokenizer = option(synthesis, "tokenizer", "synthesis.tokenizer");
  if (tokenizer !== undefined && (tokenizer === null || typeof tokenizer !== "object")) invalid("synthesis.tokenizer");
  return {
    sources,
    provider: provider as ModelProvider,
    generate: generate as ModelProvider["generate"],
    modelName,
    maxSubQuestions,
    concurrency,
    maxCalls,
    mode: mode as ResponseSynthesisMode,
    maxInputTokens,
    tokenizer: tokenizer as TokenTokenizer | undefined,
    signal: signal as AbortSignal | undefined
  };
}

function planPrompt(question: string, config: Settings): string {
  const lines = [...config.sources].map(([name, source]) => `- ${JSON.stringify(name)}: ${source.description}`).join("\n");
  const values: Record<string, string> = { sources: lines, max: String(config.maxSubQuestions), question };
  // One pass, so a placeholder inside the question or a description is sent as written.
  return SUB_QUESTION_ENGINE_PROMPT.replace(/\{(sources|max|question)\}/g, (_match, key: string) => values[key]!);
}

/**
 * Creates an engine that answers a question across named sources, in three steps:
 *
 * 1. One model call plans the sub-questions as a JSON array of `{ source, question }`. Sub-questions naming an
 *    unknown source, repeating an earlier one, or past `maxSubQuestions` are dropped and counted in `dropped`.
 * 2. Each sub-question is retrieved from its source and answered by {@link synthesizeResponse} with citations,
 *    `concurrency` at a time. A sub-question whose retriever returns no documents gets an empty answer and no call.
 * 3. One more {@link synthesizeResponse} answers the question from the numbered sub-answers (stripped of their own
 *    citation numbers). The final citations are mapped to sub-questions and, through them, to document ids.
 *
 * Planning, sub-answers and the final answer share one `maxCalls` budget. When one sub-question fails, the
 * others in flight are cancelled and the first failure rejects the run.
 *
 * @throws SubQuestionEngineError with code `invalid_options` for bad options.
 */
export function createSubQuestionEngine(options: SubQuestionEngineOptions): SubQuestionEngine {
  const config = settings(options);
  const names = new Set(config.sources.keys());

  return {
    async ask(question: string, askOptions?: { readonly signal?: AbortSignal }): Promise<SubQuestionEngineResult> {
      let callSignal: unknown;
      if (askOptions !== undefined) callSignal = option(record(askOptions, "ask options"), "signal", "ask options.signal");
      if (callSignal !== undefined && !(callSignal instanceof AbortSignal)) invalid("ask options.signal");
      const outer = config.signal !== undefined && callSignal !== undefined && config.signal !== callSignal
        ? AbortSignal.any([config.signal, callSignal as AbortSignal])
        : (callSignal as AbortSignal | undefined) ?? config.signal;
      outer?.throwIfAborted();
      if (typeof question !== "string" || question.trim() === "" || question.length > SUB_QUESTION_ENGINE_LIMITS.question) {
        throw new SubQuestionEngineError("invalid_question", `the question must be a non-empty string of at most ${SUB_QUESTION_ENGINE_LIMITS.question} characters`);
      }
      const ledger = new Ledger(config.maxCalls);
      const counted: ModelProvider = {
        id: config.modelName,
        supports: ["text"],
        generate: async (request: ModelRequest): Promise<ModelResponse> => {
          ledger.take();
          const response = await config.generate.call(config.provider, request);
          ledger.record(response);
          return response;
        }
      };

      // 1. Plan.
      ledger.take();
      const request: ModelRequest = {
        agent: { id: "sub-question-engine", name: "Sub-question engine", instructions: "", model: config.modelName },
        messages: [{ role: "user", content: planPrompt(question, config) }],
        tools: [],
        modalities: ["text"],
        ...(outer === undefined ? {} : { signal: outer })
      };
      let response: ModelResponse;
      try {
        response = await cancellable(() => config.generate.call(config.provider, request), outer);
      } catch (error) {
        if (outer?.aborted) throw outer.reason;
        throw new SubQuestionEngineError("model_failed", "the planning call failed", { cause: error });
      }
      outer?.throwIfAborted();
      ledger.record(response);
      const decline = response === null || typeof response !== "object" ? undefined : (Object.getOwnPropertyDescriptor(response, "decline")?.value as unknown);
      if (decline !== undefined && decline !== null) throw new SubQuestionEngineError("model_declined", "the planning call was declined by the provider");
      const plan = parsePlan(responseText(response), names, config.maxSubQuestions);
      if (plan.items.length === 0) {
        throw new SubQuestionEngineError("no_sub_questions", `the plan named no configured source (${plan.dropped.unknownSource} sub-question(s) named an unknown source)`);
      }

      const synthesize = (query: string, docs: readonly Doc[], signal: AbortSignal | undefined, final: boolean) => synthesizeResponse(query, docs, {
        model: counted,
        modelName: config.modelName,
        maxInputTokens: config.maxInputTokens,
        // The ledger enforces the shared cap; this only keeps synthesis from stopping first.
        maxCalls: RESPONSE_SYNTHESIS_MAX_CALLS,
        mode: config.mode,
        citations: true,
        ...(signal === undefined ? {} : { signal }),
        ...(config.tokenizer === undefined ? {} : { tokenizer: config.tokenizer }),
        ...(final ? { template: FINAL_TEMPLATE, refineTemplate: FINAL_REFINE_TEMPLATE } : {})
      });
      const synthesisFailure = (error: unknown, subQuestion?: number): unknown => {
        if (error instanceof ResponseSynthesisError && error.cause instanceof SubQuestionEngineError) return error.cause;
        if (error instanceof ResponseSynthesisError) {
          const which = subQuestion === undefined ? "the final answer" : `sub-question ${subQuestion}`;
          return new SubQuestionEngineError("synthesis_failed", `${which} failed (${error.code})`, { cause: error, ...(subQuestion === undefined ? {} : { subQuestion }) });
        }
        return error;
      };

      // 2. Answer each sub-question from its source, `concurrency` at a time; the first failure cancels the rest.
      const stop = new AbortController();
      const inner = outer === undefined ? stop.signal : AbortSignal.any([outer, stop.signal]);
      const answers: SubQuestionAnswer[] = new Array<SubQuestionAnswer>(plan.items.length);
      const retrievedCounts: number[] = new Array<number>(plan.items.length).fill(0);
      let failure: { readonly error: unknown } | undefined;
      let next = 0;
      const answerOne = async (index: number): Promise<SubQuestionAnswer> => {
        const item = plan.items[index]!;
        const source = config.sources.get(item.source)!;
        let docs: unknown;
        try {
          docs = await cancellable(() => source.invoke.call(source.retriever, item.question), inner);
        } catch (error) {
          if (inner.aborted) throw inner.reason;
          throw new SubQuestionEngineError("retrieval_failed", `retrieval for sub-question ${index + 1} failed`, { cause: error, subQuestion: index + 1 });
        }
        inner.throwIfAborted();
        let result;
        try {
          result = await synthesize(item.question, docs as readonly Doc[], inner, false);
        } catch (error) {
          if (inner.aborted) throw inner.reason;
          if (error instanceof ResponseSynthesisError && error.code === "invalid_documents") {
            throw new SubQuestionEngineError("retrieval_failed", `sub-question ${index + 1}'s retriever returned something that is not documents`, { cause: error, subQuestion: index + 1 });
          }
          throw synthesisFailure(error, index + 1);
        }
        retrievedCounts[index] = (docs as readonly Doc[]).length;
        return { source: item.source, question: item.question, answer: result.answer, sourceIds: result.sourceIds };
      };
      const worker = async (): Promise<void> => {
        while (failure === undefined && next < plan.items.length) {
          const index = next++;
          try {
            answers[index] = await answerOne(index);
          } catch (error) {
            if (failure === undefined) {
              failure = { error };
              stop.abort(new SubQuestionEngineError("synthesis_failed", "cancelled after another sub-question failed"));
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(config.concurrency, plan.items.length) }, worker));
      outer?.throwIfAborted();
      if (failure !== undefined) throw (failure as { readonly error: unknown }).error;

      // 3. Answer the question from the numbered sub-answers.
      const docs: Doc[] = answers.map((item, index) => ({
        id: String(index + 1),
        pageContent: `Sub-question (source ${JSON.stringify(item.source)}): ${item.question}\nAnswer: ${item.answer.trim() !== "" ? withoutCitations(item.answer) : retrievedCounts[index] === 0 ? "No documents were found." : "The source had documents but gave no answer."}`,
        metadata: {}
      }));
      let final;
      try {
        final = await synthesize(question, docs, outer, true);
      } catch (error) {
        if (outer?.aborted) throw outer.reason;
        throw synthesisFailure(error);
      }
      const sourceIds: string[] = [];
      for (const n of final.citedDocuments) {
        for (const id of answers[n - 1]?.sourceIds ?? []) if (!sourceIds.includes(id)) sourceIds.push(id);
      }
      return {
        answer: final.answer,
        subQuestions: answers,
        citedSubQuestions: [...final.citedDocuments],
        sourceIds,
        dropped: plan.dropped,
        calls: ledger.calls,
        usage: ledger.totals()
      };
    }
  };
}

export { withoutCitations };
