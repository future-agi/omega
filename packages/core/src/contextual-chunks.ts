import { ownField, setOwn } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { ModelProvider, ModelRequest } from "./types.js";
import type { Doc } from "./vector-store.js";
import type { RetrieverDocument } from "./bm25-retriever.js";
import type { TextSplitterDocument } from "./text-splitters.js";

/**
 * The fixed prompt of {@link contextualizeChunks}, after Anthropic's published Contextual Retrieval prompt.
 * `{document}` is replaced by the whole document and `{chunk}` by the chunk. The document comes first, so a
 * provider that caches a shared request prefix can reuse it across the chunks of one document; the order is
 * the only caching aid, because the request-level cache hints mark the last message, not the document part.
 * The prompt is sent as one user message. A custom `template` must contain both placeholders.
 */
export const CONTEXTUAL_CHUNK_TEMPLATE = "<document>\n{document}\n</document>\n" +
  "Here is the chunk we want to situate within the whole document\n<chunk>\n{chunk}\n</chunk>\n" +
  "Please give a short succinct context to situate this chunk within the overall document for the purposes of improving " +
  "search retrieval of the chunk. Answer only with the succinct context and nothing else.";

/** The longest header {@link addChunkHeaders} writes, in UTF-16 code units; a longer one is cut. */
export const CHUNK_HEADER_MAX_CHARS = 300;

const DEFAULT_MAX_CONTEXT_CHARS = 600;
const DEFAULT_MAX_DOCUMENT_CHARS = 100_000;
const DEFAULT_CONCURRENCY = 4;
const SECTION_KEYS = Object.freeze(["h1", "h2", "h3", "h4", "h5", "h6"]);

/** Why {@link contextualizeChunks} failed. */
export type ContextualChunkErrorCode = "model_failed" | "empty_output" | "oversized_document" | "max_calls" | "invalid_input";

/**
 * A failure of {@link contextualizeChunks}. The message and fields hold only the code and the call counts, never
 * document, chunk or prompt text, and the provider's error is not attached as `cause`.
 */
export class ContextualChunkError extends Error {
  /** The failure class. */
  readonly code: ContextualChunkErrorCode;
  /** Model calls started before the run stopped. */
  readonly calls: number;

  /** Create a payload-free error. */
  constructor(code: ContextualChunkErrorCode, calls: number) {
    super(`contextual chunks: failed (${code}) after ${calls} model call(s)`);
    this.name = "ContextualChunkError";
    this.code = code;
    this.calls = calls;
  }
}

/** A chunk made elsewhere, tagged with the document it came from. Only own fields are read. */
export interface ContextualChunkInput {
  /** Optional stable identity, kept on the output. */
  id?: string;
  /** Index of the source document in the `documents` option. */
  documentIndex: number;
  /** The chunk text. */
  pageContent: string;
  /** Structured-cloneable attributes, copied to the output. */
  metadata?: Record<string, unknown>;
}

/** A chunk with its situating context. Assignable to {@link Doc} and {@link RetrieverDocument}. */
export interface ContextualChunk {
  /** The input chunk's id, when it had one. */
  id?: string;
  /** What to index: context, a blank line and the chunk in `"prepend"` mode; the chunk alone in `"metadata"` mode. */
  pageContent: string;
  /** A copy of the chunk's metadata, plus the context under `metadataKey` (and `contextSkipped` for a skipped chunk). */
  metadata: Record<string, unknown>;
  /** The model's context, trimmed and capped; empty for a skipped chunk. */
  context: string;
  /** The chunk text as it was given. */
  originalContent: string;
}

/** Options for {@link contextualizeChunks}. All fields must be own data properties. */
export interface ContextualizeChunksOptions {
  /** Model that writes the contexts. */
  provider: ModelProvider;
  /** The source documents. Their text is sent whole with each chunk (see `oversizedDocument`). */
  documents: readonly TextSplitterDocument[];
  /** Splits one document into chunks, for example a `splitDocuments` wrapper. Give this or `chunks`, not both. */
  splitter?: (document: TextSplitterDocument) => readonly TextSplitterDocument[] | Promise<readonly TextSplitterDocument[]>;
  /** Chunks already made, each naming its source by `documentIndex`. Give this or `splitter`, not both. */
  chunks?: readonly ContextualChunkInput[];
  /** Prompt with `{document}` and `{chunk}`. Defaults to {@link CONTEXTUAL_CHUNK_TEMPLATE}. */
  template?: string;
  /** Most model calls, a positive safe integer. Defaults to the number of chunks. Checked before the first call. */
  maxCalls?: number;
  /** Longest context kept, a positive safe integer. Defaults to 600. */
  maxContextChars?: number;
  /** Longest document sent whole, a positive safe integer. Defaults to 100000. */
  maxDocumentChars?: number;
  /**
   * What to do with a document longer than `maxDocumentChars`. `"error"` (the default) rejects with
   * `oversized_document` before any call; `"truncate"` sends a window of that length around the chunk; `"skip"`
   * returns that document's chunks without context, marked `metadata.contextSkipped = true`.
   */
  oversizedDocument?: "error" | "truncate" | "skip";
  /** Calls in flight at once, a positive integer. Defaults to 4. */
  concurrency?: number;
  /** Cancels the run: no call starts after it aborts, and the promise rejects with the signal's reason. */
  signal?: AbortSignal;
  /** Metadata key that holds the context. Defaults to `"context"`. */
  metadataKey?: string;
  /** `"prepend"` (the default) writes context and chunk into `pageContent`; `"metadata"` leaves `pageContent` alone. */
  mode?: "prepend" | "metadata";
}

interface Prepared {
  readonly documentIndex: number;
  readonly id: string | undefined;
  readonly text: string;
  readonly metadata: Record<string, unknown>;
}

/** `text.slice(from, to)` that never leaves half of a surrogate pair at either end. */
function cutWhole(text: string, from: number, to: number): string {
  let start = from;
  let end = Math.min(to, text.length);
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) start += 1;
  if (end < text.length && end > start && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, Math.max(start, end));
}
function isHighSurrogate(code: number): boolean { return code >= 0xd800 && code <= 0xdbff; }
function isLowSurrogate(code: number): boolean { return code >= 0xdc00 && code <= 0xdfff; }

/** Holes in an array are refused with a typed error, before any model call. */
function refuseHoles(values: readonly unknown[]): void {
  for (let index = 0; index < values.length; index += 1) if (!Object.hasOwn(values, index)) throw new ContextualChunkError("invalid_input", 0);
}

function invalid(name: string, expected: string): never {
  throw new TypeError(`contextualizeChunks: ${name} must be ${expected}`);
}

function isPlainObject(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) invalid(name, "a positive safe integer");
  return value;
}

function cloneMetadata(metadata: unknown, name: string): Record<string, unknown> {
  if (metadata === undefined) return {};
  if (!isPlainObject(metadata)) invalid(name, "an object");
  return structuredClone({ ...(metadata as Record<string, unknown>) });
}

/** Replace each `{document}` and `{chunk}` of the template in one pass, so inserted text is never rescanned. */
function fill(template: string, document: string, chunk: string): string {
  let out = "";
  let from = 0;
  for (let index = 0; index < template.length;) {
    if (template.startsWith("{document}", index)) {
      out += template.slice(from, index) + document;
      index += "{document}".length;
      from = index;
    } else if (template.startsWith("{chunk}", index)) {
      out += template.slice(from, index) + chunk;
      index += "{chunk}".length;
      from = index;
    } else {
      index += 1;
    }
  }
  return out + template.slice(from);
}

function replyText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (ownField(part, "type") === "text" && typeof ownField(part, "text") === "string" ? ownField(part, "text") as string : "")).join("");
}

/** A window of `max` characters around the chunk; anchored at the chunk start when the chunk is longer. */
function windowAround(document: string, chunk: Prepared, max: number): string {
  const startIndex = ownField(chunk.metadata, "startIndex");
  let at = typeof startIndex === "number" && Number.isSafeInteger(startIndex) && startIndex >= 0 ? startIndex : document.indexOf(chunk.text);
  if (at < 0) at = 0;
  const start = chunk.text.length >= max ? at : at - Math.floor((max - chunk.text.length) / 2);
  const clamped = Math.max(0, Math.min(start, document.length - max));
  return cutWhole(document, clamped, clamped + max);
}

/**
 * Situate each chunk in its document with one short model-written context (Anthropic's Contextual Retrieval),
 * so the chunk embeds and matches keywords with the context it lost when it was split. Feed the result to
 * both indexes unchanged:
 *
 * @example
 * ```ts
 * const chunks = await contextualizeChunks({ provider, documents, splitter: (doc) => splitDocuments([doc], { chunkSize: 800 }) });
 * await vectorStore.addDocuments(chunks); // contextual embeddings
 * const bm25 = createBM25Retriever(chunks); // contextual BM25
 * ```
 *
 * It makes one `generate` call per chunk, in input order across at most `concurrency` at a time, and returns
 * the chunks in input order. Inputs are not changed and metadata is copied with `structuredClone`. Cost is one
 * call per chunk, each carrying the document; the document comes first in the prompt so a provider that caches
 * request prefixes can reuse it. The first failure stops the run: a model error rejects with
 * {@link ContextualChunkError} `model_failed`, blank output with `empty_output`, a document over
 * `maxDocumentChars` (with the default `oversizedDocument: "error"`) with `oversized_document`, and more chunks
 * than `maxCalls` with `max_calls`, the last two before any call. Cancellation rejects with the signal's reason.
 * Invalid options reject with a `TypeError`.
 */
export async function contextualizeChunks(input: ContextualizeChunksOptions): Promise<ContextualChunk[]> {
  if (!isPlainObject(input)) invalid("options", "an object");
  const provider = ownField(input, "provider");
  const generate = isPlainObject(provider) ? (provider as ModelProvider).generate : undefined;
  if (typeof generate !== "function") invalid("provider", "a model provider with generate");
  const documentsInput = ownField(input, "documents");
  if (!Array.isArray(documentsInput)) invalid("documents", "an array");
  refuseHoles(documentsInput);
  const documents = documentsInput.map((doc, index) => {
    const text = ownField(doc, "pageContent");
    if (!isPlainObject(doc) || typeof text !== "string") invalid(`documents[${index}].pageContent`, "a string");
    return text;
  });
  const documentValues = documentsInput as readonly TextSplitterDocument[];
  const splitter = ownField(input, "splitter");
  const suppliedChunks = ownField(input, "chunks");
  if ((splitter === undefined) === (suppliedChunks === undefined)) invalid("splitter or chunks", "given exactly one");
  const template = ownField(input, "template") ?? CONTEXTUAL_CHUNK_TEMPLATE;
  if (typeof template !== "string" || !template.includes("{document}") || !template.includes("{chunk}")) {
    invalid("template", "a string containing {document} and {chunk}");
  }
  const maxContextChars = positiveInteger(ownField(input, "maxContextChars"), DEFAULT_MAX_CONTEXT_CHARS, "maxContextChars");
  const maxDocumentChars = positiveInteger(ownField(input, "maxDocumentChars"), DEFAULT_MAX_DOCUMENT_CHARS, "maxDocumentChars");
  const concurrency = positiveInteger(ownField(input, "concurrency"), DEFAULT_CONCURRENCY, "concurrency");
  const oversized = ownField(input, "oversizedDocument") ?? "error";
  if (oversized !== "error" && oversized !== "truncate" && oversized !== "skip") invalid("oversizedDocument", "error, truncate or skip");
  const mode = ownField(input, "mode") ?? "prepend";
  if (mode !== "prepend" && mode !== "metadata") invalid("mode", "prepend or metadata");
  const metadataKey = ownField(input, "metadataKey") ?? "context";
  if (typeof metadataKey !== "string" || metadataKey.length === 0 || metadataKey === "__proto__") invalid("metadataKey", "a non-empty string other than __proto__");
  const maxCallsInput = ownField(input, "maxCalls");
  const maxCallsGiven = maxCallsInput === undefined ? undefined : positiveInteger(maxCallsInput, 1, "maxCalls");
  const signal = ownField(input, "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal", "an AbortSignal");
  signal?.throwIfAborted();

  const prepared: Prepared[] = [];
  if (splitter !== undefined) {
    if (typeof splitter !== "function") invalid("splitter", "a function");
    for (let documentIndex = 0; documentIndex < documentValues.length; documentIndex++) {
      const split = await (splitter as (document: TextSplitterDocument) => unknown)({
        pageContent: documents[documentIndex]!,
        metadata: cloneMetadata(ownField(documentValues[documentIndex], "metadata"), `documents[${documentIndex}].metadata`)
      });
      signal?.throwIfAborted();
      if (!Array.isArray(split)) invalid("splitter result", "an array");
      for (const piece of split) {
        const text = ownField(piece, "pageContent");
        if (typeof text !== "string") invalid("splitter result pageContent", "a string");
        prepared.push({ documentIndex, id: undefined, text, metadata: cloneMetadata(ownField(piece, "metadata"), "splitter result metadata") });
      }
    }
  } else {
    if (!Array.isArray(suppliedChunks)) invalid("chunks", "an array");
    refuseHoles(suppliedChunks);
    suppliedChunks.forEach((chunk, index) => {
      const documentIndex = ownField(chunk, "documentIndex");
      const text = ownField(chunk, "pageContent");
      const id = ownField(chunk, "id");
      if (typeof documentIndex !== "number" || !Number.isInteger(documentIndex) || documentIndex < 0 || documentIndex >= documents.length) {
        invalid(`chunks[${index}].documentIndex`, "an index into documents");
      }
      if (typeof text !== "string") invalid(`chunks[${index}].pageContent`, "a string");
      if (id !== undefined && typeof id !== "string") invalid(`chunks[${index}].id`, "a string");
      prepared.push({ documentIndex, id, text, metadata: cloneMetadata(ownField(chunk, "metadata"), `chunks[${index}].metadata`) });
    });
  }

  const isSkipped = (chunk: Prepared): boolean => oversized === "skip" && documents[chunk.documentIndex]!.length > maxDocumentChars;
  if (oversized === "error" && prepared.some((chunk) => documents[chunk.documentIndex]!.length > maxDocumentChars)) {
    throw new ContextualChunkError("oversized_document", 0);
  }
  const jobs = prepared.map((chunk, index) => ({ chunk, index })).filter((job) => !isSkipped(job.chunk));
  const maxCalls = maxCallsGiven ?? Math.max(1, prepared.length);
  if (jobs.length > maxCalls) throw new ContextualChunkError("max_calls", 0);

  const contexts: string[] = prepared.map(() => "");
  const internal = new AbortController();
  const stop = signal === undefined ? internal.signal : AbortSignal.any([signal, internal.signal]);
  let calls = 0;
  let next = 0;
  let fatal: ContextualChunkError | undefined;
  const fail = (code: ContextualChunkErrorCode): void => {
    fatal ??= new ContextualChunkError(code, calls);
    internal.abort(fatal);
  };

  const run = async (job: { chunk: Prepared; index: number }): Promise<void> => {
    if (stop.aborted) return;
    calls += 1;
    const document = documents[job.chunk.documentIndex]!;
    const shown = document.length > maxDocumentChars ? windowAround(document, job.chunk, maxDocumentChars) : document;
    const request: ModelRequest = {
      agent: { id: "omega-contextual-chunks", name: "Contextual chunks", instructions: "", model: (provider as ModelProvider).id },
      messages: [{ role: "user", content: fill(template, shown, job.chunk.text) }],
      tools: [],
      modalities: ["text"],
      signal: stop
    };
    let text: string;
    try {
      const work = new Promise<unknown>((resolve) => { resolve(Reflect.apply(generate, provider, [request])); });
      const response = await promiseWithAbort(work, stop, () => new Error("Contextual chunking aborted"));
      if (stop.aborted) return;
      text = replyText(ownField(response, "content"));
    } catch {
      if (!stop.aborted) fail("model_failed");
      return;
    }
    const trimmed = text.trim();
    const context = cutWhole(trimmed, 0, maxContextChars).trim();
    if (context.length === 0) {
      fail("empty_output");
      return;
    }
    contexts[job.index] = context;
  };

  const worker = async (): Promise<void> => {
    while (!stop.aborted && next < jobs.length) await run(jobs[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  signal?.throwIfAborted();
  if (fatal !== undefined) throw fatal;

  return prepared.map((chunk, index): ContextualChunk => {
    const skipped = isSkipped(chunk);
    const context = contexts[index]!;
    const metadata = chunk.metadata;
    if (skipped) setOwn(metadata, "contextSkipped", true);
    else setOwn(metadata, metadataKey, context);
    return {
      ...(chunk.id === undefined ? {} : { id: chunk.id }),
      pageContent: mode === "prepend" && !skipped ? `${context}\n\n${chunk.text}` : chunk.text,
      metadata,
      context,
      originalContent: chunk.text
    };
  });
}

/** Options for {@link addChunkHeaders}. All fields must be own data properties. */
export interface AddChunkHeadersOptions {
  /** Builds the header from a chunk. Defaults to the title, source and section path of its metadata. */
  header?: (chunk: Doc) => string;
  /** Text between header and chunk. Defaults to a blank line. */
  separator?: string;
  /** Metadata keys of the section path, outermost first, as a header splitter wrote them. Defaults to `h1` to `h6`. */
  sectionKeys?: readonly string[];
}

/**
 * Prepend a deterministic header to each chunk, with no model call (LangChain's contextual chunk headers). The
 * default header is `Document: <title>` (the `title` metadata, else `source`) and, when the chunk has any,
 * `Section: <h1> > <h2> ...` from the `sectionKeys` metadata. It is cut to {@link CHUNK_HEADER_MAX_CHARS}, and
 * kept in `metadata.chunkHeader`. Returns new chunks; the inputs are not changed and metadata is copied with
 * `structuredClone`. A chunk whose header is empty is returned with its text unchanged.
 */
export function addChunkHeaders<T extends Doc | RetrieverDocument>(chunks: readonly T[], options?: AddChunkHeadersOptions): Array<T & { metadata: Record<string, unknown> }> {
  if (!Array.isArray(chunks)) invalid("chunks", "an array");
  refuseHoles(chunks);
  const custom = options === undefined ? undefined : ownField(options, "header");
  if (custom !== undefined && typeof custom !== "function") invalid("header", "a function");
  const separator = (options === undefined ? undefined : ownField(options, "separator")) ?? "\n\n";
  if (typeof separator !== "string") invalid("separator", "a string");
  const keysInput = options === undefined ? undefined : ownField(options, "sectionKeys");
  if (keysInput !== undefined && (!Array.isArray(keysInput) || keysInput.some((key) => typeof key !== "string"))) invalid("sectionKeys", "an array of strings");
  const sectionKeys: readonly string[] = (keysInput as readonly string[] | undefined) ?? SECTION_KEYS;
  return chunks.map((chunk) => {
    const pageContent = ownField(chunk, "pageContent");
    if (typeof pageContent !== "string") invalid("chunk.pageContent", "a string");
    const metadata = cloneMetadata(ownField(chunk, "metadata"), "chunk.metadata");
    const text = (key: string): string => {
      const value = ownField(metadata, key);
      return typeof value === "string" ? value.trim() : "";
    };
    let header: string;
    if (custom !== undefined) {
      const made = (custom as (chunk: Doc) => unknown)({ ...(chunk as Doc), pageContent, metadata: structuredClone(metadata) });
      header = made === undefined || made === null ? "" : String(made);
    } else {
      const lines: string[] = [];
      const title = text("title") || text("source");
      if (title) lines.push(`Document: ${title}`);
      const path = sectionKeys.map(text).filter((part) => part.length > 0);
      if (path.length > 0) lines.push(`Section: ${path.join(" > ")}`);
      header = lines.join("\n");
    }
    header = cutWhole(header, 0, CHUNK_HEADER_MAX_CHARS);
    if (header.length > 0) setOwn(metadata, "chunkHeader", header);
    return { ...chunk, pageContent: header.length > 0 ? `${header}${separator}${pageContent}` : pageContent, metadata };
  });
}
