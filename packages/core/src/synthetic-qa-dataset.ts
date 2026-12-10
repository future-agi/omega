import { types } from "node:util";
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import { ownField } from "./own-fields.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "./types.js";
import type { Doc } from "./vector-store.js";

/**
 * Synthetic question-context datasets for RAG evaluation.
 *
 * {@link generateSyntheticQaDataset} asks a model, through any {@link ModelProvider}, to write questions about
 * document chunks, and returns rows of question, source chunks and (optionally) a reference answer. This is the
 * counterpart of LlamaIndex `generate_question_context_pairs` / `RagDatasetGenerator` and the Ragas testset
 * generator: simple, reasoning and multi-context question types, a critique step that drops weak questions, and
 * a de-duplication pass. The rows feed `evaluateContextRecall` and the other RAG evaluators, and
 * {@link syntheticQaToRetrievalPairs} reshapes them into the query / corpus / relevant-docs form used to
 * evaluate retrievers.
 *
 * The function only calls the model it is given and offers it no tool. Question types are assigned from the
 * chunk position and `seed`, not from a random source. Errors and recorded failures carry a code, a stage, a
 * chunk index and counts, and no chunk text, questions, answers or model replies.
 */

/** Why generation refused or failed. Part of {@link SyntheticQaError} and {@link SyntheticQaFailure}. */
export type SyntheticQaErrorCode = "invalid_option" | "invalid_input" | "model_failed" | "invalid_output" | "max_calls" | "too_large";

/** The step that was running when an error happened. `options` covers validation before any call. */
export type SyntheticQaStage = "question" | "critique" | "answer" | "options";

/** The error generation throws (other than a cancellation, or a `TypeError` for a non-boolean flag). Its message holds no payload text. */
export class SyntheticQaError extends Error {
  /** What went wrong. */
  readonly code: SyntheticQaErrorCode;
  /** The step that was running. */
  readonly stage: SyntheticQaStage;
  /** Zero-based index of the chunk being processed; -1 when none. */
  readonly index: number;
  /** Model calls sent before the error. */
  readonly calls: number;
  constructor(code: SyntheticQaErrorCode, stage: SyntheticQaStage, index: number, calls: number) {
    super(`Synthetic QA dataset: ${code} at ${stage}${index >= 0 ? ` (chunk ${index})` : ""}`);
    this.name = "SyntheticQaError";
    this.code = code;
    this.stage = stage;
    this.index = index;
    this.calls = calls;
  }
}

/** The kind of question to write. `multi_context` needs two chunks together. */
export type SyntheticQuestionType = "simple" | "reasoning" | "multi_context";

/** One generated row. */
export interface SyntheticQaExample {
  /** `sha256Hex(canonicalJson([question, sourceIds]))`. */
  readonly id: string;
  /** The question. */
  readonly question: string;
  /** The type the question was written as (a `multi_context` slot on a single chunk is `simple`). */
  readonly questionType: SyntheticQuestionType;
  /** Full text of the source chunks, parallel to `sourceIds`. */
  readonly contexts: string[];
  /** Source ids: the chunk's own `Doc.id` when it has one, else the SHA-256 of its text. */
  readonly sourceIds: string[];
  /** The answer drawn from the contexts; present when `includeReferenceAnswer` is on. */
  readonly referenceAnswer?: string;
  /** The critique score, 1 to 5; present when `critique` is on. */
  readonly critiqueScore?: number;
}

/** A step that failed without stopping generation. Carries no payload text. */
export interface SyntheticQaFailure {
  /** What went wrong. */
  readonly code: SyntheticQaErrorCode;
  /** The step that failed. */
  readonly stage: SyntheticQaStage;
  /** Zero-based index of the chunk being processed. */
  readonly index: number;
}

/** Settings for {@link generateSyntheticQaDataset}. All fields must be own data properties; inherited fields are ignored. */
export interface GenerateSyntheticQaOptions {
  /** The model that writes questions, critiques and answers. */
  readonly model: ModelProvider;
  /** Model id sent in each request. Defaults to the provider's id. */
  readonly modelId?: string;
  /** Questions per chunk, an integer 1..10. Defaults to 2. */
  readonly questionsPerChunk?: number;
  /** Question types to cycle through: non-empty, unique. Defaults to all three. */
  readonly questionTypes?: readonly SyntheticQuestionType[];
  /** Most chunks accepted, 1..10000; more is `too_large` with nothing sent. Defaults to 1000. */
  readonly maxChunks?: number;
  /** Longest chunk text put in a prompt, 1..32000; longer text is cut and counted in `stats.truncatedChunks`. Defaults to 8000. */
  readonly maxChunkChars?: number;
  /** Write a reference answer for each question. Defaults to true. */
  readonly includeReferenceAnswer?: boolean;
  /** Score each question 1..5 and drop weak ones. Defaults to true. */
  readonly critique?: boolean;
  /** Lowest critique score kept, an integer 1..5. Defaults to 3. */
  readonly minCritiqueScore?: number;
  /** Drop later repeats of a question (case and whitespace insensitive). Defaults to true. */
  readonly dedupe?: boolean;
  /** Reject with the first {@link SyntheticQaError} instead of recording it in `failures`. Defaults to false. */
  readonly failFast?: boolean;
  /** Model calls in flight at once, 1..8. Defaults to 2. */
  readonly concurrency?: number;
  /** Most model calls; the call that would pass it is not sent. A positive safe integer. Defaults to 2000. */
  readonly maxCalls?: number;
  /** Longest model reply, in characters, that is parsed. A positive safe integer. Defaults to 32768. */
  readonly maxReplyChars?: number;
  /** Shifts which type each slot gets. A safe integer. Defaults to 0. */
  readonly seed?: number;
  /** Cancels generation; it rejects with the signal's reason and sends no further call. */
  readonly signal?: AbortSignal;
}

/** Counts from one generation run. */
export interface SyntheticQaStats {
  /** Valid questions the model wrote, before critique and de-duplication. */
  readonly questions: number;
  /** Questions dropped for a critique score below `minCritiqueScore`. */
  readonly droppedByCritique: number;
  /** Questions dropped as repeats. */
  readonly duplicates: number;
  /** Question items dropped as blank or over 500 characters. */
  readonly invalid: number;
  /** Chunks whose text was cut to `maxChunkChars` in prompts. */
  readonly truncatedChunks: number;
}

/** What {@link generateSyntheticQaDataset} returns. */
export interface SyntheticQaDataset {
  /** The rows, in chunk order. */
  readonly examples: SyntheticQaExample[];
  /** Model calls sent. */
  readonly calls: number;
  /** Token counts summed over the calls that reported them; a field is present only when some call reported it. */
  readonly usage: ModelUsage;
  /** Counts of what was kept and dropped. */
  readonly stats: SyntheticQaStats;
  /** Steps that failed without stopping the run. */
  readonly failures: SyntheticQaFailure[];
}

/** The retrieval-evaluation shape (LlamaIndex `EmbeddingQAFinetuneDataset`). Keys are ids; maps have no prototype. */
export interface SyntheticQaRetrievalPairs {
  /** Example id to question. */
  readonly queries: Record<string, string>;
  /** Source id to chunk text. */
  readonly corpus: Record<string, string>;
  /** Example id to the source ids that answer it. */
  readonly relevantDocs: Record<string, string[]>;
}

/** The prompts' fixed opening lines. A prompt is one of these, then a blank line and the task's data. Each asks for strict JSON. */
export const SYNTHETIC_QA_PROMPTS: Readonly<{ question: string; multiContext: string; critique: string; answer: string }> = Object.freeze({
  question:
    'Write evaluation questions that the passage below answers, using only what the passage states. Reply with strict JSON only, in the form {"questions": ["..."]}.',
  multiContext:
    'Write evaluation questions that can only be answered by using both passages below together, using only what the passages state. Reply with strict JSON only, in the form {"questions": ["..."]}.',
  critique:
    'Grade the question below as an evaluation question for the passages: it must be clear, self-contained and answerable from the passages. Reply with strict JSON only, in the form {"score": 1} where the score is an integer from 1 (poor) to 5 (excellent).',
  answer:
    'Answer the question below using only the passages. Do not add facts the passages do not state. Reply with strict JSON only, in the form {"answer": "..."}.'
});

const ALL_TYPES: readonly SyntheticQuestionType[] = ["simple", "reasoning", "multi_context"];
const MAX_QUESTION_CHARS = 500;
const DEFAULT_MAX_REPLY_CHARS = 32_768;

// ---------------------------------------------------------------------------
// Own-property reads and validation
// ---------------------------------------------------------------------------

type Fail = (label: string) => never;

const optionFail: Fail = () => {
  throw new SyntheticQaError("invalid_option", "options", -1, 0);
};

/** Reads an own data property without running accessors or consulting prototypes. */
function read(source: unknown, key: string, fail: Fail): unknown {
  if (source === null || typeof source !== "object" || types.isProxy(source)) fail(key);
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) fail(key);
  return descriptor.value;
}

function integerOption(options: unknown, key: string, fallback: number, min: number, max: number): number {
  const value = read(options, key, optionFail);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) optionFail(key);
  return value;
}

function booleanOption(options: unknown, key: string, fallback: boolean): boolean {
  const value = read(options, key, optionFail);
  if (value === undefined) return fallback;
  if (value !== true && value !== false) throw new TypeError(`generateSyntheticQaDataset: ${key} must be true or false.`);
  return value;
}

interface Settings {
  readonly provider: ModelProvider;
  readonly generate: (request: ModelRequest) => unknown;
  readonly modelId: string;
  readonly questionsPerChunk: number;
  readonly questionTypes: readonly SyntheticQuestionType[];
  readonly maxChunks: number;
  readonly maxChunkChars: number;
  readonly includeReferenceAnswer: boolean;
  readonly critique: boolean;
  readonly minCritiqueScore: number;
  readonly dedupe: boolean;
  readonly failFast: boolean;
  readonly concurrency: number;
  readonly maxCalls: number;
  readonly maxReplyChars: number;
  readonly seed: number;
  readonly signal: AbortSignal | undefined;
}

function readSettings(options: unknown): Settings {
  const provider = read(options, "model", optionFail) as ModelProvider;
  if (provider === null || typeof provider !== "object") optionFail("model");
  const generate = ownField(provider, "generate");
  const providerId = ownField(provider, "id");
  if (typeof generate !== "function" || typeof providerId !== "string" || providerId.trim() === "") optionFail("model");
  const modelId = read(options, "modelId", optionFail);
  if (modelId !== undefined && (typeof modelId !== "string" || modelId.trim() === "")) optionFail("modelId");
  const signal = read(options, "signal", optionFail);
  if (signal !== undefined && !(signal instanceof AbortSignal)) optionFail("signal");

  const rawTypes = read(options, "questionTypes", optionFail);
  let questionTypes: readonly SyntheticQuestionType[] = ALL_TYPES;
  if (rawTypes !== undefined) {
    if (!Array.isArray(rawTypes) || types.isProxy(rawTypes)) optionFail("questionTypes");
    const length = read(rawTypes, "length", optionFail) as number;
    if (length === 0 || length > ALL_TYPES.length) optionFail("questionTypes");
    const chosen: SyntheticQuestionType[] = [];
    for (let i = 0; i < length; i++) {
      const entry = read(rawTypes, String(i), optionFail);
      if (typeof entry !== "string" || !ALL_TYPES.includes(entry as SyntheticQuestionType) || chosen.includes(entry as SyntheticQuestionType)) optionFail("questionTypes");
      chosen.push(entry as SyntheticQuestionType);
    }
    questionTypes = chosen;
  }

  return {
    provider,
    generate: generate as (request: ModelRequest) => unknown,
    modelId: modelId === undefined ? providerId : (modelId as string),
    questionsPerChunk: integerOption(options, "questionsPerChunk", 2, 1, 10),
    questionTypes,
    maxChunks: integerOption(options, "maxChunks", 1000, 1, 10_000),
    maxChunkChars: integerOption(options, "maxChunkChars", 8000, 1, 32_000),
    includeReferenceAnswer: booleanOption(options, "includeReferenceAnswer", true),
    critique: booleanOption(options, "critique", true),
    minCritiqueScore: integerOption(options, "minCritiqueScore", 3, 1, 5),
    dedupe: booleanOption(options, "dedupe", true),
    failFast: booleanOption(options, "failFast", false),
    concurrency: integerOption(options, "concurrency", 2, 1, 8),
    maxCalls: integerOption(options, "maxCalls", 2000, 1, Number.MAX_SAFE_INTEGER),
    maxReplyChars: integerOption(options, "maxReplyChars", DEFAULT_MAX_REPLY_CHARS, 1, Number.MAX_SAFE_INTEGER),
    seed: integerOption(options, "seed", 0, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    signal: signal as AbortSignal | undefined
  };
}

interface Chunk {
  readonly text: string;
  readonly promptText: string;
  readonly truncated: boolean;
  readonly sourceId: string;
  readonly source: string | undefined;
}

function readChunks(chunks: unknown, settings: Settings): Chunk[] {
  const inputFail = (index: number): Fail => () => {
    throw new SyntheticQaError("invalid_input", "options", index, 0);
  };
  if (!Array.isArray(chunks) || types.isProxy(chunks)) throw new SyntheticQaError("invalid_input", "options", -1, 0);
  const length = chunks.length;
  if (length > settings.maxChunks) throw new SyntheticQaError("too_large", "options", -1, 0);
  const result: Chunk[] = [];
  for (let i = 0; i < length; i++) {
    const fail = inputFail(i);
    if (!Object.hasOwn(chunks, i)) fail("sparse");
    const doc = read(chunks, String(i), fail) as Doc;
    const rawText = read(doc, "pageContent", fail);
    if (typeof rawText !== "string" || rawText.trim() === "") fail("pageContent");
    const text = rawText as string;
    const id = read(doc, "id", fail);
    if (id !== undefined && typeof id !== "string") fail("id");
    const metadata = read(doc, "metadata", fail);
    let source: string | undefined;
    if (metadata !== undefined) {
      const value = read(metadata, "source", fail);
      if (typeof value === "string") source = value;
    }
    const truncated = text.length > settings.maxChunkChars;
    result.push({
      text,
      promptText: truncated ? cut(text, settings.maxChunkChars) : text,
      truncated,
      sourceId: typeof id === "string" && id !== "" ? id : sha256Hex(text),
      source
    });
  }
  return result;
}

/** Cuts to at most `max` UTF-16 units without leaving half a surrogate pair. */
function cut(value: string, max: number): string {
  let end = max;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

// ---------------------------------------------------------------------------
// Model calls (the `ask`, `replyText`, `addUsage` and `parseReply` helpers are copies of the private ones in
// rag-evaluators.ts, with SyntheticQaError in place of RagEvaluatorError; keep them in step)
// ---------------------------------------------------------------------------

interface Session {
  readonly settings: Settings;
  calls: number;
  readonly usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

// The listener is removed on every settlement, so a provider that ignores the signal cannot hold the
// run open after cancellation. Its late result is still observed, never an unhandled rejection.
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

function replyText(response: unknown, session: Session, stage: SyntheticQaStage, index: number): string {
  const invalid = (): never => {
    throw new SyntheticQaError("invalid_output", stage, index, session.calls);
  };
  const content = read(response, "content", invalid);
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || types.isProxy(content)) return invalid();
  let result = "";
  for (let i = 0; i < (read(content, "length", invalid) as number); i++) {
    const part = read(content, String(i), invalid);
    if (read(part, "type", invalid) !== "text") continue;
    const value = read(part, "text", invalid);
    if (typeof value !== "string") invalid();
    result += value as string;
  }
  return result;
}

function addUsage(session: Session, response: unknown): void {
  let usage: unknown;
  try {
    usage = read(response, "usage", optionFail);
  } catch {
    return;
  }
  if (usage === undefined || usage === null || typeof usage !== "object") return;
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    let value: unknown;
    try {
      value = read(usage, key, optionFail);
    } catch {
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) session.usage[key] = (session.usage[key] ?? 0) + value;
  }
}

async function ask(session: Session, prompt: string, stage: SyntheticQaStage, index: number): Promise<string> {
  const { settings } = session;
  settings.signal?.throwIfAborted();
  if (session.calls >= settings.maxCalls) throw new SyntheticQaError("max_calls", stage, index, session.calls);
  session.calls += 1;
  const request: ModelRequest = {
    agent: { id: "synthetic-qa", name: "Synthetic QA", instructions: "", model: settings.modelId },
    messages: [{ role: "user", content: prompt }],
    tools: [],
    modalities: ["text"],
    ...(settings.signal === undefined ? {} : { signal: settings.signal })
  };
  let response: ModelResponse;
  try {
    response = await cancellable(() => settings.generate.call(settings.provider, request) as PromiseLike<ModelResponse>, settings.signal);
  } catch (error) {
    settings.signal?.throwIfAborted();
    if (error instanceof SyntheticQaError) throw error;
    throw new SyntheticQaError("model_failed", stage, index, session.calls);
  }
  settings.signal?.throwIfAborted();
  addUsage(session, response);
  return replyText(response, session, stage, index);
}

/** Parses a bounded JSON reply, with or without one surrounding code fence. No pattern runs over the reply. */
function parseReply(session: Session, reply: string, stage: SyntheticQaStage, index: number): Record<string, unknown> {
  const invalid = (): never => {
    throw new SyntheticQaError("invalid_output", stage, index, session.calls);
  };
  if (reply.length > session.settings.maxReplyChars) invalid();
  let body = reply.trim();
  if (body.startsWith("```") && body.endsWith("```") && body.length >= 6) {
    body = body.slice(3, -3);
    const newline = body.indexOf("\n");
    if (newline !== -1 && !body.slice(0, newline).includes("{")) body = body.slice(newline + 1);
    body = body.trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return invalid();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return invalid();
  return parsed as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function passages(texts: readonly string[]): string {
  return texts.map((value, i) => `Passage ${i + 1}:\n${value}`).join("\n\n");
}

function questionPrompt(type: SyntheticQuestionType, count: number, texts: readonly string[]): string {
  const style =
    type === "reasoning"
      ? "Ask questions that need reasoning over the passage, not a lookup of one phrase."
      : type === "multi_context"
        ? "Ask questions whose answer joins facts from both passages."
        : "Ask direct questions that one fact in the passage answers.";
  const header = type === "multi_context" ? SYNTHETIC_QA_PROMPTS.multiContext : SYNTHETIC_QA_PROMPTS.question;
  return `${header}\n\nCount: ${count}\nStyle: ${style}\n\n${passages(texts)}`;
}

function critiquePrompt(question: string, texts: readonly string[]): string {
  return `${SYNTHETIC_QA_PROMPTS.critique}\n\nQuestion: ${question}\n\n${passages(texts)}`;
}

function answerPrompt(question: string, texts: readonly string[]): string {
  return `${SYNTHETIC_QA_PROMPTS.answer}\n\nQuestion: ${question}\n\n${passages(texts)}`;
}

/** Lower-cases and collapses whitespace runs to one space, by a character loop. */
function dedupeKey(question: string): string {
  let key = "";
  let gap = false;
  for (const ch of question.toLowerCase()) {
    if (ch.trim() === "") {
      gap = key !== "";
      continue;
    }
    if (gap) key += " ";
    gap = false;
    key += ch;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

interface Control {
  /** Set when no further work should start: a fatal error, or the call budget ran out. */
  stop: boolean;
  fatal: { error: unknown } | undefined;
}

/** Runs `work` over `items` with at most `concurrency` in flight; the first thrown error stops new work and is rethrown. */
async function pool<T, R>(items: readonly T[], concurrency: number, control: Control, work: (item: T, index: number) => Promise<R>): Promise<(R | undefined)[]> {
  const results: (R | undefined)[] = new Array<R | undefined>(items.length).fill(undefined);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!control.stop && next < items.length) {
      const index = next++;
      try {
        results[index] = await work(items[index] as T, index);
      } catch (error) {
        control.fatal ??= { error };
        control.stop = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (control.fatal !== undefined) throw control.fatal.error;
  return results;
}

interface QuestionTask {
  readonly chunk: number;
  readonly type: SyntheticQuestionType;
  readonly count: number;
  readonly partner: number | undefined;
}

interface Candidate {
  readonly chunk: number;
  readonly type: SyntheticQuestionType;
  readonly question: string;
  readonly partner: number | undefined;
}

function planTasks(chunks: readonly Chunk[], settings: Settings): QuestionTask[] {
  const tasks: QuestionTask[] = [];
  const kinds = settings.questionTypes;
  for (let i = 0; i < chunks.length; i++) {
    const counts = new Map<SyntheticQuestionType, number>();
    for (let k = 0; k < settings.questionsPerChunk; k++) {
      const slot = (((i * settings.questionsPerChunk + k + settings.seed) % kinds.length) + kinds.length) % kinds.length;
      let type = kinds[slot] as SyntheticQuestionType;
      if (type === "multi_context" && chunks.length < 2) type = "simple";
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    for (const [type, count] of counts) tasks.push({ chunk: i, type, count, partner: type === "multi_context" ? partnerOf(chunks, i) : undefined });
  }
  return tasks;
}

/** The next chunk (wrapping) with the same own `source` string, else the next chunk in input order. */
function partnerOf(chunks: readonly Chunk[], index: number): number {
  const own = chunks[index]?.source;
  if (own !== undefined) {
    for (let step = 1; step < chunks.length; step++) {
      const j = (index + step) % chunks.length;
      if (chunks[j]?.source === own) return j;
    }
  }
  return (index + 1) % chunks.length;
}

/**
 * Generates question-context rows from document chunks with a model.
 *
 * Per chunk and question type one call asks for the questions; each question is then critiqued (when `critique`
 * is on) and answered from its contexts (when `includeReferenceAnswer` is on). Rows come back in chunk order. A
 * step that fails is recorded in `failures` and the run goes on, unless `failFast` is set. Invalid options or
 * chunks throw {@link SyntheticQaError} before any call, except a boolean flag that is not `true` or `false`,
 * which throws a `TypeError` naming the option; cancellation rejects with the signal's reason.
 *
 * @param chunks The document chunks. Only `pageContent`, an own `id` and an own `metadata.source` are read; only the text is sent to the model.
 * @param options See {@link GenerateSyntheticQaOptions}.
 */
export async function generateSyntheticQaDataset(chunks: readonly Doc[], options: GenerateSyntheticQaOptions): Promise<SyntheticQaDataset> {
  const settings = readSettings(options);
  const docs = readChunks(chunks, settings);
  const session: Session = { settings, calls: 0, usage: {} };
  const control: Control = { stop: false, fatal: undefined };
  const failures: SyntheticQaFailure[] = [];
  const counters = { questions: 0, droppedByCritique: 0, duplicates: 0, invalid: 0 };
  let budgetHit = false;

  /** Records a recoverable error, or rethrows it under failFast; any other error (a cancellation) always propagates. */
  const settle = (error: unknown): void => {
    if (!(error instanceof SyntheticQaError) || settings.failFast) throw error;
    if (error.code === "max_calls") {
      control.stop = true;
      if (budgetHit) return;
      budgetHit = true;
    }
    failures.push({ code: error.code, stage: error.stage, index: error.index });
  };

  // Phase 1: one call per (chunk, type).
  const tasks = planTasks(docs, settings);
  const written = await pool(tasks, settings.concurrency, control, async (task) => {
    const texts = [docs[task.chunk]!.promptText, ...(task.partner === undefined ? [] : [docs[task.partner]!.promptText])];
    try {
      const reply = await ask(session, questionPrompt(task.type, task.count, texts), "question", task.chunk);
      const body = parseReply(session, reply, "question", task.chunk);
      const items = read(body, "questions", () => {
        throw new SyntheticQaError("invalid_output", "question", task.chunk, session.calls);
      });
      if (!Array.isArray(items)) throw new SyntheticQaError("invalid_output", "question", task.chunk, session.calls);
      const found: Candidate[] = [];
      let invalid = 0;
      for (const item of items.slice(0, task.count)) {
        const question = typeof item === "string" ? item.trim() : "";
        if (question === "" || question.length > MAX_QUESTION_CHARS) invalid += 1;
        else found.push({ chunk: task.chunk, type: task.type, question, partner: task.partner });
      }
      return { found, invalid };
    } catch (error) {
      settle(error);
      return { found: [] as Candidate[], invalid: 0 };
    }
  });

  let candidates: Candidate[] = [];
  for (const entry of written) {
    if (entry === undefined) continue;
    candidates.push(...entry.found);
    counters.invalid += entry.invalid;
  }
  counters.questions = candidates.length;

  if (settings.dedupe) {
    const seen = new Set<string>();
    const kept: Candidate[] = [];
    for (const candidate of candidates) {
      const key = dedupeKey(candidate.question);
      if (seen.has(key)) counters.duplicates += 1;
      else {
        seen.add(key);
        kept.push(candidate);
      }
    }
    candidates = kept;
  }

  // Phase 2: critique, then answer, for each remaining question. An exhausted call budget does not stop
  // questions that need no further call, so only a fatal error (which already threw) would have ended the run.
  control.stop = false;
  const rows = await pool(candidates, settings.concurrency, control, async (candidate): Promise<SyntheticQaExample | "dropped" | undefined> => {
    const indexes = candidate.partner === undefined ? [candidate.chunk] : [candidate.chunk, candidate.partner];
    const texts = indexes.map((i) => docs[i]!.promptText);
    let score: number | undefined;
    let answer: string | undefined;
    try {
      if (settings.critique) {
        const body = parseReply(session, await ask(session, critiquePrompt(candidate.question, texts), "critique", candidate.chunk), "critique", candidate.chunk);
        const value = Object.hasOwn(body, "score") ? body.score : undefined;
        if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 5) throw new SyntheticQaError("invalid_output", "critique", candidate.chunk, session.calls);
        if (value < settings.minCritiqueScore) return "dropped";
        score = value;
      }
      if (settings.includeReferenceAnswer) {
        const body = parseReply(session, await ask(session, answerPrompt(candidate.question, texts), "answer", candidate.chunk), "answer", candidate.chunk);
        const value = Object.hasOwn(body, "answer") ? body.answer : undefined;
        if (typeof value !== "string" || value.trim() === "") throw new SyntheticQaError("invalid_output", "answer", candidate.chunk, session.calls);
        answer = value.trim();
      }
    } catch (error) {
      settle(error);
      return undefined;
    }
    const sourceIds = indexes.map((i) => docs[i]!.sourceId);
    return {
      id: sha256Hex(canonicalJson([candidate.question, sourceIds])),
      question: candidate.question,
      questionType: candidate.type,
      contexts: indexes.map((i) => docs[i]!.text),
      sourceIds,
      ...(answer === undefined ? {} : { referenceAnswer: answer }),
      ...(score === undefined ? {} : { critiqueScore: score })
    };
  });

  const examples: SyntheticQaExample[] = [];
  for (const row of rows) {
    if (row === "dropped") counters.droppedByCritique += 1;
    else if (row !== undefined) examples.push(row);
  }

  return {
    examples,
    calls: session.calls,
    usage: session.usage,
    stats: { ...counters, truncatedChunks: docs.filter((doc) => doc.truncated).length },
    failures
  };
}

/**
 * Reshapes rows into the retrieval-evaluation form: example id to question, source id to chunk text, example id
 * to the source ids that answer it (LlamaIndex `EmbeddingQAFinetuneDataset`). The maps have no prototype.
 */
export function syntheticQaToRetrievalPairs(examples: readonly SyntheticQaExample[]): SyntheticQaRetrievalPairs {
  const queries: Record<string, string> = Object.create(null) as Record<string, string>;
  const corpus: Record<string, string> = Object.create(null) as Record<string, string>;
  const relevantDocs: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const example of examples) {
    queries[example.id] = example.question;
    relevantDocs[example.id] = [...example.sourceIds];
    example.sourceIds.forEach((sourceId, i) => {
      const context = example.contexts[i];
      if (context !== undefined) corpus[sourceId] = context;
    });
  }
  return { queries, corpus, relevantDocs };
}

/** One canonical JSON line per row, each newline-terminated; an empty list gives an empty string. */
export function syntheticQaToJsonl(examples: readonly SyntheticQaExample[]): string {
  return examples.map((example) => `${canonicalJson(example)}\n`).join("");
}
