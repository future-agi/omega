/**
 * Router query engine: a selector chooses one or several described query engines for each question, and several
 * answers are combined in one cited synthesis (LlamaIndex `RouterQueryEngine`).
 *
 * {@link createRouterQueryEngine} reuses {@link createRouterRetriever} for the choice, so the selection rule is the
 * retriever router's: the selector's reply carries engine names (`{"routes":[{"name","reason"}]}`), not
 * LlamaIndex's 1-based indices, so an out-of-range index is an unknown name. Unknown and repeated names are dropped
 * and the rest are capped at `maxSelections`. A selection that leaves nothing, a malformed reply or a provider
 * failure rejects with `no_route` or `selector_failed`, unless `fallback` names an engine; no answer comes from an
 * engine the caller did not opt into. The engine only reads: it writes, sends and deletes nothing. Errors are
 * {@link RouterQueryEngineError}s whose messages carry no question, name, description or model text.
 */
import { createRouterRetriever, llmSelector, QUERY_ROUTER_MAX_ROUTES, QueryRouterError, type QueryRouteDecision, type RouteChoice, type RouteSelector } from "./query-router.js";
import { QUERY_ENGINE_LIMITS, type QueryEngine, type QueryEngineCallOptions, type QueryEngineResponse } from "./query-engine.js";
import { ownCopy, ownField } from "./own-fields.js";
import { RESPONSE_SYNTHESIS_MAX_CALLS, RESPONSE_SYNTHESIS_MAX_INPUT_TOKENS, synthesizeResponse, type ResponseSynthesisMode } from "./response-synthesis.js";
import { withoutCitations } from "./sub-question-engine.js";
import type { TokenTokenizer } from "./token-splitter.js";
import type { ModelProvider, ModelUsage } from "./types.js";

/** The bounds {@link createRouterQueryEngine} enforces. */
export const ROUTER_QUERY_ENGINE_LIMITS = Object.freeze({
  /** The most engines one router accepts. */
  engines: QUERY_ROUTER_MAX_ROUTES,
  /** The longest question, in UTF-16 code units. */
  question: QUERY_ENGINE_LIMITS.question
});

/** Why a query failed. */
export type RouterQueryEngineErrorCode =
  /** An option is missing or malformed. */
  | "invalid_option"
  /** The question is not a non-blank string within {@link ROUTER_QUERY_ENGINE_LIMITS}.question. */
  | "invalid_question"
  /** The selector chose no known engine and no fallback is set. */
  | "no_route"
  /** The selector failed or returned a malformed reply, and no fallback is set. */
  | "selector_failed"
  /** A chosen engine returned something that is not a query engine response. */
  | "invalid_response"
  /** The synthesis that combines several answers failed. */
  | "summarize_failed"
  /** A signal aborted the query. */
  | "aborted";

const MESSAGES: Readonly<Record<RouterQueryEngineErrorCode, string>> = Object.freeze({
  invalid_option: "an option is missing or malformed",
  invalid_question: `the question must be a non-blank string of at most ${ROUTER_QUERY_ENGINE_LIMITS.question} characters`,
  no_route: "the selector chose no known engine and no fallback is set",
  selector_failed: "the selector failed and no fallback is set",
  invalid_response: "an engine returned something that is not a query engine response",
  summarize_failed: "combining the answers of several engines failed",
  aborted: "the query was aborted"
});

/**
 * A typed failure. The message is fixed per code, with an optional detail that names an option: it holds no question,
 * engine name or description, bad value or model output, and keeps no `cause`.
 */
export class RouterQueryEngineError extends Error {
  override readonly name = "RouterQueryEngineError";
  /** What went wrong. */
  readonly code: RouterQueryEngineErrorCode;

  /** Creates the error for `code`, with its fixed message. */
  constructor(code: RouterQueryEngineErrorCode, options?: { readonly detail?: string }) {
    super(`router query engine: ${MESSAGES[code]}${options?.detail === undefined ? "" : ` (${options.detail})`}`);
    this.code = code;
  }
}

/** One engine a question can be routed to. */
export interface RouterQueryEngineEntry {
  /** Unique name, 1 to 64 characters from `[A-Za-z0-9_.:-]`; shown to the selector and in `metadata.selected`. */
  readonly name: string;
  /** What the engine answers, shown to the selector; 1 to 1000 characters. */
  readonly description: string;
  /** The engine that answers when this entry is chosen; only `query` is called. */
  readonly engine: Pick<QueryEngine, "query">;
}

/** Options for combining the answers of several engines. Only own data properties are read. */
export interface RouterQueryEngineSummarizerOptions {
  /** The {@link synthesizeResponse} mode. @default "compact" */
  readonly mode?: ResponseSynthesisMode;
  /** The most tokens one synthesis call's prompt may hold, from 1 to the synthesis maximum. @default 4000 */
  readonly maxInputTokens?: number;
  /** The most synthesis calls one query makes, from 1 to the synthesis maximum. @default 32 */
  readonly maxCalls?: number;
  /** Counts prompt tokens. @default approximateTokenizer */
  readonly tokenizer?: TokenTokenizer;
}

/** Options for {@link createRouterQueryEngine}. Only own data properties are read. */
export interface RouterQueryEngineOptions {
  /** 1 to 32 engines with unique names. */
  readonly engines: readonly RouterQueryEngineEntry[];
  /**
   * `"single"` asks the model for one engine, `"multi"` for up to `maxSelections`; an object is a
   * {@link RouteSelector} used as given (see {@link llmSelector} and `embeddingSelector`). @default "single"
   */
  readonly selector?: "single" | "multi" | RouteSelector;
  /** The model that selects (for `"single"` and `"multi"`) and combines several answers. Required for a string selector or more than one selection. */
  readonly model?: ModelProvider;
  /** The model name sent in each request (`agent.model`). @default the provider's id */
  readonly modelName?: string;
  /** The most engines queried per question, from 1 to the number of engines. @default 1 for `"single"` or a selector object, the number of engines for `"multi"` */
  readonly maxSelections?: number;
  /** The name of the engine that answers when selection fails or chooses no known engine. Without it those cases reject. */
  readonly fallback?: string;
  /** How several answers are combined; refused when at most one engine is selected. */
  readonly summarizer?: RouterQueryEngineSummarizerOptions;
  /** Cancels every query: no step starts after it aborts. */
  readonly signal?: AbortSignal;
}

/** What {@link RouterQueryEngine.query} returns: the engine's response plus the selection. */
export type RouterQueryEngineResponse = QueryEngineResponse & {
  readonly metadata: {
    /** The chosen engines, best first, with the selector's reason or score when it gave one. */
    readonly selected: readonly RouteChoice[];
    /** Whether the fallback engine replaced a failed or empty selection. */
    readonly fallback: boolean;
  };
};

/** A query engine that routes each question. It is also a `Pick<QueryEngine, "query">`, so routers nest. */
export interface RouterQueryEngine {
  /**
   * Chooses the engine or engines and answers. With one selection the engine's answer is returned as it is. With
   * several, the answers are combined in one cited synthesis whose `[n]` refers to `metadata.selected[n - 1]`, not
   * to `sources`; `sources` are the engines' sources in selection order, and `sourceIds` and `citedDocuments` are
   * those of the cited engines (`citedDocuments` positions index `sources`). `calls` and `usage` cover the chosen
   * engines and the synthesis, not the selector's own model call.
   *
   * @throws RouterQueryEngineError (see {@link RouterQueryEngineErrorCode}); an engine's own failure is rethrown unchanged.
   */
  query(question: string, call?: QueryEngineCallOptions): Promise<RouterQueryEngineResponse>;
  /**
   * Chooses without answering: the selector's one call, and no engine runs.
   *
   * @throws RouterQueryEngineError
   */
  route(question: string, call?: QueryEngineCallOptions): Promise<QueryRouteDecision>;
}

const DEFAULT_MAX_INPUT_TOKENS = 4_000;
const DEFAULT_MAX_CALLS = 32;
const MODES: readonly ResponseSynthesisMode[] = ["compact", "refine", "tree_summarize", "simple", "accumulate"];
const USAGE_FIELDS = [
  "inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens", "cacheWrite1hInputTokens",
  "compactionOutputTokens", "providerReportedCost", "costUsd"
] as const;

const FINAL_TEMPLATE =
  "Answers from several sources to the query are below. Each starts with its number in brackets.\n---------------------\n{context}\n---------------------\n" +
  "Using only these answers and no prior knowledge, answer the query. " +
  "Cite each answer you use by its bracketed number, such as [1] or [2][3].\nQuery: {query}\nAnswer:";
const FINAL_REFINE_TEMPLATE =
  "The original query is: {query}\nThe existing answer is: {answer}\n" +
  "Refine the existing answer, only if needed, with the additional source answers below. Each starts with its number in brackets. " +
  "Keep the existing citations and cite each new answer you use by its bracketed number. " +
  "If they do not help, return the existing answer unchanged.\n---------------------\n{context}\n---------------------\nRefined answer:";

// Only `route()` is called on the retriever router, so a route's retriever is never invoked.
const UNUSED = { invoke: () => Promise.reject(new Error("unused")) };

function invalid(what: string): never {
  throw new RouterQueryEngineError("invalid_option", { detail: what });
}

// An own data property only: neither a prototype's field nor an accessor is read.
function option(value: object, key: string, label: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(`${label} is an accessor`);
  return descriptor.value;
}

function record(value: unknown, label: string): object {
  if (value === null || typeof value !== "object") invalid(label);
  return value;
}

function integer(value: unknown, label: string, fallback: number, max: number): number {
  const result = value === undefined ? fallback : value;
  if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 1 || result > max) invalid(`${label}: expected a whole number from 1 to ${max}`);
  return result;
}

function aborted(): RouterQueryEngineError {
  return new RouterQueryEngineError("aborted");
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

function checkQuestion(question: unknown): string {
  if (typeof question !== "string" || question.trim() === "" || question.length > ROUTER_QUERY_ENGINE_LIMITS.question) throw new RouterQueryEngineError("invalid_question");
  return question;
}

function callSignal(call: unknown): AbortSignal | undefined {
  if (call === undefined) return undefined;
  const signal = option(record(call, "call options"), "signal", "call options.signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("call options.signal");
  return signal as AbortSignal | undefined;
}

interface Settings {
  readonly engines: ReadonlyMap<string, { readonly engine: object; readonly query: (question: string, call?: QueryEngineCallOptions) => unknown }>;
  readonly router: ReturnType<typeof createRouterRetriever>;
  readonly maxSelections: number;
  readonly model: ModelProvider | undefined;
  readonly modelName: string | undefined;
  readonly mode: ResponseSynthesisMode;
  readonly maxInputTokens: number;
  readonly maxCalls: number;
  readonly tokenizer: TokenTokenizer | undefined;
  readonly signal: AbortSignal | undefined;
}

// A TypeError or RangeError from a reused validator names a limit, never a value; anything else is not ours to describe.
function wrapped<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof RouterQueryEngineError) throw error;
    if (error instanceof TypeError || error instanceof RangeError) invalid(error.message);
    throw new RouterQueryEngineError("invalid_option");
  }
}

function settings(options: unknown): Settings {
  const root = record(options, "options");
  const list = option(root, "engines", "engines");
  if (!Array.isArray(list) || list.length < 1 || list.length > ROUTER_QUERY_ENGINE_LIMITS.engines) invalid(`engines: expected an array of 1 to ${ROUTER_QUERY_ENGINE_LIMITS.engines}`);
  const engines = new Map<string, { engine: object; query: (question: string, call?: QueryEngineCallOptions) => unknown }>();
  const routes = (list as unknown[]).map((_, index) => {
    const label = `engines[${index}]`;
    const entry = record(option(list, String(index), label), label);
    const name = option(entry, "name", `${label}.name`);
    const description = option(entry, "description", `${label}.description`);
    if (typeof name !== "string") invalid(`${label}.name: expected a string`);
    if (typeof description !== "string") invalid(`${label}.description: expected a string`);
    const engine = record(option(entry, "engine", `${label}.engine`), `${label}.engine`);
    const query = ownField(engine, "query");
    if (typeof query !== "function") invalid(`${label}.engine: expected a query function`);
    engines.set(name, { engine, query: query as (question: string, call?: QueryEngineCallOptions) => unknown });
    return { name, description, retriever: UNUSED };
  });

  const selectorOption = option(root, "selector", "selector");
  const selector = selectorOption === undefined ? "single" : selectorOption;
  const named = selector === "single" || selector === "multi";
  if (!named && (selector === null || typeof selector !== "object")) invalid("selector: expected single, multi or a selector object");

  const defaultSelections = selector === "multi" ? routes.length : 1;
  const maxSelectionsOption = option(root, "maxSelections", "maxSelections");
  const maxSelections = integer(maxSelectionsOption, "maxSelections", defaultSelections, routes.length);
  if (selector === "single" && maxSelections !== 1) invalid("maxSelections: single selects exactly one engine");

  const modelOption = option(root, "model", "model");
  let model: ModelProvider | undefined;
  if (modelOption !== undefined) {
    model = record(modelOption, "model") as ModelProvider;
    if (typeof ownField(model, "generate") !== "function") invalid("model: expected a generate function");
  } else if (named || maxSelections > 1) {
    invalid("model: required by a single or multi selector and by more than one selection");
  }
  const modelNameOption = option(root, "modelName", "modelName");
  if (modelNameOption !== undefined && (typeof modelNameOption !== "string" || modelNameOption.trim() === "")) invalid("modelName");

  const fallbackOption = option(root, "fallback", "fallback");
  if (fallbackOption !== undefined && (typeof fallbackOption !== "string" || !engines.has(fallbackOption))) invalid("fallback: expected the name of a configured engine");

  const summarizerOption = option(root, "summarizer", "summarizer");
  let mode: ResponseSynthesisMode = "compact";
  let maxInputTokens = DEFAULT_MAX_INPUT_TOKENS;
  let maxCalls = DEFAULT_MAX_CALLS;
  let tokenizer: unknown;
  if (summarizerOption !== undefined) {
    if (maxSelections === 1) invalid("summarizer: only used when more than one engine can be selected");
    const summarizer = record(summarizerOption, "summarizer");
    const modeOption = option(summarizer, "mode", "summarizer.mode") ?? "compact";
    if (typeof modeOption !== "string" || !(MODES as readonly string[]).includes(modeOption)) invalid(`summarizer.mode: expected one of ${MODES.join(", ")}`);
    mode = modeOption as ResponseSynthesisMode;
    maxInputTokens = integer(option(summarizer, "maxInputTokens", "summarizer.maxInputTokens"), "summarizer.maxInputTokens", DEFAULT_MAX_INPUT_TOKENS, RESPONSE_SYNTHESIS_MAX_INPUT_TOKENS);
    maxCalls = integer(option(summarizer, "maxCalls", "summarizer.maxCalls"), "summarizer.maxCalls", DEFAULT_MAX_CALLS, RESPONSE_SYNTHESIS_MAX_CALLS);
    tokenizer = option(summarizer, "tokenizer", "summarizer.tokenizer");
    if (tokenizer !== undefined && (tokenizer === null || typeof tokenizer !== "object" || typeof option(tokenizer, "encode", "summarizer.tokenizer.encode") !== "function" || typeof option(tokenizer, "decode", "summarizer.tokenizer.decode") !== "function")) invalid("summarizer.tokenizer: expected own encode and decode functions");
  }

  const signal = option(root, "signal", "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal");

  const modelName = modelNameOption as string | undefined;
  const chosen: RouteSelector = named
    ? wrapped(() => llmSelector({ provider: model as ModelProvider, ...(modelName === undefined ? {} : { model: modelName }) }))
    : (selector as RouteSelector);
  const router = wrapped(() => createRouterRetriever({
    routes,
    selector: chosen,
    ...(maxSelections > 1 ? { multi: { maxRoutes: maxSelections } } : {}),
    ...(fallbackOption === undefined ? {} : { fallback: fallbackOption as string })
  }));
  return {
    engines,
    router,
    maxSelections,
    model,
    modelName,
    mode,
    maxInputTokens,
    maxCalls,
    tokenizer: tokenizer as TokenTokenizer | undefined,
    signal: signal as AbortSignal | undefined
  };
}

/** The totals of several runs: model calls and each usage field any run reported. */
class Tally {
  calls = 0;
  private readonly usage: Record<string, number> = {};

  add(calls: number, usage: ModelUsage): void {
    this.calls += calls;
    for (const field of USAGE_FIELDS) {
      const value: unknown = ownField(usage, field);
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) this.usage[field] = (this.usage[field] ?? 0) + value;
    }
  }

  totals(): ModelUsage {
    return { ...this.usage };
  }
}

function readResponse(value: unknown): QueryEngineResponse {
  const bad = (): never => { throw new RouterQueryEngineError("invalid_response"); };
  if (value === null || typeof value !== "object") return bad();
  const answer: unknown = ownField(value, "answer");
  const sources: unknown = ownField(value, "sources");
  const sourceIds: unknown = ownField(value, "sourceIds");
  const citedDocuments: unknown = ownField(value, "citedDocuments");
  const unknownCitations: unknown = ownField(value, "unknownCitations");
  const calls: unknown = ownField(value, "calls");
  const usage: unknown = ownField(value, "usage");
  if (typeof answer !== "string" || !Array.isArray(sources)) return bad();
  if (!Array.isArray(sourceIds) || !(sourceIds as unknown[]).every((id) => typeof id === "string")) return bad();
  if (!Array.isArray(citedDocuments) || !(citedDocuments as unknown[]).every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= (sources as unknown[]).length)) return bad();
  if (typeof unknownCitations !== "number" || !Number.isSafeInteger(unknownCitations) || unknownCitations < 0) return bad();
  if (typeof calls !== "number" || !Number.isFinite(calls) || calls < 0) return bad();
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return bad();
  return {
    answer,
    sources: [...(sources as QueryEngineResponse["sources"])],
    sourceIds: [...(sourceIds as string[])],
    citedDocuments: [...(citedDocuments as number[])],
    unknownCitations,
    calls,
    usage: { ...ownCopy(usage as Record<string, unknown>) } as ModelUsage
  };
}

/**
 * Sends each question to the query engine, or engines, a selector chooses from their descriptions (LlamaIndex
 * `RouterQueryEngine`). `"single"` and `"multi"` selectors make one model call that lists every engine; a selector
 * object, such as `embeddingSelector`, is used as given and needs no model. With one selection the engine's
 * response is returned with `metadata.selected`; with several, each chosen engine is queried once, concurrently, and
 * one cited synthesis combines the answers. The first engine failure aborts the others and is rethrown unchanged.
 * Configuration errors throw synchronously.
 *
 * @throws RouterQueryEngineError with code `invalid_option` for a bad option.
 *
 * @example
 * ```ts
 * const router = createRouterQueryEngine({
 *   engines: [
 *     { name: "guides", description: "Setup guides and key rotation", engine: guidesEngine },
 *     { name: "billing", description: "Invoices, refunds and prices", engine: billingEngine }
 *   ],
 *   selector: "multi",
 *   model: provider,
 *   fallback: "guides"
 * });
 * const { answer, metadata } = await router.query("How do I rotate a key, and when am I billed?");
 * console.log(answer, metadata.selected.map((choice) => choice.name));
 * ```
 */
export function createRouterQueryEngine(options: RouterQueryEngineOptions): RouterQueryEngine {
  const config = settings(options);

  // One decision, with the signal that covers the engine's lifetime and the call.
  const decide = async (text: string, signal: AbortSignal): Promise<QueryRouteDecision> => {
    try {
      return await cancellable(() => config.router.route(text, { signal }), signal);
    } catch (error) {
      if (signal.aborted) throw aborted();
      if (error instanceof RouterQueryEngineError) throw error;
      throw new RouterQueryEngineError(error instanceof QueryRouterError ? error.code : "selector_failed");
    }
  };

  const open = (call: unknown): AbortSignal => {
    const own = callSignal(call);
    const signals = [config.signal, own].filter((signal): signal is AbortSignal => signal !== undefined);
    return signals.length === 0 ? new AbortController().signal : AbortSignal.any(signals);
  };

  const run = async (name: string, text: string, signal: AbortSignal): Promise<QueryEngineResponse> => {
    const target = config.engines.get(name)!;
    return readResponse(await cancellable(() => Reflect.apply(target.query, target.engine, [text, { signal }]), signal));
  };

  return {
    async route(question, call) {
      const text = checkQuestion(question);
      const signal = open(call);
      if (signal.aborted) throw aborted();
      const decision = await decide(text, signal);
      return { routes: decision.routes.map((choice) => ({ ...choice })), fallback: decision.fallback };
    },

    async query(question, call) {
      const text = checkQuestion(question);
      const outer = open(call);
      if (outer.aborted) throw aborted();
      const decision = await decide(text, outer);
      const selected = decision.routes.map((choice) => ({ ...choice }));
      const metadata = { selected, fallback: decision.fallback };

      if (selected.length === 1) {
        const only = await run(selected[0]!.name, text, outer);
        return { ...only, metadata };
      }

      // Several engines run concurrently; the first failure aborts the rest and is rethrown once all have settled.
      const stop = new AbortController();
      const inner = AbortSignal.any([outer, stop.signal]);
      let failure: { readonly error: unknown } | undefined;
      const settled = await Promise.allSettled(selected.map(async ({ name }) => {
        try {
          return await run(name, text, inner);
        } catch (error) {
          if (failure === undefined) {
            failure = { error };
            stop.abort();
          }
          throw error;
        }
      }));
      if (outer.aborted) throw aborted();
      if (failure !== undefined) throw (failure as { readonly error: unknown }).error;
      const answers = settled.map((result) => (result as PromiseFulfilledResult<QueryEngineResponse>).value);

      const docs = answers.map((item, index) => ({
        id: String(index + 1),
        pageContent: `Answer from source ${JSON.stringify(selected[index]!.name)}: ${item.answer.trim() !== "" ? withoutCitations(item.answer) : "The source gave no answer."}`,
        metadata: {}
      }));
      let combined;
      try {
        combined = await cancellable(() => synthesizeResponse(text, docs, {
          model: config.model as ModelProvider,
          ...(config.modelName === undefined ? {} : { modelName: config.modelName }),
          citations: true,
          template: FINAL_TEMPLATE,
          refineTemplate: FINAL_REFINE_TEMPLATE,
          mode: config.mode,
          maxInputTokens: config.maxInputTokens,
          maxCalls: config.maxCalls,
          signal: outer,
          ...(config.tokenizer === undefined ? {} : { tokenizer: config.tokenizer })
        }), outer);
      } catch (error) {
        if (outer.aborted) throw aborted();
        if (error instanceof RouterQueryEngineError) throw error;
        throw new RouterQueryEngineError("summarize_failed");
      }

      const offsets: number[] = [];
      const sources: QueryEngineResponse["sources"] = [];
      for (const item of answers) {
        offsets.push(sources.length);
        sources.push(...item.sources);
      }
      const sourceIds: string[] = [];
      const citedDocuments: number[] = [];
      for (const n of combined.citedDocuments) {
        const item = answers[n - 1];
        if (item === undefined) continue;
        for (const id of item.sourceIds) if (!sourceIds.includes(id)) sourceIds.push(id);
        for (const position of item.citedDocuments) citedDocuments.push(position + offsets[n - 1]!);
      }
      const tally = new Tally();
      for (const item of answers) tally.add(item.calls, item.usage);
      tally.add(combined.calls, combined.usage);
      return {
        answer: combined.answer,
        sources,
        sourceIds,
        citedDocuments,
        unknownCitations: combined.unknownCitations,
        calls: tally.calls,
        usage: tally.totals(),
        metadata
      };
    }
  };
}
