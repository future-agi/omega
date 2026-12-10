/**
 * Model-backed document compressors for the contextual compression retriever: an extractor that keeps only
 * the query-relevant parts of each document (LangChain's `LLMChainExtractor`) and a yes/no filter that keeps
 * whole documents (`LLMChainFilter`). Both are {@link DocumentCompressor}s, so they plug into
 * `createContextualCompressionRetriever` and `createCompressorPipeline`.
 *
 * Each compressor makes one tool-free, read-only model call per document and sends the model only the query
 * and that document's `pageContent`: never its id or metadata. Nothing is written, sent, deleted or run, so no
 * approval gate applies. Errors are payload-free: a {@link LlmCompressionError} holds a code, the compressor,
 * the document index and the call count, never the query, a document, the model's reply or the provider's
 * message. Model output is capped before it is parsed, and parsed with character loops, never a pattern.
 */

import type { DocumentCompressor, RetrieverDocument } from "./compression-retriever.js";
import { untilAborted } from "./native-provider-support.js";
import { ownCopy, ownField, splitLiteral } from "./own-fields.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/** The reply that tells the extractor a document holds nothing relevant. */
export const LLM_NO_OUTPUT = "NO_OUTPUT";

/**
 * The extractor's default prompt. `{question}` is replaced with the query and `{context}` with the document's
 * text, each appearing exactly once.
 */
export const LLM_EXTRACTOR_PROMPT =
  "Given the question and the context below, extract the parts of the context that help answer the question. " +
  "Copy them word for word, one per line, and add nothing. If no part of the context is relevant, reply exactly " +
  `${LLM_NO_OUTPUT}.\n\nQuestion: {question}\n\nContext:\n{context}`;

/**
 * The filter's default prompt. `{question}` is replaced with the query and `{context}` with the document's
 * text, each appearing exactly once.
 */
export const LLM_FILTER_PROMPT =
  "Is the context below relevant to the question? Reply with exactly one word: YES or NO.\n\n" +
  "Question: {question}\n\nContext:\n{context}";

/** Which compressor raised a {@link LlmCompressionError}. */
export type LlmCompressorKind = "extractor" | "filter";

/**
 * Why a compression failed: an option was refused (`invalid_option`, at construction), the query or a document
 * is over its cap (`too_large`), the provider threw (`model_failed`), a reply was unusable (`invalid_output`),
 * or the signal or the provider cancelled (`aborted`).
 */
export type LlmCompressionErrorCode = "invalid_option" | "too_large" | "model_failed" | "invalid_output" | "aborted";

const MESSAGES: Record<LlmCompressionErrorCode, string> = {
  invalid_option: "an option is invalid",
  too_large: "the query or a document is over its size cap",
  model_failed: "the model call failed",
  invalid_output: "the model reply was not usable",
  aborted: "the call was cancelled"
};

/**
 * A failed compression. The message is fixed per code; the error never holds the query, document text, the
 * model's reply or the provider's message, and the provider's error is not attached as `cause`.
 */
export class LlmCompressionError extends Error {
  /** What failed. */
  readonly code: LlmCompressionErrorCode;
  /** The compressor that failed. */
  readonly compressor: LlmCompressorKind;
  /** The zero-based index of the document the failure belongs to, when it belongs to one. */
  readonly index: number | undefined;
  /** Model calls started before the failure. */
  readonly calls: number;

  /** Create a payload-free error from fixed fields only. */
  constructor(code: LlmCompressionErrorCode, compressor: LlmCompressorKind, calls: number, index?: number) {
    super(`LLM ${compressor} compressor: ${MESSAGES[code]}.`);
    this.name = "LlmCompressionError";
    this.code = code;
    this.compressor = compressor;
    this.index = index;
    this.calls = calls;
  }
}

/** Options shared by both compressors. Options are read as own properties only. */
export interface LlmCompressorOptions {
  /** The provider asked once per document. Its `generate` is called with no tools. */
  readonly provider: ModelProvider;
  /** The model placed on each request. Default: the provider's id. */
  readonly model?: string;
  /**
   * The prompt. It must contain `{question}` and `{context}` exactly once each. Placeholders are filled in one
   * pass over the template text only, so a `{context}` inside the query is sent as written.
   */
  readonly template?: string;
  /** Model calls running at once, 1 to 16. Default 4. */
  readonly concurrency?: number;
  /** The most documents one `compress` call accepts, 1 to 500. Default 50. */
  readonly maxDocuments?: number;
  /** The most characters one document's `pageContent` may hold, 1 to 200,000. Default 20,000. */
  readonly maxDocumentChars?: number;
  /** The most characters the query may hold, 1 to 20,000. Default 4,000. */
  readonly maxQueryChars?: number;
  /** Cancels the compression: no call starts after it aborts, and the call rejects with code `aborted`. */
  readonly signal?: AbortSignal;
}

/** Options for {@link createLlmChainExtractor}. */
export interface LlmChainExtractorOptions extends LlmCompressorOptions {
  /**
   * Keep only the reply's lines that appear word for word in the document (default `true`). A reply with no such
   * line drops the document. `false` keeps the trimmed reply as written. Any other value throws a `TypeError`.
   */
  readonly verbatimOnly?: boolean;
}

/** Options for {@link createLlmChainFilter}. */
export type LlmChainFilterOptions = LlmCompressorOptions;

/** The most characters of a model reply that is read; a longer reply fails with `invalid_output`. */
const MAX_OUTPUT_CHARS = 64_000;

const SYSTEM_INSTRUCTIONS = "You compress retrieved documents for a question. Follow the user's instructions exactly.";

// The helpers below are copies of the private helpers in rerankers.ts (`field`, `items`, `copies`, `responseText`,
// `isProviderAbort`), which this module may not import: own-property reads, dense arrays and document shells.
function field(value: unknown, key: PropertyKey): unknown {
  return value != null && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function items<T>(array: readonly T[]): T[] {
  if (!Array.isArray(array)) throw new TypeError("Expected an array");
  const result: T[] = [];
  for (let i = 0; i < array.length; ++i) {
    if (!Object.hasOwn(array, i)) throw new TypeError("Expected a dense array");
    result.push(ownField(array, i) as T);
  }
  return result;
}

function copies(input: RetrieverDocument[]): RetrieverDocument[] {
  return items(input).map((doc) => {
    const copy = ownCopy(doc);
    const standard = <K extends keyof RetrieverDocument>(key: K) => Object.hasOwn(copy, key) ? copy[key] : field(doc, key);
    const id = standard("id"), pageContent = standard("pageContent"), metadata = standard("metadata");
    if (typeof pageContent !== "string" || (id !== undefined && typeof id !== "string")) throw new TypeError("Invalid compression document");
    if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) throw new TypeError("Invalid document metadata");
    return { ...copy, ...(id === undefined ? {} : { id }), pageContent, metadata: { ...ownCopy(metadata) } };
  });
}

function responseText(response: ModelResponse): string {
  const content = field(response, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw new TypeError("Expected model text");
  return items(content).map((part) => {
    const text = field(part, "text");
    if (field(part, "type") !== "text" || typeof text !== "string") throw new TypeError("Expected model text");
    return text;
  }).join("");
}

function isProviderAbort(error: unknown): boolean {
  try {
    return error != null && (ownField(error, "name") === "AbortError" || ownField(error, "code") === "ABORT_ERR");
  } catch {
    // Error metadata supplied by the provider may itself be unreadable.
    return false;
  }
}

interface Settings {
  readonly provider: ModelProvider;
  readonly generate: (request: ModelRequest) => Promise<ModelResponse> | ModelResponse;
  readonly model: string;
  /** The template split around its single `{question}` and its single `{context}`, in template order. */
  readonly parts: readonly [string, string, string];
  readonly questionFirst: boolean;
  readonly concurrency: number;
  readonly maxDocuments: number;
  readonly maxDocumentChars: number;
  readonly maxQueryChars: number;
  readonly signal: AbortSignal | undefined;
}

function intOption(options: object, key: string, fallback: number, min: number, max: number, fail: () => Error): number {
  const value = Object.hasOwn(options, key) ? ownField(options, key) : undefined;
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw fail();
  return value;
}

function readSettings(options: LlmCompressorOptions, kind: LlmCompressorKind, defaultTemplate: string): Settings {
  const fail = (): LlmCompressionError => new LlmCompressionError("invalid_option", kind, 0);
  if (typeof options !== "object" || options === null) throw fail();
  const provider = field(options, "provider") as ModelProvider | undefined;
  if (typeof provider !== "object" || provider === null) throw fail();
  const generate = ownField(provider, "generate"), providerId = ownField(provider, "id");
  const modelOption = field(options, "model");
  const model = modelOption === undefined ? providerId : modelOption;
  if (typeof generate !== "function" || typeof model !== "string" || model === "") throw fail();
  const templateOption = field(options, "template");
  const template = templateOption === undefined ? defaultTemplate : templateOption;
  if (typeof template !== "string") throw fail();
  const byQuestion = splitLiteral(template, "{question}");
  if (byQuestion.length !== 2) throw fail();
  const before = splitLiteral(byQuestion[0]!, "{context}"), after = splitLiteral(byQuestion[1]!, "{context}");
  if (before.length + after.length !== 3) throw fail();
  const questionFirst = before.length === 1;
  // `parts` are the three template segments in order; the question sits at one seam and the context at the other.
  const parts: [string, string, string] = questionFirst
    ? [before[0]!, after[0]!, after[1]!]
    : [before[0]!, before[1]!, after[0]!];
  const signal = field(options, "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw fail();
  const verbatim = kind === "extractor" && Object.hasOwn(options, "verbatimOnly") ? ownField(options, "verbatimOnly") : undefined;
  if (verbatim !== undefined && typeof verbatim !== "boolean") throw new TypeError("createLlmChainExtractor: verbatimOnly must be true or false.");
  return {
    provider,
    generate: generate as Settings["generate"],
    model,
    parts,
    questionFirst,
    concurrency: intOption(options, "concurrency", 4, 1, 16, fail),
    maxDocuments: intOption(options, "maxDocuments", 50, 1, 500, fail),
    maxDocumentChars: intOption(options, "maxDocumentChars", 20_000, 1, 200_000, fail),
    maxQueryChars: intOption(options, "maxQueryChars", 4_000, 1, 20_000, fail),
    signal: signal as AbortSignal | undefined
  };
}

/** Fills the template in one pass over its own text: the query and the document are inserted, never re-scanned. */
function fill(settings: Settings, query: string, context: string): string {
  const [a, b, c] = settings.parts;
  return settings.questionFirst ? `${a}${query}${b}${context}${c}` : `${a}${context}${b}${query}${c}`;
}

/**
 * Runs `handle` for each document with at most `concurrency` calls at once. The first failure starts no new
 * call, aborts the calls still running and rejects without waiting for them.
 */
async function compressAll<T>(
  settings: Settings,
  kind: LlmCompressorKind,
  input: RetrieverDocument[],
  query: string,
  handle: (reply: string, doc: RetrieverDocument, index: number, calls: number) => T
): Promise<T[]> {
  if (typeof query !== "string") throw new TypeError("Expected a query string");
  // The caps are checked before any document is read or copied, so an over-cap list costs no copying work.
  if (query.length > settings.maxQueryChars || (Array.isArray(input) && input.length > settings.maxDocuments)) throw new LlmCompressionError("too_large", kind, 0);
  const docs = copies(input);
  for (let i = 0; i < docs.length; i++) {
    if (docs[i]!.pageContent.length > settings.maxDocumentChars) throw new LlmCompressionError("too_large", kind, 0, i);
  }
  // An internal controller linked to the caller's signal: the first failure aborts it, which cancels the calls
  // still running (each request carries its signal) and settles their waits at once.
  const outer = settings.signal;
  const outerAborted = (): boolean => outer?.aborted === true;
  const controller = new AbortController();
  const signal = controller.signal;
  const onOuterAbort = (): void => controller.abort();
  if (outerAborted()) controller.abort();
  else outer?.addEventListener("abort", onOuterAbort, { once: true });
  const results = new Array<T>(docs.length);
  let next = 0;
  let calls = 0;
  let failed: LlmCompressionError | undefined;
  const fail = (error: LlmCompressionError): void => {
    failed ??= error;
    controller.abort();
  };
  const worker = async (): Promise<void> => {
    while (failed === undefined && next < docs.length) {
      const index = next++;
      if (signal.aborted) {
        fail(new LlmCompressionError("aborted", kind, calls, index));
        return;
      }
      const doc = docs[index]!;
      const request: ModelRequest = {
        agent: { id: `llm-${kind}`, name: `LLM ${kind}`, model: settings.model, instructions: SYSTEM_INSTRUCTIONS },
        tools: [],
        modalities: ["text"],
        messages: [{ role: "system", content: SYSTEM_INSTRUCTIONS }, { role: "user", content: fill(settings, query, doc.pageContent) }],
        signal
      };
      calls += 1;
      let reply: string;
      try {
        const response = await untilAborted(Promise.resolve().then(() => Reflect.apply(settings.generate, settings.provider, [request]) as ModelResponse), signal);
        try {
          reply = responseText(response);
        } catch {
          fail(new LlmCompressionError("invalid_output", kind, calls, index));
          return;
        }
      } catch (error) {
        const cancelled = outerAborted() || isProviderAbort(error);
        fail(new LlmCompressionError(cancelled ? "aborted" : "model_failed", kind, calls, index));
        return;
      }
      if (failed !== undefined) return;
      if (reply.length > MAX_OUTPUT_CHARS) {
        fail(new LlmCompressionError("invalid_output", kind, calls, index));
        return;
      }
      try {
        results[index] = handle(reply, doc, index, calls);
      } catch (error) {
        fail(error instanceof LlmCompressionError ? error : new LlmCompressionError("invalid_output", kind, calls, index));
        return;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(settings.concurrency, docs.length) }, worker));
  } finally {
    outer?.removeEventListener("abort", onOuterAbort);
  }
  if (failed !== undefined) {
    throw failed;
  }
  return results;
}

/** A letter, for deciding where the word `yes` or `no` ends. */
function isLetter(ch: string): boolean {
  const c = ch.charCodeAt(0);
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) return true;
  return c > 127 && ch.toLowerCase() !== ch.toUpperCase();
}

/** `true` for `yes`, `false` for `no`, `undefined` for anything else: the whole reply, or its first word, after trimming and lower-casing. */
function parseYesNo(reply: string): boolean | undefined {
  const text = reply.trim().toLowerCase();
  for (const [word, value] of [["yes", true], ["no", false]] as const) {
    if (text === word) return value;
    if (text.startsWith(word) && !isLetter(text.charAt(word.length))) return value;
  }
  return undefined;
}

/**
 * Create a compressor that asks the model, once per document, for the parts of the document that answer the
 * query. The reply `NO_OUTPUT` or an empty reply drops the document; otherwise the output is a copy with the
 * same `id` and copied `metadata` whose `pageContent` is the extracted text. With `verbatimOnly` (the default)
 * only reply lines found word for word in the document are kept. Calls run at most `concurrency` at a time and
 * the output keeps the input order. Throws {@link LlmCompressionError} with code `invalid_option` for a bad option,
 * and a `TypeError` when `verbatimOnly` is not `true` or `false`.
 */
export function createLlmChainExtractor(options: LlmChainExtractorOptions): DocumentCompressor {
  const settings = readSettings(options, "extractor", LLM_EXTRACTOR_PROMPT);
  const verbatimOption: unknown = Object.hasOwn(options, "verbatimOnly") ? ownField(options, "verbatimOnly") : undefined;
  const verbatimOnly = verbatimOption === undefined ? true : verbatimOption === true;
  return {
    async compress(input, query) {
      const results = await compressAll<RetrieverDocument | undefined>(settings, "extractor", input, query, (reply, doc) => {
        const trimmed = reply.trim();
        if (trimmed === "" || trimmed === LLM_NO_OUTPUT) return undefined;
        let text = trimmed;
        if (verbatimOnly) {
          const kept: string[] = [];
          for (const line of splitLiteral(reply, "\n")) {
            const piece = line.trim();
            if (piece !== "" && doc.pageContent.includes(piece)) kept.push(piece);
          }
          if (kept.length === 0) return undefined;
          text = kept.join("\n");
        }
        return { ...(doc.id === undefined ? {} : { id: doc.id }), pageContent: text, metadata: { ...doc.metadata } };
      });
      return results.filter((doc): doc is RetrieverDocument => doc !== undefined);
    }
  };
}

/**
 * Create a compressor that asks the model, once per document, whether the document is relevant to the query,
 * and keeps the documents it answers YES for, unchanged and in input order. The reply must be `yes` or `no`
 * (any case, optionally followed by punctuation or more words after a non-letter); anything else fails with
 * code `invalid_output`. Throws {@link LlmCompressionError} with code `invalid_option` for a bad option.
 */
export function createLlmChainFilter(options: LlmChainFilterOptions): DocumentCompressor {
  const settings = readSettings(options, "filter", LLM_FILTER_PROMPT);
  return {
    async compress(input, query) {
      const results = await compressAll<RetrieverDocument | undefined>(settings, "filter", input, query, (reply, doc, index, calls) => {
        const answer = parseYesNo(reply);
        if (answer === undefined) throw new LlmCompressionError("invalid_output", "filter", calls, index);
        return answer ? doc : undefined;
      });
      return results.filter((doc): doc is RetrieverDocument => doc !== undefined);
    }
  };
}
