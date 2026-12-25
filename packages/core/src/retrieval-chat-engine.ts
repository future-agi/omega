/**
 * A conversational retrieval chat engine: one chat turn over your documents, with the history kept.
 *
 * Each turn rephrases a follow-up into a standalone question with {@link createHistoryAwareRetriever}, retrieves
 * once, answers from the retrieved documents with {@link synthesizeResponse}, and appends the turn to the
 * thread's history only after it succeeded. Failures are {@link RetrievalChatEngineError}s whose messages carry
 * no question, document or model text.
 */
import { createHistoryAwareRetriever, type Retriever, type RetrieverDocument } from "./history-aware-retriever.js";
import { ownField } from "./own-fields.js";
import { synthesizeResponse } from "./response-synthesis.js";
import type { ThreadStore } from "./thread-memory.js";
import type { Message, ModelProvider, ModelUsage } from "./types.js";

/** `"condense-plus-context"` rephrases a follow-up with the history before retrieval; `"context"` retrieves with the raw message. */
export type RetrievalChatMode = "condense-plus-context" | "context";

/** Why a chat turn failed. */
export type RetrievalChatEngineErrorCode =
  /** The message, an option or a stored history is malformed. */
  | "invalid_input"
  /** The retriever failed. */
  | "retrieval_failed"
  /** The model call failed or was declined. */
  | "model_failed"
  /** The caller's signal aborted the turn. */
  | "aborted"
  /** The retriever found no document text to answer from. */
  | "no_context";

const MESSAGES: Record<RetrievalChatEngineErrorCode, string> = {
  invalid_input: "the message or an option is invalid",
  retrieval_failed: "retrieval failed",
  model_failed: "the model call failed",
  aborted: "the turn was aborted",
  no_context: "no documents were retrieved"
};

/** A typed failure. The message is fixed text per code; it does not contain the question, documents or model output. */
export class RetrievalChatEngineError extends Error {
  override readonly name = "RetrievalChatEngineError";
  /** What went wrong. */
  readonly code: RetrievalChatEngineErrorCode;

  constructor(code: RetrievalChatEngineErrorCode) {
    super(`retrieval chat engine: ${MESSAGES[code]}`);
    this.code = code;
  }
}

/** Options for {@link createRetrievalChatEngine}. Only own properties are read. */
export interface RetrievalChatEngineOptions {
  /** Retrieves documents for a query. */
  readonly retriever: Retriever;
  /** Model provider that rephrases follow-ups and answers. */
  readonly provider: ModelProvider;
  /** Model name sent in each request. @default the provider's id */
  readonly model?: string;
  /** @default "condense-plus-context" */
  readonly mode?: RetrievalChatMode;
  /** Where completed turns are kept. Without one, history is kept in this engine's memory. */
  readonly threadStore?: ThreadStore;
  /** The thread used when a call names none. @default "default" */
  readonly threadId?: string;
  /** Instructions placed before the question in the answer prompt. */
  readonly systemPrompt?: string;
  /** The most recent history messages used in prompts (and kept in memory): an integer from 0 to 1000. @default 20 */
  readonly maxHistoryMessages?: number;
  /** The most characters of retrieved text sent to the model; later documents are cut first. @default 32000 */
  readonly maxContextChars?: number;
  /** Cancels every turn of this engine. */
  readonly signal?: AbortSignal;
}

/** Per-call options. */
export interface RetrievalChatCallOptions {
  /** Thread for this call; defaults to the engine's `threadId`. */
  readonly threadId?: string;
  /** Cancels this turn, as well as the engine's own signal. */
  readonly signal?: AbortSignal;
}

/** One retrieved document shown as a source. */
export interface RetrievalChatSource {
  readonly id?: string;
  readonly pageContent: string;
  readonly metadata: Record<string, unknown>;
  /** The document's relevance score, when its `metadata.score` is a finite number. */
  readonly score?: number;
}

/** What one turn returns. */
export interface RetrievalChatTurn {
  /** The answer. */
  readonly answer: string;
  /** The documents the answer was written from, in retrieval order. */
  readonly sources: RetrievalChatSource[];
  /** The query retrieval ran with: the rephrased question, or the message itself. */
  readonly standaloneQuestion: string;
  /** Usage reported by the answer calls, summed (the rephrasing call is not included). */
  readonly usage: ModelUsage;
}

/** One event of {@link RetrievalChatEngine.streamChat}. */
export type RetrievalChatStreamEvent =
  | { readonly type: "sources"; readonly sources: RetrievalChatSource[] }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "done"; readonly answer: string; readonly standaloneQuestion: string; readonly usage: ModelUsage };

/** A chat engine over one retriever and one model. */
export interface RetrievalChatEngine {
  /** Run one turn. Rejects with a {@link RetrievalChatEngineError}. */
  chat(message: string, options?: RetrievalChatCallOptions): Promise<RetrievalChatTurn>;
  /**
   * Run one turn as events: `sources`, then `text`, then `done`. The answer is written whole before it is
   * shown, so `text` arrives as one event; the turn is stored before `done`.
   */
  streamChat(message: string, options?: RetrievalChatCallOptions): AsyncIterable<RetrievalChatStreamEvent>;
  /**
   * Forget a thread's history for this engine. A {@link ThreadStore} has no delete, so with one the stored
   * messages stay in the store, and this engine stops reading the store for that thread: later turns are still
   * appended to the store, and this engine keeps them in its own memory as the thread's history. Messages another
   * writer appends to the store after the reset are not read.
   */
  reset(threadId?: string): Promise<void>;
  /** The history this engine would use for a thread (at most `maxHistoryMessages`, and 16000 characters of text), oldest first. */
  history(threadId?: string): Promise<Message[]>;
}

const MAX_MESSAGE_CHARS = 100_000, MAX_ID_CHARS = 1024, MAX_HISTORY = 1000, MAX_CONTEXT_CHARS = 10_000_000;
const DEFAULT_HISTORY = 20, DEFAULT_CONTEXT_CHARS = 32_000, DEFAULT_THREAD = "default";
/** The most characters of history text sent in a prompt; older messages are dropped first. */
const MAX_HISTORY_CHARS = 16_000;

function invalid(): RetrievalChatEngineError { return new RetrievalChatEngineError("invalid_input"); }
function isAbort(signal: AbortSignal | undefined): boolean { return signal !== undefined && ownField(signal, "aborted") === true; }
function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  let text = "";
  for (const part of content) if (ownField(part, "type") === "text" && typeof ownField(part, "text") === "string") text += ownField(part, "text") as string;
  return text;
}
function sourceOf(document: RetrieverDocument): RetrievalChatSource {
  const metadata = ownField(document, "metadata"), score = metadata !== null && typeof metadata === "object" ? ownField(metadata, "score") : undefined;
  const id = ownField(document, "id");
  return { ...(typeof id === "string" ? { id } : {}), pageContent: document.pageContent, metadata: metadata as Record<string, unknown>,
    ...(typeof score === "number" && Number.isFinite(score) ? { score } : {}) };
}
function addUsage(into: Record<string, number>, usage: ModelUsage): ModelUsage {
  for (const [key, value] of Object.entries(usage)) if (typeof value === "number") into[key] = (into[key] ?? 0) + value;
  return into as ModelUsage;
}
/** The most recent `max` messages, never starting on an assistant reply. */
function recent(messages: readonly Message[], max: number): Message[] {
  const kept = max === 0 ? [] : messages.slice(Math.max(0, messages.length - max));
  while (kept[0]?.role === "assistant") kept.shift();
  return kept;
}
/** The newest messages whose text fits in `maxChars`, oldest first: the oldest one kept is cut to fit, and no assistant reply leads. */
function bounded(messages: readonly Message[], maxChars: number): Message[] {
  const kept: Message[] = [];
  let room = maxChars;
  for (let index = messages.length - 1; index >= 0 && room > 0; index--) {
    const message = messages[index]!, text = textOf(message.content);
    if (text.length <= room) { kept.unshift(message); room -= text.length; }
    else { kept.unshift({ ...message, content: textStart(text, room) }); room = 0; }
  }
  while (kept[0]?.role === "assistant") kept.shift();
  return kept;
}

/**
 * Build a chat engine. The engine answers from the retrieved documents alone; the history informs rephrasing
 * and the answer prompt, and only the question and answer text of a successful turn are stored (not sources).
 *
 * @example
 * ```ts
 * const engine = createRetrievalChatEngine({ retriever, provider, threadStore: new InMemoryThreadStore(), threadId: "docs" });
 * const turn = await engine.chat("How much is the Aurora?");
 * const followUp = await engine.chat("And the colour of the lens?"); // rephrased with the first turn
 * ```
 */
export function createRetrievalChatEngine(options: RetrievalChatEngineOptions): RetrievalChatEngine {
  const retriever = ownField(options, "retriever"), provider = ownField(options, "provider");
  if (retriever == null || provider == null || typeof ownField(retriever, "invoke") !== "function" || typeof ownField(provider, "generate") !== "function") {
    throw new TypeError("A retrieval chat engine requires a retriever with invoke and a provider with generate");
  }
  const model = ownField(options, "model"), mode = ownField(options, "mode") ?? "condense-plus-context";
  const threadStore = ownField(options, "threadStore"), defaultThread = ownField(options, "threadId") ?? DEFAULT_THREAD;
  const systemPrompt = ownField(options, "systemPrompt"), engineSignal = ownField(options, "signal");
  const maxHistory = ownField(options, "maxHistoryMessages") ?? DEFAULT_HISTORY, maxContext = ownField(options, "maxContextChars") ?? DEFAULT_CONTEXT_CHARS;
  if (model !== undefined && typeof model !== "string") throw new TypeError("model must be a string");
  if (mode !== "condense-plus-context" && mode !== "context") throw new TypeError('mode must be "condense-plus-context" or "context"');
  if (threadStore !== undefined && (typeof ownField(threadStore, "load") !== "function" || typeof ownField(threadStore, "append") !== "function")) throw new TypeError("threadStore must have load and append");
  if (typeof defaultThread !== "string" || defaultThread.length === 0 || defaultThread.length > MAX_ID_CHARS) throw new TypeError("threadId must be a nonempty string");
  if (systemPrompt !== undefined && (typeof systemPrompt !== "string" || systemPrompt.length > MAX_MESSAGE_CHARS)) throw new TypeError("systemPrompt must be a string");
  if (!Number.isInteger(maxHistory) || maxHistory < 0 || maxHistory > MAX_HISTORY) throw new RangeError(`maxHistoryMessages must be an integer from 0 to ${MAX_HISTORY}`);
  if (!Number.isInteger(maxContext) || maxContext < 1 || maxContext > MAX_CONTEXT_CHARS) throw new RangeError(`maxContextChars must be an integer from 1 to ${MAX_CONTEXT_CHARS}`);

  const memory = new Map<string, Message[]>();
  /** With a store: threads reset by this engine. Their history is kept in `memory`; turns still go to the store. */
  const detached = new Set<string>();
  const store = threadStore as ThreadStore | undefined;

  async function stored(thread: string): Promise<Message[]> {
    const all = store === undefined || detached.has(thread) ? memory.get(thread) ?? [] : await store.load(thread);
    if (!Array.isArray(all)) throw invalid();
    return all;
  }
  function threadOf(call: RetrievalChatCallOptions | undefined): string {
    const thread = call === undefined ? undefined : ownField(call, "threadId");
    if (thread === undefined) return defaultThread;
    if (typeof thread !== "string" || thread.length === 0 || thread.length > MAX_ID_CHARS) throw invalid();
    return thread;
  }

  async function turn(message: string, call: RetrievalChatCallOptions | undefined): Promise<RetrievalChatTurn> {
    if (typeof message !== "string" || message.trim().length === 0 || message.length > MAX_MESSAGE_CHARS) throw invalid();
    const thread = threadOf(call);
    const callSignal = call === undefined ? undefined : ownField(call, "signal");
    const signal = callSignal !== undefined && engineSignal !== undefined ? AbortSignal.any([callSignal, engineSignal]) : callSignal ?? engineSignal;
    const check = (): void => { if (isAbort(signal)) throw new RetrievalChatEngineError("aborted"); };
    check();
    const history = bounded(recent(await stored(thread).catch((error: unknown) => {
      if (error instanceof RetrievalChatEngineError) throw error;
      check(); throw new RetrievalChatEngineError("invalid_input");
    }), maxHistory), MAX_HISTORY_CHARS);
    check();
    let query = message;
    if (mode === "condense-plus-context" && history.length > 0) {
      try {
        query = await createHistoryAwareRetriever({ retriever: retriever as Retriever, provider: provider as ModelProvider,
          ...(model === undefined ? {} : { model }), ...(signal === undefined ? {} : { signal }) }).rephrase({ question: message, history });
      } catch { check(); throw new RetrievalChatEngineError("model_failed"); }
    }
    check();
    let documents: RetrieverDocument[];
    try { documents = await (retriever as Retriever).invoke(query); }
    catch { check(); throw new RetrievalChatEngineError("retrieval_failed"); }
    check();
    if (!Array.isArray(documents) || documents.some((document) => typeof ownField(document, "pageContent") !== "string")) throw new RetrievalChatEngineError("retrieval_failed");
    const sources = documents.map(sourceOf);
    // Later documents are cut first; the answer is written from what fits.
    let room = maxContext;
    const context: RetrieverDocument[] = [];
    for (const document of documents) {
      if (room <= 0) break;
      const content = textStart(document.pageContent, room);
      context.push({ ...(typeof ownField(document, "id") === "string" ? { id: document.id as string } : {}), pageContent: content, metadata: {} });
      room -= content.length;
    }
    const lines: string[] = [];
    if (systemPrompt !== undefined) lines.push(systemPrompt, "");
    if (history.length > 0) {
      lines.push("Conversation so far:");
      for (const earlier of history) lines.push(`${earlier.role}: ${textOf(earlier.content)}`);
      lines.push("");
    }
    lines.push(`Question: ${query}`);
    const prompt = lines.join("\n");
    let answer: string, usage: ModelUsage, calls: number;
    try {
      // The budget adds the prompt's length (a token is at least one character), so the system prompt, history and
      // question fit with room for document text. The total stays under synthesizeResponse's 10,000,000 limit.
      const result = await synthesizeResponse(prompt, context, { model: provider as ModelProvider,
        ...(model === undefined ? {} : { modelName: model }), maxInputTokens: Math.max(1000, Math.ceil(maxContext / 2) + 20_000) + prompt.length,
        ...(signal === undefined ? {} : { signal }) });
      answer = result.answer; usage = addUsage({}, result.usage); calls = result.calls;
    } catch { check(); throw new RetrievalChatEngineError("model_failed"); }
    check();
    // No document text means no answer call: reject rather than store an empty reply.
    if (calls === 0) throw new RetrievalChatEngineError("no_context");
    const added: Message[] = [{ role: "user", content: message }, { role: "assistant", content: answer }];
    try {
      if (store !== undefined) await store.append(thread, added);
      if (store === undefined || detached.has(thread)) memory.set(thread, maxHistory === 0 ? [] : [...(memory.get(thread) ?? []), ...added].slice(-maxHistory));
    } catch { throw new RetrievalChatEngineError("invalid_input"); }
    return { answer, sources, standaloneQuestion: query, usage };
  }

  return {
    chat: (message, call) => turn(message, call),
    async *streamChat(message, call) {
      const result = await turn(message, call);
      yield { type: "sources", sources: result.sources };
      yield { type: "text", text: result.answer };
      yield { type: "done", answer: result.answer, standaloneQuestion: result.standaloneQuestion, usage: result.usage };
    },
    reset(threadId) {
      return new Promise<void>((resolve) => {
        const thread = threadOf(threadId === undefined ? undefined : { threadId });
        memory.delete(thread);
        if (store !== undefined) detached.add(thread);
        resolve();
      });
    },
    async history(threadId) {
      const thread = threadOf(threadId === undefined ? undefined : { threadId });
      return bounded(recent(await stored(thread), maxHistory), MAX_HISTORY_CHARS);
    }
  };
}
import { textStart } from "./society-text-cut.js";
