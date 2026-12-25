/**
 * Multi-step query engine: answer a question whose later sub-questions depend on earlier answers. At each step
 * one model call reads the question, a summary of the documents and the earlier question and answer pairs, and
 * writes the next sub-question (or says the earlier answers are enough). Each sub-question is answered from a
 * retriever with cited response synthesis, and one last synthesis writes the answer from all the steps.
 *
 * {@link decomposeNextStep} is the step-writing call on its own; {@link createMultiStepQueryEngine} runs the
 * whole loop. Every model call, in every part, counts against one `maxCalls` cap. Errors are
 * {@link MultiStepQueryEngineError}s whose messages carry no question, document, prompt or answer text.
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

/** The bounds {@link createMultiStepQueryEngine} enforces. */
export const MULTI_STEP_QUERY_ENGINE_LIMITS = Object.freeze({
  /** The largest `maxSteps`. */
  maxSteps: 10,
  /** The longest question `ask` accepts, in UTF-16 code units. */
  question: 32_768,
  /** The longest step reply that is parsed, in UTF-16 code units; a longer one is `invalid_step`. */
  stepReply: 32_768,
  /** The longest sub-question the step model may write, in UTF-16 code units; a longer one is `invalid_step`. */
  stepQuestion: 8_192,
  /** The longest `indexSummary`, in UTF-16 code units. */
  indexSummary: 2_000,
  /** The longest `stepPrompt`, in UTF-16 code units. */
  stepPrompt: 16_384,
  /** The most characters of one earlier answer shown to the step model. */
  stepAnswerInPrompt: 4_000,
  /** The most characters of earlier steps shown to the step model; the oldest steps are left out first. */
  priorStepsInPrompt: 24_000,
  /** The most characters of one step answer shown to the final synthesis. */
  answerInFinal: 8_192,
  /** The most `previousSteps` {@link decomposeNextStep} accepts; a longer list is `invalid_options`. */
  previousSteps: 100
});

/**
 * The step prompt, with the option to stop. `{summary}` is filled with the index summary, `{question}` with the
 * question and `{steps}` with the earlier steps (`Question: ...` and `Answer: ...` lines), in one pass.
 */
export const STEP_DECOMPOSE_PROMPT =
  "Answer a complex question one step at a time. Each step asks one simple sub-question that the documents can answer, " +
  "using what the earlier steps found.\n" +
  "Documents: {summary}\nOriginal question: {question}\nEarlier steps:\n{steps}\n" +
  "Write the next sub-question. If the earlier answers already answer the original question, reply with only {\"done\": true}. " +
  "Otherwise reply with only a JSON object such as {\"question\": \"<next sub-question>\"}.\nJSON:";

/** The same prompt without the option to stop: the model is only offered a next sub-question. */
export const STEP_DECOMPOSE_NO_STOP_PROMPT =
  "Answer a complex question one step at a time. Each step asks one simple sub-question that the documents can answer, " +
  "using what the earlier steps found.\n" +
  "Documents: {summary}\nOriginal question: {question}\nEarlier steps:\n{steps}\n" +
  "Write the next sub-question. Reply with only a JSON object such as {\"question\": \"<next sub-question>\"}.\nJSON:";

/** Why a multi-step run failed. */
export type MultiStepQueryEngineErrorCode =
  /** An option is missing or malformed. */
  | "invalid_options"
  /** The question is not a non-empty string within {@link MULTI_STEP_QUERY_ENGINE_LIMITS}.question. */
  | "invalid_question"
  /** A step call failed; the provider's error is the `cause`. */
  | "model_failed"
  /** The provider declined a step call (`ModelResponse.decline`). */
  | "model_declined"
  /** A step reply had content that is not text. */
  | "invalid_response"
  /** A step reply is too long, is not JSON, or is not exactly `{ question }` or `{ done: true }`. */
  | "invalid_step"
  /** A step's retriever failed or returned something that is not documents; its error is the `cause`. */
  | "retrieval_failed"
  /** A step answer or the final answer failed in {@link synthesizeResponse}; its `ResponseSynthesisError` is the `cause`. */
  | "synthesis_failed"
  /** The next model call would exceed `maxCalls`; no such call is made. */
  | "max_calls_exceeded";

/** A typed failure. The message never contains question, document, prompt or answer text. */
export class MultiStepQueryEngineError extends Error {
  override readonly name = "MultiStepQueryEngineError";
  /** What went wrong. */
  readonly code: MultiStepQueryEngineErrorCode;
  /** The 1-based number of the step that failed, when the failure belongs to one. */
  readonly step: number | undefined;

  constructor(code: MultiStepQueryEngineErrorCode, message: string, options?: { cause?: unknown; step?: number }) {
    super(`multi-step query engine: ${message}`, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.step = options?.step;
  }
}

/** How each step answer and the final answer are synthesized. Only own data properties are read. */
export interface MultiStepSynthesisOptions {
  /** The {@link synthesizeResponse} mode for every synthesis. @default "compact" */
  readonly mode?: ResponseSynthesisMode;
  /** The most tokens one synthesis call's prompt may hold. @default 4000 */
  readonly maxInputTokens?: number;
  /** Counts prompt tokens. @default approximateTokenizer */
  readonly tokenizer?: TokenTokenizer;
}

/** Options for {@link createMultiStepQueryEngine}. Only own data properties are read. */
export interface MultiStepQueryEngineOptions {
  /** Retrieves the documents for one sub-question, such as `asRetriever(store)` or a BM25 retriever. */
  readonly retriever: { invoke(query: string): Promise<readonly Doc[]> };
  /** The model that writes each next sub-question, answers each step and writes the final answer. */
  readonly model: ModelProvider;
  /** The model name sent in each request (`agent.model`). @default the provider's id */
  readonly modelName?: string;
  /** What the documents hold, shown to the step model. @default "Used to answer questions about the documents." */
  readonly indexSummary?: string;
  /** The most steps one `ask` runs, from 1 to 10. @default 3 */
  readonly maxSteps?: number;
  /** Whether the step model is offered `{"done": true}`. Exactly `true` or `false`. @default true */
  readonly earlyStopping?: boolean;
  /** A replacement step prompt that contains `{summary}`, `{question}` and `{steps}`. */
  readonly stepPrompt?: string;
  /** How the step answers and the final answer are synthesized. Citations are always on. */
  readonly synthesis?: MultiStepSynthesisOptions;
  /** The most model calls one `ask` makes, every step and synthesis included, from 1 to 10,000. @default 32 */
  readonly maxCalls?: number;
  /** Cancels every `ask`: no call starts after it aborts, and the run rejects with its reason. */
  readonly signal?: AbortSignal;
}

/** One answered step. */
export interface MultiStepQueryStep {
  /** The sub-question. */
  readonly question: string;
  /** The answer from the retrieved documents; its `[n]` citations refer to those documents. Empty when none were retrieved. */
  readonly answer: string;
  /** The ids of the documents the step answer cited, in order of first citation. */
  readonly sourceIds: string[];
}

/** Why the step loop ended. */
export type MultiStepStopReason =
  /** The step model replied `{ "done": true }`. */
  | "answered"
  /** `maxSteps` steps were answered. */
  | "max_steps"
  /** The step model asked a sub-question it had asked before; it was not answered again. */
  | "repeated";

/** What {@link MultiStepQueryEngine.ask} returns. */
export interface MultiStepQueryResult {
  /** The final answer. Its `[n]` citations refer to `steps[n - 1]`; numbers that match none are removed. */
  readonly answer: string;
  /** Each answered step, in order. */
  readonly steps: MultiStepQueryStep[];
  /** The 1-based numbers of the steps the final answer cited, in order of first citation. */
  readonly citedSteps: number[];
  /** The document ids the cited steps cited, in order of first citation, each once. */
  readonly sourceIds: string[];
  /** Why the step loop ended. */
  readonly stopReason: MultiStepStopReason;
  /** The number of model calls made. */
  readonly calls: number;
  /** Each usage field any call reported, summed over the calls. */
  readonly usage: ModelUsage;
}

/** A multi-step query engine. */
export interface MultiStepQueryEngine {
  /**
   * Decomposes, retrieves and answers step by step, then combines. `options.signal` cancels this call as well as
   * the engine's own signal.
   *
   * @throws MultiStepQueryEngineError (see {@link MultiStepQueryEngineErrorCode})
   * @throws the signal's reason when a signal aborts; no call starts after that.
   */
  ask(question: string, options?: { readonly signal?: AbortSignal }): Promise<MultiStepQueryResult>;
}

/** Options for {@link decomposeNextStep}. Only own data properties are read. */
export interface DecomposeNextStepOptions {
  /** The model that writes the next sub-question. */
  readonly model: ModelProvider;
  /** The model name sent in the request. @default the provider's id */
  readonly modelName?: string;
  /** What the documents hold. @default "Used to answer questions about the documents." */
  readonly indexSummary?: string;
  /** A replacement step prompt that contains `{summary}`, `{question}` and `{steps}`. */
  readonly prompt?: string;
  /** Whether the model is offered `{"done": true}`. @default true */
  readonly earlyStopping?: boolean;
  /** Cancels the call. */
  readonly signal?: AbortSignal;
}

const DEFAULT_MAX_CALLS = 32;
const DEFAULT_MAX_STEPS = 3;
const DEFAULT_MAX_INPUT_TOKENS = 4_000;
const DEFAULT_SUMMARY = "Used to answer questions about the documents.";
const MODES: readonly ResponseSynthesisMode[] = ["compact", "refine", "tree_summarize", "simple", "accumulate"];
const USAGE_FIELDS = [
  "inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens", "providerReportedCost", "costUsd"
] as const;

// copied from sub-question-engine.ts
function invalid(what: string): never {
  throw new MultiStepQueryEngineError("invalid_options", `invalid ${what}`);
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

function responseText(response: unknown, step: number): string {
  const bad = () => new MultiStepQueryEngineError("invalid_response", "a step call returned content that is not text", { step });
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

/** The call count and usage one `ask` shares across every step and synthesis. */
class Ledger {
  calls = 0;
  private readonly usage: Record<string, number> = {};

  constructor(readonly maxCalls: number) {}

  /** Takes one call, or throws `max_calls_exceeded` without taking it. */
  take(step?: number): void {
    if (this.calls >= this.maxCalls) {
      throw new MultiStepQueryEngineError("max_calls_exceeded", `the run needs more than maxCalls (${this.maxCalls}) model calls`, step === undefined ? undefined : { step });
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

/** A bracketed list of numbers, `[1]` or `[3, 9]`: the citation form {@link synthesizeResponse} writes. */
const CITATION = /\[\d+(?:\s*,\s*\d+)*\]/g;
const WORD = /[A-Za-z0-9_]/;

/**
 * The answer without its own document citations, so the final prompt's numbers are the only ones the model
 * sees. As in response synthesis, a bracketed number right after an ASCII letter, digit or underscore is kept.
 * Run only on text already cut to a {@link MULTI_STEP_QUERY_ENGINE_LIMITS} cap.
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
  "Answers to the steps of the query are below. Each starts with its number in brackets.\n---------------------\n{context}\n---------------------\n" +
  "Using only these answers and no prior knowledge, answer the query. " +
  "Cite each answer you use by its bracketed number, such as [1] or [2][3].\nQuery: {query}\nAnswer:";
const FINAL_REFINE_TEMPLATE =
  "The original query is: {query}\nThe existing answer is: {answer}\n" +
  "Refine the existing answer, only if needed, with the additional step answers below. Each starts with its number in brackets. " +
  "Keep the existing citations and cite each new answer you use by its bracketed number. " +
  "If they do not help, return the existing answer unchanged.\n---------------------\n{context}\n---------------------\nRefined answer:";

/** `Question: ...` and `Answer: ...` lines for the steps that fit, the oldest left out first. */
function stepsText(previous: readonly { readonly question: string; readonly answer: string }[]): string {
  if (previous.length === 0) return "(none yet)";
  const blocks = previous.map((item) => {
    const question = textStart(item.question, MULTI_STEP_QUERY_ENGINE_LIMITS.stepQuestion);
    const answer = withoutCitations(textStart(item.answer, MULTI_STEP_QUERY_ENGINE_LIMITS.stepAnswerInPrompt));
    return `Question: ${question}\nAnswer: ${answer}`;
  });
  let start = blocks.length - 1;
  let size = (blocks[start] as string).length;
  while (start > 0 && size + 1 + (blocks[start - 1] as string).length <= MULTI_STEP_QUERY_ENGINE_LIMITS.priorStepsInPrompt) {
    start -= 1;
    size += 1 + (blocks[start] as string).length;
  }
  return blocks.slice(start).join("\n");
}

interface StepPromptSettings {
  readonly template: string;
  readonly summary: string;
}

function stepPromptSettings(root: object, promptKey: string, label: string, earlyStopping: boolean, summary: unknown): StepPromptSettings {
  const custom = option(root, promptKey, label);
  let template = earlyStopping ? STEP_DECOMPOSE_PROMPT : STEP_DECOMPOSE_NO_STOP_PROMPT;
  if (custom !== undefined) {
    template = boundedText(custom, label, MULTI_STEP_QUERY_ENGINE_LIMITS.stepPrompt);
    for (const placeholder of ["{summary}", "{question}", "{steps}"]) {
      if (!template.includes(placeholder)) invalid(`${label} (it must contain ${placeholder})`);
    }
  }
  const text = summary === undefined ? DEFAULT_SUMMARY : boundedText(summary, "indexSummary", MULTI_STEP_QUERY_ENGINE_LIMITS.indexSummary);
  return { template, summary: text };
}

function earlyStoppingOption(root: object): boolean {
  const value = option(root, "earlyStopping", "earlyStopping");
  if (value === undefined) return true;
  if (typeof value !== "boolean") invalid("earlyStopping (expected true or false)");
  return value;
}

function stepPrompt(settings: StepPromptSettings, question: string, previous: readonly { readonly question: string; readonly answer: string }[]): string {
  const values: Record<string, string> = { summary: settings.summary, question, steps: stepsText(previous) };
  // One pass, so a placeholder inside the question or an answer is sent as written.
  return settings.template.replace(/\{(summary|question|steps)\}/g, (_match, key: string) => values[key]!);
}

type NextStep = { readonly question: string } | { readonly done: true };

function parseStep(reply: string, step: number): NextStep {
  const bad = (what: string) => new MultiStepQueryEngineError("invalid_step", `the reply for step ${step} ${what}`, { step });
  if (reply.length > MULTI_STEP_QUERY_ENGINE_LIMITS.stepReply) throw bad(`is longer than ${MULTI_STEP_QUERY_ENGINE_LIMITS.stepReply} characters`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfence(reply)) as unknown;
  } catch {
    throw bad("is not JSON");
  }
  if (!isRecord(parsed)) throw bad("is not a JSON object");
  const keys = Object.keys(parsed);
  if (keys.length === 1 && keys[0] === "done") {
    if (parsed["done"] !== true) throw bad("has a done value other than true");
    return { done: true };
  }
  if (keys.length !== 1 || keys[0] !== "question") throw bad("is not exactly { question } or { done: true }");
  const question = parsed["question"];
  if (typeof question !== "string" || question.trim() === "") throw bad("has no non-empty question string");
  if (question.length > MULTI_STEP_QUERY_ENGINE_LIMITS.stepQuestion) throw bad(`has a question longer than ${MULTI_STEP_QUERY_ENGINE_LIMITS.stepQuestion} characters`);
  return { question: question.trim() };
}

interface Caller {
  readonly provider: ModelProvider;
  readonly generate: ModelProvider["generate"];
  readonly modelName: string;
}

function callerOf(root: object): Caller {
  const provider = option(root, "model", "model");
  if (provider === null || typeof provider !== "object") invalid("model");
  const generate = ownField(provider, "generate");
  if (typeof generate !== "function") invalid("model (expected a generate function)");
  const modelName = option(root, "modelName", "modelName") ?? ownField(provider, "id");
  if (typeof modelName !== "string" || modelName.trim() === "") invalid("modelName");
  return { provider: provider as ModelProvider, generate: generate as ModelProvider["generate"], modelName };
}

function optionalSignal(root: object, label: string): AbortSignal | undefined {
  const signal = option(root, "signal", label);
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid(label);
  return signal as AbortSignal | undefined;
}

function checkQuestion(question: unknown): string {
  if (typeof question !== "string" || question.trim() === "" || question.length > MULTI_STEP_QUERY_ENGINE_LIMITS.question) {
    throw new MultiStepQueryEngineError("invalid_question", `the question must be a non-empty string of at most ${MULTI_STEP_QUERY_ENGINE_LIMITS.question} characters`);
  }
  return question;
}

/** One step call: takes a ledger call when there is a ledger, then parses the reply. */
async function stepCall(caller: Caller, prompt: string, step: number, signal: AbortSignal | undefined, ledger: Ledger | undefined): Promise<NextStep> {
  ledger?.take(step);
  const request: ModelRequest = {
    agent: { id: "multi-step-query-engine", name: "Multi-step query engine", instructions: "", model: caller.modelName },
    messages: [{ role: "user", content: prompt }],
    tools: [],
    modalities: ["text"],
    ...(signal === undefined ? {} : { signal })
  };
  let response: ModelResponse;
  try {
    response = await cancellable(() => caller.generate.call(caller.provider, request), signal);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new MultiStepQueryEngineError("model_failed", `the call for step ${step} failed`, { cause: error, step });
  }
  signal?.throwIfAborted();
  ledger?.record(response);
  const decline = response === null || typeof response !== "object" ? undefined : (Object.getOwnPropertyDescriptor(response, "decline")?.value as unknown);
  if (decline !== undefined && decline !== null) throw new MultiStepQueryEngineError("model_declined", `the call for step ${step} was declined by the provider`, { step });
  return parseStep(responseText(response, step), step);
}

/**
 * Writes the next sub-question for `question` given the steps so far, with one model call: the step transform
 * on its own. Earlier answers are cut and stripped of document citations as in
 * {@link createMultiStepQueryEngine}. Resolves `{ question }` or `{ done: true }`.
 *
 * @throws MultiStepQueryEngineError (see {@link MultiStepQueryEngineErrorCode})
 * @throws the signal's reason when the signal aborts.
 */
export async function decomposeNextStep(
  question: string,
  previousSteps: readonly { readonly question: string; readonly answer: string }[],
  options: DecomposeNextStepOptions
): Promise<{ readonly question: string } | { readonly done: true }> {
  const root = record(options, "options");
  const caller = callerOf(root);
  const settings = stepPromptSettings(root, "prompt", "prompt", earlyStoppingOption(root), option(root, "indexSummary", "indexSummary"));
  const signal = optionalSignal(root, "signal");
  signal?.throwIfAborted();
  checkQuestion(question);
  if (!Array.isArray(previousSteps) || types.isProxy(previousSteps)) invalid("previousSteps");
  if (previousSteps.length > MULTI_STEP_QUERY_ENGINE_LIMITS.previousSteps) invalid(`previousSteps (expected at most ${MULTI_STEP_QUERY_ENGINE_LIMITS.previousSteps} steps)`);
  const previous: { question: string; answer: string }[] = [];
  for (let index = 0; index < previousSteps.length; index++) {
    const item = record(option(previousSteps, String(index), `previousSteps[${index}]`), `previousSteps[${index}]`);
    const itemQuestion = option(item, "question", `previousSteps[${index}].question`);
    const itemAnswer = option(item, "answer", `previousSteps[${index}].answer`);
    if (typeof itemQuestion !== "string" || typeof itemAnswer !== "string") invalid(`previousSteps[${index}] (expected string question and answer)`);
    previous.push({ question: itemQuestion, answer: itemAnswer });
  }
  return await stepCall(caller, stepPrompt(settings, question, previous), previous.length + 1, signal, undefined);
}

interface Settings extends Caller {
  readonly retriever: object;
  readonly invoke: (query: string) => unknown;
  readonly prompt: StepPromptSettings;
  readonly maxSteps: number;
  readonly maxCalls: number;
  readonly mode: ResponseSynthesisMode;
  readonly maxInputTokens: number;
  readonly tokenizer: TokenTokenizer | undefined;
  readonly signal: AbortSignal | undefined;
}

function settings(options: unknown): Settings {
  const root = record(options, "options");
  const retriever = record(option(root, "retriever", "retriever"), "retriever");
  const invoke = ownField(retriever, "invoke");
  if (typeof invoke !== "function") invalid("retriever (expected an invoke function)");
  const caller = callerOf(root);
  const prompt = stepPromptSettings(root, "stepPrompt", "stepPrompt", earlyStoppingOption(root), option(root, "indexSummary", "indexSummary"));
  const maxSteps = integer(option(root, "maxSteps", "maxSteps"), "maxSteps", DEFAULT_MAX_STEPS, MULTI_STEP_QUERY_ENGINE_LIMITS.maxSteps);
  const maxCalls = integer(option(root, "maxCalls", "maxCalls"), "maxCalls", DEFAULT_MAX_CALLS, RESPONSE_SYNTHESIS_MAX_CALLS);
  const signal = optionalSignal(root, "signal");
  const synthesisOption = option(root, "synthesis", "synthesis");
  const synthesis = synthesisOption === undefined ? {} : record(synthesisOption, "synthesis");
  const mode = option(synthesis, "mode", "synthesis.mode") ?? "compact";
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) invalid(`synthesis.mode (expected one of ${MODES.join(", ")})`);
  const maxInputTokens = integer(option(synthesis, "maxInputTokens", "synthesis.maxInputTokens"), "synthesis.maxInputTokens", DEFAULT_MAX_INPUT_TOKENS, RESPONSE_SYNTHESIS_MAX_INPUT_TOKENS);
  const tokenizer = option(synthesis, "tokenizer", "synthesis.tokenizer");
  if (tokenizer !== undefined && (tokenizer === null || typeof tokenizer !== "object")) invalid("synthesis.tokenizer");
  return {
    ...caller,
    retriever,
    invoke: invoke as (query: string) => unknown,
    prompt,
    maxSteps,
    maxCalls,
    mode: mode as ResponseSynthesisMode,
    maxInputTokens,
    tokenizer: tokenizer as TokenTokenizer | undefined,
    signal
  };
}

/**
 * Creates an engine that answers a question step by step:
 *
 * 1. One model call per step reads the question, the index summary and the earlier question and answer pairs and
 *    writes the next sub-question as `{ "question": "..." }`, or `{ "done": true }` when the earlier answers
 *    suffice (unless `earlyStopping` is false). When the first reply is `done`, the original question is answered
 *    as step 1.
 * 2. Each sub-question is retrieved and answered by {@link synthesizeResponse} with citations. A step whose
 *    retriever returns no documents gets an empty answer and no call. A sub-question asked before is not answered
 *    again and ends the loop (`repeated`); so does reaching `maxSteps`.
 * 3. One more {@link synthesizeResponse} answers the question from the numbered steps (stripped of their own
 *    citation numbers). The final citations are mapped to steps and, through them, to document ids.
 *
 * Every step call, step answer and the final answer share one `maxCalls` budget.
 *
 * @throws MultiStepQueryEngineError with code `invalid_options` for bad options.
 */
export function createMultiStepQueryEngine(options: MultiStepQueryEngineOptions): MultiStepQueryEngine {
  const config = settings(options);

  return {
    async ask(question: string, askOptions?: { readonly signal?: AbortSignal }): Promise<MultiStepQueryResult> {
      let callSignal: unknown;
      if (askOptions !== undefined) callSignal = option(record(askOptions, "ask options"), "signal", "ask options.signal");
      if (callSignal !== undefined && !(callSignal instanceof AbortSignal)) invalid("ask options.signal");
      const signal = config.signal !== undefined && callSignal !== undefined && config.signal !== callSignal
        ? AbortSignal.any([config.signal, callSignal as AbortSignal])
        : (callSignal as AbortSignal | undefined) ?? config.signal;
      signal?.throwIfAborted();
      checkQuestion(question);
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
      const synthesize = (query: string, docs: readonly Doc[], final: boolean) => synthesizeResponse(query, docs, {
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
      const synthesisFailure = (error: unknown, step?: number): unknown => {
        if (error instanceof ResponseSynthesisError && error.cause instanceof MultiStepQueryEngineError) return error.cause;
        if (error instanceof ResponseSynthesisError) {
          const which = step === undefined ? "the final answer" : `step ${step}`;
          return new MultiStepQueryEngineError("synthesis_failed", `${which} failed (${error.code})`, { cause: error, ...(step === undefined ? {} : { step }) });
        }
        return error;
      };

      const steps: MultiStepQueryStep[] = [];
      const retrievedCounts: number[] = [];
      const asked = new Set<string>();
      const answerStep = async (subQuestion: string): Promise<void> => {
        const number = steps.length + 1;
        asked.add(subQuestion);
        let docs: unknown;
        try {
          docs = await cancellable(() => config.invoke.call(config.retriever, subQuestion), signal);
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          throw new MultiStepQueryEngineError("retrieval_failed", `retrieval for step ${number} failed`, { cause: error, step: number });
        }
        signal?.throwIfAborted();
        let result;
        try {
          result = await synthesize(subQuestion, docs as readonly Doc[], false);
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          if (error instanceof ResponseSynthesisError && error.code === "invalid_documents") {
            throw new MultiStepQueryEngineError("retrieval_failed", `step ${number}'s retriever returned something that is not documents`, { cause: error, step: number });
          }
          throw synthesisFailure(error, number);
        }
        retrievedCounts.push((docs as readonly Doc[]).length);
        steps.push({ question: subQuestion, answer: result.answer, sourceIds: result.sourceIds });
      };

      // 1 and 2. Decompose and answer, one step at a time.
      let stopReason: MultiStepStopReason = "max_steps";
      while (steps.length < config.maxSteps) {
        const next = await stepCall(config, stepPrompt(config.prompt, question, steps), steps.length + 1, signal, ledger);
        if ("done" in next) {
          if (steps.length === 0) await answerStep(question);
          stopReason = "answered";
          break;
        }
        if (asked.has(next.question)) {
          stopReason = "repeated";
          break;
        }
        await answerStep(next.question);
      }

      // 3. Answer the question from the numbered steps.
      const docs: Doc[] = steps.map((item, index) => {
        const answer = item.answer.trim() !== ""
          ? withoutCitations(textStart(item.answer, MULTI_STEP_QUERY_ENGINE_LIMITS.answerInFinal))
          : retrievedCounts[index] === 0 ? "No documents were found." : "The documents gave no answer.";
        return { id: String(index + 1), pageContent: `Question: ${item.question}\nAnswer: ${answer}`, metadata: {} };
      });
      let final;
      try {
        final = await synthesize(question, docs, true);
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw synthesisFailure(error);
      }
      const sourceIds: string[] = [];
      for (const n of final.citedDocuments) {
        for (const id of steps[n - 1]?.sourceIds ?? []) if (!sourceIds.includes(id)) sourceIds.push(id);
      }
      return {
        answer: final.answer,
        steps,
        citedSteps: [...final.citedDocuments],
        sourceIds,
        stopReason,
        calls: ledger.calls,
        usage: ledger.totals()
      };
    }
  };
}
import { textStart } from "./society-text-cut.js";
