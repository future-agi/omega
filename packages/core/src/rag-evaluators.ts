import { types } from "node:util";
import type { ModelGradedEvaluatorScorer } from "./model-graded-evaluator.js";
import { ownField } from "./own-fields.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "./types.js";

/**
 * RAG evaluators: faithfulness, answer relevancy, context precision and context recall.
 *
 * Each `evaluate*` function asks a judge model (any {@link ModelProvider}) for strict JSON, checks the reply
 * and computes the score itself, so the arithmetic is deterministic given the judge's verdicts:
 *
 * - faithfulness: the answer's atomic claims, then which claims the contexts support. Score = supported / claims.
 * - answer relevancy: with an `embedder`, the RAGAS method (the model writes questions the answer would
 *   answer; score = mean cosine similarity of those questions to the real one, clamped to 0..1). Without an
 *   embedder, one model judgment on 0..1.
 * - context precision: per-context relevance verdicts, then average precision over the ranked contexts.
 * - context recall: the reference's statements, then which statements the contexts support.
 *
 * Every error is a {@link RagEvaluatorError}: its message names the failure, never the answer, contexts,
 * question, reference or judge reply. Cancellation rejects with the signal's own reason.
 *
 * The `create*Scorer` factories return a {@link ModelGradedEvaluatorScorer}, so a metric plugs into
 * `runModelGradedEval` and `createModelGradedEvaluator` as their `scorer`.
 */

/** Why a RAG evaluator refused or failed. Part of {@link RagEvaluatorError}. */
export type RagEvaluatorErrorCode =
  | "invalid_input"
  | "invalid_judge_reply"
  | "invalid_embedding"
  | "max_calls_exceeded"
  | "model_failed";

/** The one error the RAG evaluators throw (other than a cancellation). Its message never contains payload text. */
export class RagEvaluatorError extends Error {
  /** What went wrong. */
  readonly code: RagEvaluatorErrorCode;
  constructor(code: RagEvaluatorErrorCode, message: string) {
    super(message);
    this.name = "RagEvaluatorError";
    this.code = code;
  }
}

/** Embeds texts for answer relevancy: one vector per text, in order, all of the same length. */
export type RagEmbedder = (texts: readonly string[], signal?: AbortSignal) => Promise<readonly (readonly number[])[]>;

/** Settings every RAG evaluator takes. All fields must be own data properties. */
export interface RagEvaluatorBaseOptions {
  /** The judge model's provider. */
  readonly provider: ModelProvider;
  /** Model id sent in each request. Defaults to the provider's id. */
  readonly model?: string;
  /** Most judge calls one evaluation may make; the call that would exceed it is not sent. A positive safe integer. Defaults to 8. */
  readonly maxCalls?: number;
  /** Longest judge reply, in characters, that is parsed. A longer reply is rejected unread. A positive safe integer. Defaults to 32768. */
  readonly maxReplyChars?: number;
  /** Cancels the evaluation, even while a provider that ignores cancellation is still running. */
  readonly signal?: AbortSignal;
}

/** What an evaluation returns. `details` is specific to the metric. */
export interface RagEvaluation<TDetails> {
  /** The metric, from 0 to 1. */
  readonly score: number;
  /** The verdicts the score was computed from. */
  readonly details: TDetails;
  /** Judge calls made. */
  readonly calls: number;
  /** Token counts summed over the calls that reported them; a field is present only when some call reported it. */
  readonly usage: ModelUsage;
}

/** One answer claim and its verdict. Part of {@link FaithfulnessDetails}. */
export interface FaithfulnessClaim {
  /** The claim, as the judge wrote it. */
  readonly claim: string;
  /** Whether the contexts support it. */
  readonly supported: boolean;
  /** Zero-based index of the supporting context; null when unsupported or none was named. */
  readonly contextIndex: number | null;
}
/** Details of {@link evaluateFaithfulness}. */
export interface FaithfulnessDetails {
  /** Each judged claim, in order. */
  readonly claims: readonly FaithfulnessClaim[];
  /** True when the judge listed more claims than `maxClaims` and the rest were not judged. */
  readonly truncated: boolean;
}

/** Details of {@link evaluateAnswerRelevancy}. */
export interface AnswerRelevancyDetails {
  /** `embedding` for the RAGAS method, `judge` for one model judgment. */
  readonly method: "embedding" | "judge";
  /** The questions the model wrote from the answer (embedding method only). */
  readonly generatedQuestions?: readonly string[];
  /** Cosine similarity of each generated question to the question (embedding method only). */
  readonly similarities?: readonly number[];
}

/** One context's relevance verdict. Part of {@link ContextPrecisionDetails}. */
export interface ContextRelevanceVerdict {
  /** Zero-based rank of the context. */
  readonly contextIndex: number;
  /** Whether the judge found it relevant. */
  readonly relevant: boolean;
}
/** Details of {@link evaluateContextPrecision}. */
export interface ContextPrecisionDetails {
  /** One verdict per context, in rank order. */
  readonly verdicts: readonly ContextRelevanceVerdict[];
  /** Precision over the first k contexts, for k = 1..n. */
  readonly precisionAtK: readonly number[];
}

/** One reference statement and its verdict. Part of {@link ContextRecallDetails}. */
export interface ContextRecallStatement {
  /** The statement, as the judge wrote it. */
  readonly statement: string;
  /** Whether a context supports it. */
  readonly attributed: boolean;
  /** Zero-based index of the supporting context; null when unattributed or none was named. */
  readonly contextIndex: number | null;
}
/** Details of {@link evaluateContextRecall}. */
export interface ContextRecallDetails {
  /** Each judged statement, in order. */
  readonly statements: readonly ContextRecallStatement[];
  /** True when the judge listed more statements than `maxStatements` and the rest were not judged. */
  readonly truncated: boolean;
}

/** Options for {@link evaluateFaithfulness}. */
export interface FaithfulnessOptions extends RagEvaluatorBaseOptions {
  /** The answer to check. Not blank. */
  readonly answer: string;
  /** The retrieved contexts the answer must rest on. */
  readonly contexts: readonly string[];
  /** Most claims judged; the rest are dropped and `details.truncated` is set. Defaults to 20. */
  readonly maxClaims?: number;
  /** Most contexts accepted. Defaults to 100. */
  readonly maxContexts?: number;
}
/** Options for {@link evaluateAnswerRelevancy}. */
export interface AnswerRelevancyOptions extends RagEvaluatorBaseOptions {
  /** The question that was asked. Not blank. */
  readonly question: string;
  /** The answer to check. Not blank. */
  readonly answer: string;
  /** With it the RAGAS embedding method runs; without it the model judges relevancy directly. */
  readonly embedder?: RagEmbedder;
  /** Questions to generate from the answer (embedding method). Defaults to 3. */
  readonly questionCount?: number;
}
/** Options for {@link evaluateContextPrecision}. */
export interface ContextPrecisionOptions extends RagEvaluatorBaseOptions {
  /** The question that was asked. Not blank. */
  readonly question: string;
  /** The retrieved contexts, best-ranked first. */
  readonly contexts: readonly string[];
  /** A reference answer; when given, a context is relevant when it helps reach it. Otherwise relevant means useful for the question. */
  readonly reference?: string;
  /** Most contexts accepted. Defaults to 100. */
  readonly maxContexts?: number;
}
/** Options for {@link evaluateContextRecall}. */
export interface ContextRecallOptions extends RagEvaluatorBaseOptions {
  /** The reference answer whose statements the contexts should cover. Not blank. */
  readonly reference: string;
  /** The retrieved contexts. */
  readonly contexts: readonly string[];
  /** Most statements judged; the rest are dropped and `details.truncated` is set. Defaults to 20. */
  readonly maxStatements?: number;
  /** Most contexts accepted. Defaults to 100. */
  readonly maxContexts?: number;
}

const DEFAULT_MAX_CALLS = 8;
const DEFAULT_MAX_REPLY_CHARS = 32_768;
const DEFAULT_MAX_ITEMS = 20;
const DEFAULT_MAX_CONTEXTS = 100;
const DEFAULT_QUESTION_COUNT = 3;
const MAX_ITEM_CHARS = 2_000;

// ---------------------------------------------------------------------------
// Own-property reads and validation
// ---------------------------------------------------------------------------

function invalidInput(label: string): never {
  throw new RagEvaluatorError("invalid_input", `RAG evaluator: invalid ${label}`);
}
function invalidReply(label: string): never {
  throw new RagEvaluatorError("invalid_judge_reply", `RAG evaluator: the judge reply is not valid (${label})`);
}

/** Reads an own data property without running accessors or consulting prototypes. */
function option(source: unknown, key: string): unknown {
  if (source === null || typeof source !== "object" || types.isProxy(source)) invalidInput("options");
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalidInput(`${key} (accessor)`);
  return descriptor.value;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") invalidInput(label);
  return value;
}

function limit(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalidInput(`${label} (expected a positive safe integer)`);
  return value;
}

function contextList(value: unknown, maxContexts: number): string[] {
  if (!Array.isArray(value) || types.isProxy(value)) invalidInput("contexts");
  const length = option(value, "length") as number;
  if (length === 0 || length > maxContexts) invalidInput("contexts (empty or over maxContexts)");
  const result: string[] = [];
  for (let i = 0; i < length; i++) {
    if (!Object.hasOwn(value, i)) invalidInput("contexts (sparse array)");
    result.push(text(option(value, String(i)), "context"));
  }
  return result;
}

interface Session {
  readonly provider: ModelProvider;
  readonly generate: (request: ModelRequest) => unknown;
  readonly model: string;
  readonly maxCalls: number;
  readonly maxReplyChars: number;
  readonly signal: AbortSignal | undefined;
  calls: number;
  readonly usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

function openSession(options: unknown): Session {
  const provider = option(options, "provider") as ModelProvider;
  if (provider === null || typeof provider !== "object") invalidInput("provider");
  const generate = ownField(provider, "generate");
  if (typeof generate !== "function") invalidInput("provider.generate");
  const providerId = text(ownField(provider, "id"), "provider.id");
  const modelOption = option(options, "model");
  const signal = option(options, "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalidInput("signal");
  return {
    provider,
    generate: generate as (request: ModelRequest) => unknown,
    model: modelOption === undefined ? providerId : text(modelOption, "model"),
    maxCalls: limit(option(options, "maxCalls"), "maxCalls", DEFAULT_MAX_CALLS),
    maxReplyChars: limit(option(options, "maxReplyChars"), "maxReplyChars", DEFAULT_MAX_REPLY_CHARS),
    signal: signal as AbortSignal | undefined,
    calls: 0,
    usage: {}
  };
}

// ---------------------------------------------------------------------------
// Model calls
// ---------------------------------------------------------------------------

// The listener is removed on every settlement, so a provider that ignores the signal cannot hold the
// evaluation open after cancellation. Its late result is still observed, never an unhandled rejection.
async function cancellable<T>(work: () => PromiseLike<T> | T, signal: AbortSignal | undefined): Promise<T> {
  signal?.throwIfAborted();
  if (signal === undefined) return await work();
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(work()).then((value) => {
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      }, reject);
    });
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function replyText(response: unknown): string {
  const content = option(response, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || types.isProxy(content)) invalidReply("content");
  let result = "";
  for (let i = 0; i < (option(content, "length") as number); i++) {
    const part = option(content, String(i));
    if (option(part, "type") !== "text") continue;
    const value = option(part, "text");
    if (typeof value !== "string") invalidReply("content part");
    result += value;
  }
  return result;
}

function addUsage(session: Session, response: unknown): void {
  const usage = option(response, "usage");
  if (usage === undefined || usage === null || typeof usage !== "object") return;
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    let value: unknown;
    try {
      value = option(usage, key);
    } catch {
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) session.usage[key] = (session.usage[key] ?? 0) + value;
  }
}

async function ask(session: Session, prompt: string): Promise<string> {
  session.signal?.throwIfAborted();
  if (session.calls >= session.maxCalls) throw new RagEvaluatorError("max_calls_exceeded", "RAG evaluator: maxCalls reached before the evaluation finished");
  session.calls += 1;
  const request: ModelRequest = {
    agent: { id: "rag-evaluator", name: "RAG evaluator", instructions: "", model: session.model },
    messages: [{ role: "user", content: prompt }],
    tools: [],
    modalities: ["text"],
    ...(session.signal === undefined ? {} : { signal: session.signal })
  };
  let response: ModelResponse;
  try {
    response = (await cancellable(() => session.generate.call(session.provider, request) as PromiseLike<ModelResponse>, session.signal));
  } catch (error) {
    session.signal?.throwIfAborted();
    if (error instanceof RagEvaluatorError) throw error;
    throw new RagEvaluatorError("model_failed", "RAG evaluator: the judge model call failed");
  }
  session.signal?.throwIfAborted();
  addUsage(session, response);
  return replyText(response);
}

// ---------------------------------------------------------------------------
// Reply parsing
// ---------------------------------------------------------------------------

/** Parses a bounded JSON reply, with or without one surrounding code fence. No pattern runs over the reply. */
function parseReply(session: Session, reply: string): unknown {
  if (reply.length > session.maxReplyChars) invalidReply("too long");
  let body = reply.trim();
  if (body.startsWith("```") && body.endsWith("```") && body.length >= 6) {
    body = body.slice(3, -3);
    const newline = body.indexOf("\n");
    if (newline !== -1 && !body.slice(0, newline).includes("{")) body = body.slice(newline + 1);
    body = body.trim();
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return invalidReply("not JSON");
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalidReply(label);
  return value as Record<string, unknown>;
}
function field(value: Record<string, unknown>, key: string, label: string): unknown {
  if (!Object.hasOwn(value, key)) invalidReply(label);
  return value[key];
}
function list(value: unknown, label: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalidReply(label);
  return value;
}

/** Items of `{ [key]: string[] }`, trimmed; blank and over-long items are dropped; at most `max` kept. */
function stringItems(session: Session, reply: string, key: string, max: number): { items: string[]; truncated: boolean } {
  const items = list(field(record(parseReply(session, reply), "object"), key, key), key, session.maxReplyChars);
  const kept: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") invalidReply(key);
    const trimmed = item.trim();
    if (trimmed === "" || trimmed.length > MAX_ITEM_CHARS) continue;
    kept.push(trimmed);
  }
  return { items: kept.slice(0, max), truncated: kept.length > max };
}

interface Verdict {
  readonly flag: boolean;
  readonly context: number | null;
}

/** Verdicts keyed by `idKey`; every id in `0..count-1` must appear exactly once. */
function verdicts(session: Session, reply: string, idKey: string, flagKey: string, count: number, contextCount: number, withContext: boolean): Verdict[] {
  const entries = list(field(record(parseReply(session, reply), "object"), "verdicts", "verdicts"), "verdicts", count);
  const byId: (Verdict | undefined)[] = new Array<Verdict | undefined>(count).fill(undefined);
  for (const entry of entries) {
    const item = record(entry, "verdict");
    const id = field(item, idKey, idKey);
    if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id >= count || byId[id] !== undefined) invalidReply(idKey);
    const flag = field(item, flagKey, flagKey);
    if (typeof flag !== "boolean") invalidReply(flagKey);
    let context: number | null = null;
    if (withContext && Object.hasOwn(item, "context")) {
      const raw = item["context"];
      if (raw !== null) {
        if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw >= contextCount) invalidReply("context");
        context = raw;
      }
    }
    byId[id] = { flag, context: flag ? context : null };
  }
  if (byId.some((verdict) => verdict === undefined)) invalidReply("verdicts do not cover every item");
  return byId as Verdict[];
}

const numbered = (items: readonly string[]): string => items.map((item, index) => `[${index}] ${item}`).join("\n");

function finish<TDetails>(session: Session, score: number, details: TDetails): RagEvaluation<TDetails> {
  return { score: Math.min(1, Math.max(0, score)), details, calls: session.calls, usage: { ...session.usage } };
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

/**
 * Faithfulness: the share of the answer's claims that the contexts support.
 *
 * Two judge calls: one lists the answer's atomic claims (at most `maxClaims`), one judges every claim
 * against the numbered contexts. An answer with no claims scores 0 after one call.
 */
export async function evaluateFaithfulness(options: FaithfulnessOptions): Promise<RagEvaluation<FaithfulnessDetails>> {
  const answer = text(option(options, "answer"), "answer");
  const maxContexts = limit(option(options, "maxContexts"), "maxContexts", DEFAULT_MAX_CONTEXTS);
  const contexts = contextList(option(options, "contexts"), maxContexts);
  const maxClaims = limit(option(options, "maxClaims"), "maxClaims", DEFAULT_MAX_ITEMS);
  const session = openSession(options);
  const extracted = stringItems(session, await ask(session,
    `Break the answer into short, self-contained factual claims. Reply with only JSON: {"claims": ["..."]}.\n\nAnswer:\n${answer}`),
    "claims", maxClaims);
  if (extracted.items.length === 0) return finish(session, 0, { claims: [], truncated: extracted.truncated });
  const reply = await ask(session,
    `For each numbered claim, decide whether the numbered contexts support it. A claim is supported only if a context states it or clearly implies it.\n` +
    `Reply with only JSON: {"verdicts": [{"claim": <claim number>, "supported": <true|false>, "context": <number of the supporting context, or null>}]} with exactly one verdict per claim.\n\n` +
    `Claims:\n${numbered(extracted.items)}\n\nContexts:\n${numbered(contexts)}`);
  const judged = verdicts(session, reply, "claim", "supported", extracted.items.length, contexts.length, true);
  const claims = extracted.items.map((claim, index): FaithfulnessClaim => ({ claim, supported: judged[index]!.flag, contextIndex: judged[index]!.context }));
  return finish(session, claims.filter((claim) => claim.supported).length / claims.length, { claims, truncated: extracted.truncated });
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

/**
 * Answer relevancy: how directly the answer addresses the question.
 *
 * With an `embedder` this is the RAGAS method: one judge call writes `questionCount` questions the answer
 * would answer, and the score is the mean cosine similarity of their embeddings to the question's,
 * clamped to 0..1. Without one, one judge call returns a relevancy score from 0 to 1.
 */
export async function evaluateAnswerRelevancy(options: AnswerRelevancyOptions): Promise<RagEvaluation<AnswerRelevancyDetails>> {
  const question = text(option(options, "question"), "question");
  const answer = text(option(options, "answer"), "answer");
  const embedder = option(options, "embedder");
  if (embedder !== undefined && typeof embedder !== "function") invalidInput("embedder");
  const questionCount = limit(option(options, "questionCount"), "questionCount", DEFAULT_QUESTION_COUNT);
  const session = openSession(options);
  if (embedder === undefined) {
    const reply = await ask(session,
      `Rate from 0 to 1 how directly and completely the answer addresses the question, where 1 answers it fully and 0 does not address it. ` +
      `Reply with only JSON: {"score": <number>}.\n\nQuestion:\n${question}\n\nAnswer:\n${answer}`);
    const score = field(record(parseReply(session, reply), "object"), "score", "score");
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) invalidReply("score");
    return finish(session, score, { method: "judge" as const });
  }
  const generated = stringItems(session, await ask(session,
    `Write ${questionCount} different questions that the answer below would be a direct reply to. Reply with only JSON: {"questions": ["..."]}.\n\nAnswer:\n${answer}`),
    "questions", questionCount);
  if (generated.items.length === 0) return finish(session, 0, { method: "embedding" as const, generatedQuestions: [], similarities: [] });
  let vectors: readonly (readonly number[])[];
  try {
    vectors = await cancellable(() => (embedder as RagEmbedder)([question, ...generated.items], session.signal), session.signal);
  } catch (error) {
    session.signal?.throwIfAborted();
    if (error instanceof RagEvaluatorError) throw error;
    throw new RagEvaluatorError("model_failed", "RAG evaluator: the embedder failed");
  }
  session.signal?.throwIfAborted();
  if (!Array.isArray(vectors) || vectors.length !== generated.items.length + 1) throw new RagEvaluatorError("invalid_embedding", "RAG evaluator: the embedder returned the wrong number of vectors");
  const dimension = Array.isArray(vectors[0]) ? vectors[0].length : 0;
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== dimension || dimension === 0 || vector.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
      throw new RagEvaluatorError("invalid_embedding", "RAG evaluator: the embedder returned a malformed vector");
    }
  }
  const similarities = generated.items.map((_, index) => cosine(vectors[0]!, vectors[index + 1]!));
  const mean = similarities.reduce((sum, value) => sum + value, 0) / similarities.length;
  return finish(session, mean, { method: "embedding" as const, generatedQuestions: generated.items, similarities });
}

/**
 * Context precision: average precision over the ranked contexts.
 *
 * One judge call marks each context relevant or not. The score is the mean, over the relevant contexts, of
 * precision at that context's rank, so relevant contexts ranked first score higher. No relevant context scores 0.
 */
export async function evaluateContextPrecision(options: ContextPrecisionOptions): Promise<RagEvaluation<ContextPrecisionDetails>> {
  const question = text(option(options, "question"), "question");
  const referenceOption = option(options, "reference");
  const reference = referenceOption === undefined ? undefined : text(referenceOption, "reference");
  const maxContexts = limit(option(options, "maxContexts"), "maxContexts", DEFAULT_MAX_CONTEXTS);
  const contexts = contextList(option(options, "contexts"), maxContexts);
  const session = openSession(options);
  const reply = await ask(session,
    `For each numbered context, decide whether it is relevant: ${reference === undefined ? "useful for answering the question" : "useful for reaching the reference answer to the question"}. ` +
    `Reply with only JSON: {"verdicts": [{"context": <context number>, "relevant": <true|false>}]} with exactly one verdict per context.\n\n` +
    `Question:\n${question}\n\n${reference === undefined ? "" : `Reference answer:\n${reference}\n\n`}Contexts:\n${numbered(contexts)}`);
  const judged = verdicts(session, reply, "context", "relevant", contexts.length, 0, false);
  const precisionAtK: number[] = [];
  let relevantSoFar = 0;
  let sum = 0;
  judged.forEach((verdict, index) => {
    if (verdict.flag) relevantSoFar += 1;
    const precision = relevantSoFar / (index + 1);
    precisionAtK.push(precision);
    if (verdict.flag) sum += precision;
  });
  return finish(session, relevantSoFar === 0 ? 0 : sum / relevantSoFar, {
    verdicts: judged.map((verdict, index): ContextRelevanceVerdict => ({ contextIndex: index, relevant: verdict.flag })),
    precisionAtK
  });
}

/**
 * Context recall: the share of the reference's statements that the contexts support.
 *
 * Two judge calls: one splits the reference into statements (at most `maxStatements`), one judges every
 * statement against the numbered contexts.
 */
export async function evaluateContextRecall(options: ContextRecallOptions): Promise<RagEvaluation<ContextRecallDetails>> {
  const reference = text(option(options, "reference"), "reference");
  const maxContexts = limit(option(options, "maxContexts"), "maxContexts", DEFAULT_MAX_CONTEXTS);
  const contexts = contextList(option(options, "contexts"), maxContexts);
  const maxStatements = limit(option(options, "maxStatements"), "maxStatements", DEFAULT_MAX_ITEMS);
  const session = openSession(options);
  const extracted = stringItems(session, await ask(session,
    `Break the reference answer into short, self-contained factual statements. Reply with only JSON: {"statements": ["..."]}.\n\nReference answer:\n${reference}`),
    "statements", maxStatements);
  if (extracted.items.length === 0) return finish(session, 0, { statements: [], truncated: extracted.truncated });
  const reply = await ask(session,
    `For each numbered statement, decide whether the numbered contexts support it, so that it could be attributed to them. ` +
    `Reply with only JSON: {"verdicts": [{"statement": <statement number>, "attributed": <true|false>, "context": <number of the supporting context, or null>}]} with exactly one verdict per statement.\n\n` +
    `Statements:\n${numbered(extracted.items)}\n\nContexts:\n${numbered(contexts)}`);
  const judged = verdicts(session, reply, "statement", "attributed", extracted.items.length, contexts.length, true);
  const statements = extracted.items.map((statement, index): ContextRecallStatement => ({ statement, attributed: judged[index]!.flag, contextIndex: judged[index]!.context }));
  return finish(session, statements.filter((item) => item.attributed).length / statements.length, { statements, truncated: extracted.truncated });
}

// ---------------------------------------------------------------------------
// Scorers
// ---------------------------------------------------------------------------

/** Contexts for a scorer: fixed, or resolved per row from the scorer's `(expected, actual)` arguments. */
export type RagContextsSource = readonly string[] | ((expected: string, actual: string) => readonly string[] | Promise<readonly string[]>);

type Scoped<T> = Omit<T, "answer" | "reference" | "contexts" | "question">;

async function resolveContexts(source: RagContextsSource, expected: string, actual: string): Promise<readonly string[]> {
  return typeof source === "function" ? await source(expected, actual) : source;
}

/**
 * A faithfulness scorer for `runModelGradedEval` or `createModelGradedEvaluator`. It scores the answer (`actual`)
 * against `contexts`; the reference (`expected`) is passed only to a `contexts` function.
 */
export function createFaithfulnessScorer(options: Scoped<FaithfulnessOptions> & { readonly contexts: RagContextsSource }): ModelGradedEvaluatorScorer {
  return async (expected, actual) => (await evaluateFaithfulness({ ...options, answer: actual, contexts: await resolveContexts(options.contexts, expected, actual) })).score;
}

/** An answer-relevancy scorer for the same seams: scores the answer (`actual`) against a fixed `question`. */
export function createAnswerRelevancyScorer(options: Scoped<AnswerRelevancyOptions> & { readonly question: string }): ModelGradedEvaluatorScorer {
  return async (_expected, actual) => (await evaluateAnswerRelevancy({ ...options, answer: actual })).score;
}

/** A context-precision scorer for the same seams: the row's reference (`expected`) is the reference answer. */
export function createContextPrecisionScorer(options: Scoped<ContextPrecisionOptions> & { readonly question: string; readonly contexts: RagContextsSource }): ModelGradedEvaluatorScorer {
  return async (expected, actual) => (await evaluateContextPrecision({
    ...options,
    contexts: await resolveContexts(options.contexts, expected, actual),
    ...(expected.trim() === "" ? {} : { reference: expected })
  })).score;
}

/** A context-recall scorer for the same seams: the row's reference (`expected`) is what the contexts should cover. */
export function createContextRecallScorer(options: Scoped<ContextRecallOptions> & { readonly contexts: RagContextsSource }): ModelGradedEvaluatorScorer {
  return async (expected, actual) => (await evaluateContextRecall({ ...options, reference: expected, contexts: await resolveContexts(options.contexts, expected, actual) })).score;
}
