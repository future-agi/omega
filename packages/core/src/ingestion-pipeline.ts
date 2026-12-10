/**
 * Document ingestion: ordered transformations over documents, a cache for each step's output, and indexing through
 * the record manager. The pipeline reuses {@link indexDocuments} and a {@link RecordManager} as its document store:
 * content hashes decide what is added, skipped or deleted.
 */
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import { createEncoderBackedStore, type ByteStore, type KeyValueStore } from "./kv-stores.js";
import { extractMetadata, type MetadataExtractor } from "./metadata-extractors.js";
import { ownField } from "./own-fields.js";
import { splitDocuments, type SplitDocumentsOptions } from "./text-splitters.js";
import type { ModelProvider } from "./types.js";
import { assertLosslessJson, indexDocuments, type RecordManager } from "./vector-indexing.js";
import type { Doc, VectorStore } from "./vector-store.js";

/**
 * Bounds the pipeline enforces; each is checked before work that could exceed it. The output of a run is bounded only
 * by documents times nodesPerDocument, and it is held in memory and indexed in one batch.
 */
export const INGESTION_PIPELINE_LIMITS = Object.freeze({ transformations: 32, documents: 100_000, nodesPerDocument: 10_000, configBytes: 16_384 });

/** Why an ingestion call failed. */
export type IngestionPipelineErrorCode =
  | "invalid_option" | "invalid_document" | "invalid_transform_output" | "transform_failed" | "cache_failed" | "aborted";

const MESSAGES: Readonly<Record<IngestionPipelineErrorCode, string>> = Object.freeze({
  invalid_option: "Invalid ingestion pipeline option.",
  invalid_document: "Invalid ingestion document.",
  invalid_transform_output: "A transformation returned invalid nodes.",
  transform_failed: "A transformation failed.",
  cache_failed: "The ingestion cache failed.",
  aborted: "The ingestion run was aborted."
});

/**
 * A failure of the ingestion pipeline. The message is fixed per code. `detail` names an option, `step` and `document`
 * are indexes; node text, metadata, names, configs and the provider's error are not attached. A boolean option that
 * is not `true` or `false` throws a `TypeError` instead.
 *
 * @example
 * ```ts
 * try {
 *   await pipeline.run(documents);
 * } catch (error) {
 *   if (error instanceof IngestionPipelineError && error.code === "transform_failed") console.error(error.step);
 * }
 * ```
 */
export class IngestionPipelineError extends Error {
  /** The failure class. */
  readonly code: IngestionPipelineErrorCode;
  /** The option that was refused, for `invalid_option` and a source id check. */
  readonly detail?: string;
  /** Index of the transformation that failed. */
  readonly step?: number;
  /** Index of the input document being processed. */
  readonly document?: number;

  /** Create an error whose message holds no input. */
  constructor(code: IngestionPipelineErrorCode, where: { detail?: string; step?: number; document?: number } = {}) {
    super(MESSAGES[code]);
    this.name = "IngestionPipelineError";
    this.code = code;
    if (where.detail !== undefined) this.detail = where.detail;
    if (where.step !== undefined) this.step = where.step;
    if (where.document !== undefined) this.document = where.document;
  }
}

/**
 * One step: nodes in, nodes out. `name` (1-64 of letters, digits and `_.:-`) and `config` (lossless JSON, at most
 * {@link INGESTION_PIPELINE_LIMITS}.configBytes) are part of the cache key, so a step that behaves differently needs
 * a different name or config.
 *
 * @example
 * ```ts
 * const upper: IngestionTransformation = {
 *   name: "upper",
 *   transform: (nodes) => nodes.map((node) => ({ ...node, pageContent: node.pageContent.toUpperCase() }))
 * };
 * ```
 */
export interface IngestionTransformation {
  /** Cache key part; 1-64 characters of `[A-Za-z0-9_.:-]`. */
  readonly name: string;
  /** Cache key part; lossless JSON. Defaults to `null`. */
  readonly config?: unknown;
  /** Maps the nodes of one document to its next nodes. Receives a copy; `signal` aborts the run. */
  transform(nodes: Doc[], call: { signal?: AbortSignal }): Doc[] | Promise<Doc[]>;
}

/**
 * Where a step's output is kept, by a key the pipeline derives from the step's input, name and config.
 *
 * @example
 * ```ts
 * const cache: IngestionCache = new InMemoryIngestionCache({ maxEntries: 500 });
 * ```
 */
export interface IngestionCache {
  /** The cached nodes, or `undefined` on a miss. */
  get(key: string): Promise<Doc[] | undefined>;
  /** Stores the nodes under the key. */
  put(key: string, nodes: Doc[]): Promise<void>;
}

/** How a run treats documents already indexed. */
export type IngestionStrategy = "upserts" | "duplicates_only" | "upserts_and_delete";

/**
 * Options for {@link createIngestionPipeline}. `vectorStore` and `recordManager` come together or not at all.
 *
 * @example
 * ```ts
 * const options: IngestionPipelineOptions = { transformations: [splitterTransformation({ chunkSize: 400 })], cache };
 * ```
 */
export interface IngestionPipelineOptions {
  /** One to 32 steps, run in order on each document. */
  readonly transformations: readonly IngestionTransformation[];
  /** Step cache; needs a `namespace` or a `recordManager`. */
  readonly cache?: IngestionCache;
  /** Cache key scope, 1-200 characters; defaults to the record manager's namespace. */
  readonly namespace?: string;
  /** Receives the output nodes; needs `recordManager`. */
  readonly vectorStore?: VectorStore;
  /** Remembers which nodes were indexed; needs `vectorStore`. */
  readonly recordManager?: RecordManager;
  /** `upserts` (default) replaces the nodes of a changed source, `duplicates_only` only skips known nodes, `upserts_and_delete` also deletes what the run no longer produced. Needs `recordManager`. */
  readonly strategy?: IngestionStrategy;
  /** Metadata key (default `"source"`) or function that names a node's source document. */
  readonly sourceIdKey?: string | ((doc: Doc) => string);
  /** Add nodes again even when already indexed; they count as updated. */
  readonly forceUpdate?: boolean;
  /** Aborts every run of this pipeline. An abort during indexing settles at once while writes already started may still finish, so let them settle before running again on the same record manager. */
  readonly signal?: AbortSignal;
}

/**
 * What one run produced. A changed document is `added` (its new nodes) and, with an upserting strategy, `deleted`
 * (its old nodes); `updated` counts only nodes re-added by `forceUpdate`. The index counts are 0 without a record
 * manager.
 *
 * @example
 * ```ts
 * const { added, skipped, cacheHits } = await pipeline.run(documents);
 * ```
 */
export interface IngestionRunResult {
  /** The output nodes of every document, in input order. */
  readonly nodes: Doc[];
  /** Nodes new to the index. */
  readonly added: number;
  /** Nodes re-added by `forceUpdate`. */
  readonly updated: number;
  /** Nodes already indexed. */
  readonly skipped: number;
  /** Nodes deleted from the index. */
  readonly deleted: number;
  /** Steps answered from the cache. */
  readonly cacheHits: number;
  /** Steps that ran their transformation. */
  readonly cacheMisses: number;
}

/**
 * A pipeline made by {@link createIngestionPipeline}.
 *
 * @example
 * ```ts
 * const result = await pipeline.run([{ pageContent: "text", metadata: { source: "a.md" } }]);
 * ```
 */
export interface IngestionPipeline {
  /** Runs the documents (1 to 100000) through the steps and, with a record manager, indexes the output. `call.signal` also aborts. */
  run(documents: Doc[], call?: { signal?: AbortSignal }): Promise<IngestionRunResult>;
}

const NAME_MAX = 64;
const NAMESPACE_MAX = 200;
const encoder = new TextEncoder();

const bad = (detail: string): IngestionPipelineError => new IngestionPipelineError("invalid_option", { detail });

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validName(name: unknown): name is string {
  if (typeof name !== "string" || name.length < 1 || name.length > NAME_MAX) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    const ok = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 46 || code === 58 || code === 45;
    if (!ok) return false;
  }
  return true;
}

/** A detached copy of a node when it is a valid node, else `undefined`. */
function toNode(value: unknown): Doc | undefined {
  try {
    if (!isObject(value)) return undefined;
    const pageContent = ownField(value, "pageContent");
    const metadata = ownField(value, "metadata");
    const id = ownField(value, "id");
    if (typeof pageContent !== "string" || !isObject(metadata) || (id !== undefined && typeof id !== "string")) return undefined;
    const copy = structuredClone({ pageContent, metadata, ...(id === undefined ? {} : { id }) }) as Doc;
    assertLosslessJson(copy.metadata);
    return copy;
  } catch {
    return undefined;
  }
}

function toNodes(value: unknown): Doc[] | undefined {
  if (!Array.isArray(value) || value.length > INGESTION_PIPELINE_LIMITS.nodesPerDocument) return undefined;
  const nodes: Doc[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return undefined;
    const node = toNode(value[index]);
    if (node === undefined) return undefined;
    nodes.push(node);
  }
  return nodes;
}

function cap(value: unknown, fallback: number, detail: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw bad(detail);
  return value;
}

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

/**
 * A cache in memory. It keeps copies, drops the least recently used entries once `maxEntries` or `maxBytes` (UTF-8
 * bytes of the JSON) is exceeded, and does not store an entry larger than `maxBytes`.
 *
 * @example
 * ```ts
 * const cache = new InMemoryIngestionCache({ maxEntries: 1000, maxBytes: 8 * 1024 * 1024 });
 * ```
 */
export class InMemoryIngestionCache implements IngestionCache {
  private readonly entries = new Map<string, { readonly nodes: Doc[]; readonly bytes: number }>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private bytes = 0;

  /** Defaults: 1000 entries, 64 MiB. A cap that is not a positive safe integer is `invalid_option`. */
  constructor(options: { readonly maxEntries?: number; readonly maxBytes?: number } = {}) {
    if (!isObject(options)) throw bad("options");
    this.maxEntries = cap(ownField(options, "maxEntries"), 1000, "maxEntries");
    this.maxBytes = cap(ownField(options, "maxBytes"), 64 * 1024 * 1024, "maxBytes");
  }

  /** The nodes under `key` (a copy), which become the most recently used. */
  async get(key: string): Promise<Doc[] | undefined> {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return structuredClone(entry.nodes);
  }

  /** Stores a copy, then evicts the oldest entries until both caps hold. */
  async put(key: string, nodes: Doc[]): Promise<void> {
    const copy = structuredClone(nodes);
    const bytes = jsonBytes(copy);
    const old = this.entries.get(key);
    if (old !== undefined) {
      this.bytes -= old.bytes;
      this.entries.delete(key);
    }
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { nodes: copy, bytes });
    this.bytes += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }
}

function encodeNodes(nodes: Doc[]): Uint8Array {
  return encoder.encode(JSON.stringify(nodes.map((node) => ({ pageContent: node.pageContent, metadata: node.metadata, ...(node.id === undefined ? {} : { id: node.id }) }))));
}

function decodeNodes(bytes: Uint8Array): Doc[] | undefined {
  try {
    return toNodes(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * A cache on a byte store (a {@link LocalFileStore} keeps it across restarts). Entries are JSON of each node's own
 * `pageContent`, `metadata` and `id`, stored as `<namespace>:<key>`. A stored value that is not valid nodes reads as a
 * miss. A write over `maxEntryBytes`, or at `maxEntries` stored entries, is skipped.
 *
 * @example
 * ```ts
 * const cache = ingestionCacheFromByteStore(new LocalFileStore({ rootPath: "./.omega/ingestion" }), { namespace: "docs" });
 * ```
 */
export function ingestionCacheFromByteStore(
  store: ByteStore,
  options: { readonly namespace?: string; readonly maxEntryBytes?: number; readonly maxEntries?: number } = {}
): IngestionCache {
  if (!isObject(options)) throw bad("options");
  const namespaceOption = ownField(options, "namespace");
  if (namespaceOption !== undefined && (typeof namespaceOption !== "string" || namespaceOption.length < 1 || namespaceOption.length > NAMESPACE_MAX)) throw bad("namespace");
  const namespace = namespaceOption ?? "ingestion";
  const maxEntryBytes = cap(ownField(options, "maxEntryBytes"), 4 * 1024 * 1024, "maxEntryBytes");
  const maxEntries = cap(ownField(options, "maxEntries"), 10_000, "maxEntries");
  const typed: KeyValueStore<Doc[] | undefined> = createEncoderBackedStore<Doc[] | undefined>({
    store,
    keyEncoder: (key) => `${namespace}:${key}`,
    serializer: (value) => encodeNodes(value ?? []),
    deserializer: (bytes) => decodeNodes(bytes)
  });
  let known: Set<string> | undefined;
  return {
    async get(key) {
      return (await typed.mget([key]))[0];
    },
    async put(key, nodes) {
      if (encodeNodes(nodes).byteLength > maxEntryBytes) return;
      if (known === undefined) {
        known = new Set<string>();
        // Raw prefix: the encoder-backed store lists every key for "" and would encode a prefix twice.
        for await (const stored of store.yieldKeys(`${namespace}:`)) known.add(stored);
      }
      const full = `${namespace}:${key}`;
      if (!known.has(full) && known.size >= maxEntries) return;
      await typed.mset([[key, nodes]]);
      known.add(full);
    }
  };
}

interface Step {
  readonly name: string;
  readonly config: unknown;
  readonly transform: IngestionTransformation["transform"];
}

function readStep(value: unknown): Step {
  if (!isObject(value)) throw bad("transformations");
  const name = ownField(value, "name");
  const transform = ownField(value, "transform");
  if (!validName(name) || typeof transform !== "function") throw bad("transformations");
  const config = ownField(value, "config") ?? null;
  try {
    assertLosslessJson(config);
    if (jsonBytes(config) > INGESTION_PIPELINE_LIMITS.configBytes) throw bad("transformations");
  } catch {
    throw bad("transformations");
  }
  return { name, config, transform: (nodes, call) => Reflect.apply(transform, value, [nodes, call]) as Doc[] | Promise<Doc[]> };
}

/** Settles `aborted` as soon as `signal` fires, and maps any other rejection with `onError`. */
function guarded<T>(work: () => T | Promise<T>, signal: AbortSignal, onError: (error: unknown) => IngestionPipelineError): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new IngestionPipelineError("aborted"));
      return;
    }
    const onAbort = (): void => reject(new IngestionPipelineError("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(work).then(resolve, (error: unknown) => reject(signal.aborted ? new IngestionPipelineError("aborted") : onError(error)))
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function sourceOf(node: Doc, sourceIdKey: string | ((doc: Doc) => string)): unknown {
  try {
    return typeof sourceIdKey === "function" ? sourceIdKey(structuredClone(node)) : Object.hasOwn(node.metadata, sourceIdKey) ? node.metadata[sourceIdKey] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Makes a pipeline. Each document goes through the steps on its own, so a changed document runs its steps again
 * and an unchanged one is served from the cache (a deviation from LlamaIndex, which keys a whole batch). With a
 * `recordManager` and `vectorStore`, all output nodes of a run, cache hits included, are indexed in one
 * {@link indexDocuments} call: the strategy picks the cleanup, and the vector store embeds. Options are read as own
 * data properties and checked here, so a bad option throws `invalid_option` (a `TypeError` for a non-boolean
 * `forceUpdate`) before any run.
 *
 * @example
 * ```ts
 * const pipeline = createIngestionPipeline({
 *   transformations: [splitterTransformation({ chunkSize: 400, chunkOverlap: 40 })],
 *   cache: new InMemoryIngestionCache(),
 *   vectorStore,
 *   recordManager
 * });
 * const { added, skipped } = await pipeline.run(documents);
 * ```
 */
export function createIngestionPipeline(options: IngestionPipelineOptions): IngestionPipeline {
  if (!isObject(options)) throw bad("options");
  const list = ownField(options, "transformations");
  if (!Array.isArray(list) || list.length < 1 || list.length > INGESTION_PIPELINE_LIMITS.transformations) throw bad("transformations");
  const steps: Step[] = [];
  for (let index = 0; index < list.length; index += 1) {
    if (!Object.hasOwn(list, index)) throw bad("transformations");
    steps.push(readStep(list[index]));
  }
  const cache = ownField(options, "cache") as IngestionCache | undefined;
  if (cache !== undefined && (!isObject(cache) || typeof ownField(cache, "get") !== "function" || typeof ownField(cache, "put") !== "function")) throw bad("cache");
  const vectorStore = ownField(options, "vectorStore") as VectorStore | undefined;
  const recordManager = ownField(options, "recordManager") as RecordManager | undefined;
  if ((vectorStore === undefined) !== (recordManager === undefined)) throw bad(vectorStore === undefined ? "vectorStore" : "recordManager");
  if (vectorStore !== undefined && !isObject(vectorStore)) throw bad("vectorStore");
  if (recordManager !== undefined && !isObject(recordManager)) throw bad("recordManager");
  const strategyOption = ownField(options, "strategy");
  if (strategyOption !== undefined && strategyOption !== "upserts" && strategyOption !== "duplicates_only" && strategyOption !== "upserts_and_delete") throw bad("strategy");
  if (strategyOption !== undefined && recordManager === undefined) throw bad("strategy");
  const strategy: IngestionStrategy = strategyOption ?? "upserts";
  const namespaceOption = ownField(options, "namespace");
  if (namespaceOption !== undefined && (typeof namespaceOption !== "string" || namespaceOption.length < 1 || namespaceOption.length > NAMESPACE_MAX)) throw bad("namespace");
  const managerNamespace: unknown = recordManager === undefined ? undefined : ownField(recordManager, "namespace");
  const namespace = namespaceOption ?? (typeof managerNamespace === "string" && managerNamespace.length >= 1 && managerNamespace.length <= NAMESPACE_MAX ? managerNamespace : undefined);
  if (cache !== undefined && namespace === undefined) throw bad("namespace");
  const sourceOption = ownField(options, "sourceIdKey");
  if (sourceOption !== undefined && !(typeof sourceOption === "string" && sourceOption.length > 0) && typeof sourceOption !== "function") throw bad("sourceIdKey");
  const sourceIdKey: string | ((doc: Doc) => string) = sourceOption ?? "source";
  const forceOption = ownField(options, "forceUpdate");
  if (forceOption !== undefined && typeof forceOption !== "boolean") throw new TypeError("createIngestionPipeline: forceUpdate must be true or false.");
  const signalOption = ownField(options, "signal");
  if (signalOption !== undefined && !(signalOption instanceof AbortSignal)) throw bad("signal");
  const cleanup = strategy === "upserts" ? "incremental" : strategy === "upserts_and_delete" ? "full" : null;

  return {
    async run(documents, call) {
      const callSignal = call === undefined ? undefined : ownField(call, "signal");
      if (callSignal !== undefined && !(callSignal instanceof AbortSignal)) throw bad("signal");
      const signals = [signalOption, callSignal].filter((item): item is AbortSignal => item !== undefined);
      const signal = signals.length === 0 ? new AbortController().signal : signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
      const stop = (): void => {
        if (signal.aborted) throw new IngestionPipelineError("aborted");
      };
      stop();
      if (!Array.isArray(documents) || documents.length < 1 || documents.length > INGESTION_PIPELINE_LIMITS.documents) throw new IngestionPipelineError("invalid_document");
      const inputs: Doc[] = [];
      for (let index = 0; index < documents.length; index += 1) {
        const node = Object.hasOwn(documents, index) ? toNode(documents[index]) : undefined;
        if (node === undefined) throw new IngestionPipelineError("invalid_document", { document: index });
        inputs.push(node);
      }
      if (recordManager !== undefined && strategy === "upserts" && typeof sourceIdKey === "string") {
        inputs.forEach((node, index) => {
          const source = sourceOf(node, sourceIdKey);
          if (typeof source !== "string" || source.length === 0) throw new IngestionPipelineError("invalid_document", { detail: "sourceIdKey", document: index });
        });
      }

      let cacheHits = 0;
      let cacheMisses = 0;
      const output: Doc[] = [];
      for (let document = 0; document < inputs.length; document += 1) {
        let nodes: Doc[] = [inputs[document]!];
        for (let step = 0; step < steps.length; step += 1) {
          stop();
          const { name, config, transform } = steps[step]!;
          let key: string | undefined;
          if (cache !== undefined) {
            key = sha256Hex(canonicalJson({ v: 1, namespace, name, config, nodes: nodes.map((node) => ({ pageContent: node.pageContent, metadata: node.metadata })) }));
            const cached = await guarded(() => cache.get(key!), signal, () => new IngestionPipelineError("cache_failed", { step, document }));
            const hit = cached === undefined ? undefined : toNodes(cached);
            if (hit !== undefined) {
              cacheHits += 1;
              nodes = hit;
              continue;
            }
            stop();
          }
          const produced = await guarded(() => transform(structuredClone(nodes), { signal }), signal, () => new IngestionPipelineError("transform_failed", { step, document }));
          const checked = toNodes(produced);
          if (checked === undefined) throw new IngestionPipelineError("invalid_transform_output", { step, document });
          cacheMisses += 1;
          if (cache !== undefined) {
            stop();
            await guarded(() => cache.put(key!, structuredClone(checked)), signal, () => new IngestionPipelineError("cache_failed", { step, document }));
          }
          nodes = checked;
        }
        output.push(...nodes);
      }

      if (recordManager === undefined || vectorStore === undefined) {
        return { nodes: output, added: 0, updated: 0, skipped: 0, deleted: 0, cacheHits, cacheMisses };
      }
      if (strategy === "upserts") {
        output.forEach((node, index) => {
          const source = sourceOf(node, sourceIdKey);
          if (typeof source !== "string" || source.length === 0) throw new IngestionPipelineError("invalid_document", { detail: "sourceIdKey", document: index });
        });
      }
      stop();
      const indexed = await guarded(() => indexDocuments(structuredClone(output), recordManager, vectorStore, {
        cleanup, sourceIdKey, batchSize: Math.max(1, output.length), ...(forceOption === undefined ? {} : { forceUpdate: forceOption })
      }), signal, (error) => error as IngestionPipelineError);
      return { nodes: output, added: indexed.numAdded, updated: indexed.numUpdated, skipped: indexed.numSkipped, deleted: indexed.numDeleted, cacheHits, cacheMisses };
    }
  };
}

/**
 * A step that splits each node with {@link splitDocuments}. The name defaults to `split-recursive` and the cache key
 * holds the splitter options, so changing them runs the step again. `lengthFunction` cannot be part of a key: write a
 * custom step with an explicit config instead (it is `invalid_option` here).
 *
 * @example
 * ```ts
 * const split = splitterTransformation({ chunkSize: 400, chunkOverlap: 40, addStartIndex: true });
 * ```
 */
export function splitterTransformation(options: SplitDocumentsOptions & { readonly name?: string }): IngestionTransformation {
  if (!isObject(options)) throw bad("options");
  if (ownField(options, "lengthFunction") !== undefined) throw bad("lengthFunction");
  const nameOption = ownField(options, "name");
  const name = nameOption ?? "split-recursive";
  if (!validName(name)) throw bad("name");
  for (const field of ["addStartIndex", "stripWhitespace", "isSeparatorRegex"] as const) {
    const flag = ownField(options, field);
    if (flag !== undefined && typeof flag !== "boolean") throw new TypeError(`splitterTransformation: ${field} must be true or false.`);
  }
  const config: Record<string, unknown> = {};
  for (const field of ["chunkSize", "chunkOverlap", "separators", "keepSeparator", "isSeparatorRegex", "stripWhitespace", "addStartIndex"] as const) {
    const value = ownField(options, field);
    if (value !== undefined) config[field] = value;
  }
  const splitOptions = config as unknown as SplitDocumentsOptions;
  try {
    splitDocuments([], splitOptions);
    assertLosslessJson(config);
  } catch {
    throw bad("options");
  }
  return { name, config, transform: (nodes) => splitDocuments(nodes, splitOptions).map((chunk) => ({ pageContent: chunk.pageContent, metadata: chunk.metadata })) };
}

/**
 * A step that adds model-extracted metadata with {@link extractMetadata}, run with `failFast` so a failed extraction
 * rejects and is not cached. The cache key holds the model id, each extractor's kind and keys, `concurrency`,
 * `overwrite` and `config`; settings of an extractor beyond kind and keys (prompt, count) are not keyed, so change
 * `config` when you change them.
 *
 * @example
 * ```ts
 * const enrich = metadataTransformation({ model, extractors: [titleExtractor()], config: { titles: 1 } });
 * ```
 */
export function metadataTransformation(options: {
  readonly model: ModelProvider;
  readonly modelId?: string;
  readonly extractors: readonly MetadataExtractor[];
  readonly concurrency?: number;
  readonly maxCalls?: number;
  readonly overwrite?: boolean;
  readonly config?: unknown;
}): IngestionTransformation {
  if (!isObject(options)) throw bad("options");
  const model = ownField(options, "model");
  if (!isObject(model)) throw bad("model");
  const modelIdOption = ownField(options, "modelId");
  const modelId = modelIdOption ?? ownField(model, "id");
  if (typeof modelId !== "string" || modelId.length === 0) throw bad("modelId");
  const extractors = ownField(options, "extractors");
  if (!Array.isArray(extractors) || extractors.length === 0) throw bad("extractors");
  const described = extractors.map((extractor: unknown) => {
    const kind = isObject(extractor) ? ownField(extractor, "kind") : undefined;
    const keys = isObject(extractor) ? ownField(extractor, "keys") : undefined;
    if (typeof kind !== "string" || !Array.isArray(keys)) throw bad("extractors");
    return { kind, keys: [...keys] as string[] };
  });
  const concurrency = ownField(options, "concurrency") ?? 2;
  if (typeof concurrency !== "number" || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw bad("concurrency");
  const maxCalls = ownField(options, "maxCalls");
  if (maxCalls !== undefined && (typeof maxCalls !== "number" || !Number.isSafeInteger(maxCalls) || maxCalls < 1)) throw bad("maxCalls");
  const overwrite = ownField(options, "overwrite") ?? false;
  if (typeof overwrite !== "boolean") throw new TypeError("metadataTransformation: overwrite must be true or false.");
  const config = { model: modelId, extractors: described, concurrency, overwrite, user: ownField(options, "config") ?? null };
  try {
    assertLosslessJson(config);
  } catch {
    throw bad("config");
  }
  return {
    name: "extract-metadata",
    config,
    async transform(nodes, call) {
      const result = await extractMetadata(nodes, {
        model: model as unknown as ModelProvider,
        ...(modelIdOption === undefined ? {} : { modelId: modelIdOption as string }),
        extractors: extractors as readonly MetadataExtractor[],
        concurrency: concurrency as number,
        ...(maxCalls === undefined ? {} : { maxCalls: maxCalls as number }),
        overwrite: overwrite as boolean,
        failFast: true,
        ...(call.signal === undefined ? {} : { signal: call.signal })
      });
      return result.docs;
    }
  };
}
