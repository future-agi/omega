import { canonicalJson } from "./canonical-json.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import {
  InMemoryWorkflowStore,
  type WorkflowNamespace,
  type WorkflowStore,
  type WorkflowStoreItem,
  type WorkflowStoreSearchOptions
} from "./workflow-store.js";

/** Exact workflow-store filters and pagination, optionally ranked by a nonblank semantic query. */
export interface SemanticWorkflowStoreSearchOptions extends WorkflowStoreSearchOptions {
  /** When set, results are ranked by semantic similarity to this text. */
  readonly query?: string;
}

/** A detached workflow record; only indexed query results carry a cosine score in [-1, 1]. */
export interface SemanticWorkflowStoreItem extends WorkflowStoreItem {
  /** Cosine similarity to the query, present only on indexed items when a query is given. */
  score?: number;
}

/** A WorkflowStore-compatible view with opt-in semantic search; all original types remain unchanged. */
export interface SemanticWorkflowStore extends WorkflowStore {
  /** Filters and pages like WorkflowStore.search; with a query, ranks by similarity first. */
  search(namespacePrefix: WorkflowNamespace, options?: SemanticWorkflowStoreSearchOptions): Promise<SemanticWorkflowStoreItem[]>;
}

/** Configuration captured when constructing a process-local semantic index. */
export interface SemanticWorkflowStoreOptions {
  /** Embedder for indexed documents and queries. */
  readonly embedder: Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
  /** Dot-separated own JSON paths. Omit for whole-value canonical JSON; [] disables document indexing. */
  readonly fields?: readonly string[];
}

// Data and options must not inherit fields. Unlike dependencies, they must not execute getters either.
function dataField(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) throw new TypeError("Semantic index fields must be own data properties");
  return descriptor.value;
}

function fieldPaths(value: unknown): string[][] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError("Semantic index fields must be an array of JSON paths");
  const length = dataField(value, "length") as number;
  const paths: string[][] = [];
  for (let index = 0; index < length; index++) {
    const path = dataField(value, String(index));
    if (typeof path !== "string" || path.split(".").some((part) => part.length === 0)) {
      throw new TypeError("Semantic index fields must contain non-empty dot-separated JSON paths");
    }
    paths.push(path.split("."));
  }
  return paths;
}

function indexedText(value: JsonObject, paths: readonly (readonly string[])[] | undefined): string {
  if (paths === undefined) return canonicalJson(value);
  const texts: string[] = [];
  for (const path of paths) {
    let selected: unknown = value;
    for (const part of path) {
      selected = selected !== null && typeof selected === "object" ? dataField(selected, part) : undefined;
    }
    if (selected === undefined) continue;
    const text = typeof selected === "string" ? selected : canonicalJson(selected as JsonValue);
    if (text.trim().length > 0) texts.push(text);
  }
  return texts.join("\n");
}

function pageInteger(value: unknown, fallback: number, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${label} must be a non-negative safe integer at most ${max}`);
  }
  return value;
}

// Reuse the owning store's JSON/namespace/key bounds and one-read data-descriptor snapshots rather
// than maintaining a second validator. put snapshots synchronously before this helper first awaits.
// This ephemeral one-record store never writes to the wrapped backend or retains user records.
async function snapshot(namespace: WorkflowNamespace, key: string, value: JsonObject): Promise<WorkflowStoreItem> {
  const validation = new InMemoryWorkflowStore();
  await validation.put(namespace, key, value);
  return (await validation.search([]))[0]!;
}

function identity(namespace: WorkflowNamespace, key: string): string {
  return canonicalJson([namespace, key]);
}

function unitVector(batch: unknown, dimensions: number): number[] {
  if (!Array.isArray(batch) || dataField(batch, "length") !== 1) {
    throw new TypeError("Embedding batch must contain exactly one vector");
  }
  const vector = dataField(batch, "0");
  if (!Array.isArray(vector) || dataField(vector, "length") !== dimensions) {
    throw new TypeError("Embedding vector must match embedder dimensions");
  }
  const values: number[] = [];
  let scale = 0;
  for (let index = 0; index < dimensions; index++) {
    const component = dataField(vector, String(index));
    if (typeof component !== "number" || !Number.isFinite(component)) {
      throw new TypeError("Embedding vector must contain finite own numeric components");
    }
    values.push(component);
    scale = Math.max(scale, Math.abs(component));
  }
  if (scale === 0) return values;
  // Scale first: even finite vectors can overflow a naive sum of squares or underflow to zero.
  let squares = 0;
  for (const component of values) squares += (component / scale) ** 2;
  const norm = Math.sqrt(squares);
  return values.map((component) => (component / scale) / norm);
}

function cosine(left: readonly number[], right: readonly number[]): number {
  let product = 0;
  for (let index = 0; index < left.length; index++) product += left[index]! * right[index]!;
  return Math.max(-1, Math.min(1, product));
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Decorates a store with a process-local, nonpersistent semantic index. Document strings from selected
 * paths are joined with newlines; other selected JSON values are canonicalized. Missing/blank selected
 * text and records predating this view remain filter-searchable, after scored records, without a score.
 * The default indexes the entire canonical JSON object (including {}). Only writes through this view
 * maintain the index; a backend value whose indexed text changed outside the view is treated as unindexed.
 *
 * Embeddings must be finite vectors of the declared positive integer dimensionality. Zero vectors
 * are accepted for documents and queries, with cosine score 0 whenever either vector is zero. Put
 * validates and detaches inputs, embeds before writing, then publishes the vector only on write success.
 * Same-identity mutations are serialized, including deletes; embedding failure leaves the backend intact.
 * Backend write/delete failures are assumed atomic, as required of the wrapped store.
 *
 * Query search scans all prefix/filter matches in backend pages of 1000, keeping the newest updatedAt
 * per namespace/key before ranking and pagination. Equal scores (and unindexed records) sort by newest
 * updatedAt, then ascending key, then namespace tuple encoding. Backend pagination is not a transactional
 * snapshot across concurrent external writes.
 * Without an own query, search delegates unchanged, including its original promise and arguments.
 */
export function withSemanticIndex(store: WorkflowStore, options: SemanticWorkflowStoreOptions): SemanticWorkflowStore {
  const embedder = dataField(options, "embedder") as SemanticWorkflowStoreOptions["embedder"];
  const dimensions = ownField(embedder, "dimensions");
  if (typeof dimensions !== "number" || !Number.isSafeInteger(dimensions) || dimensions <= 0) {
    throw new RangeError("Embedding dimensions must be a positive safe integer");
  }
  if (typeof ownField(embedder, "embedBatch") !== "function") throw new TypeError("embedder must supply embedBatch");
  const paths = fieldPaths(dataField(options, "fields"));
  const vectors = new Map<string, { text: string; vector: number[] }>();
  const mutations = new Map<string, Promise<void>>();
  const embed = async (text: string, kind: "document" | "query") =>
    unitVector(await ownField(embedder, "embedBatch")!.call(embedder, [text], kind), dimensions);

  function mutate(id: string, operation: () => Promise<void>): Promise<void> {
    const previous = mutations.get(id) ?? Promise.resolve();
    const pending = previous.then(operation, operation);
    mutations.set(id, pending);
    const release = () => { if (mutations.get(id) === pending) mutations.delete(id); };
    void pending.then(release, release);
    return pending;
  }

  async function ranked(prefix: WorkflowNamespace, search: SemanticWorkflowStoreSearchOptions, query: unknown): Promise<SemanticWorkflowStoreItem[]> {
    if (typeof query !== "string" || query.trim().length === 0) throw new TypeError("Semantic query must be a nonblank string");
    const limit = pageInteger(dataField(search, "limit"), 10, "limit", 1000);
    const offset = pageInteger(dataField(search, "offset"), 0, "offset");
    const filter = dataField(search, "filter");
    const checked = await snapshot(prefix, "query", (filter === undefined ? {} : filter) as JsonObject);
    const queryVector = await embed(query, "query");
    const candidates = new Map<string, WorkflowStoreItem>();
    for (let position = 0; ; position += 1000) {
      const page = await ownField(store, "search")!.call(store, checked.namespace, {
        ...(filter === undefined ? {} : { filter: checked.value }), limit: 1000, offset: position, refreshTtl: false
      });
      if (page.length > 1000) throw new RangeError("Workflow store search page exceeds 1000 items");
      for (const item of page) {
        const id = identity(item.namespace, item.key);
        const previous = candidates.get(id);
        if (previous === undefined || item.updatedAt > previous.updatedAt) candidates.set(id, item);
      }
      if (page.length < 1000) break;
    }
    const results: SemanticWorkflowStoreItem[] = [];
    for (const [id, item] of candidates) {
      const indexed = vectors.get(id);
      results.push(indexed !== undefined && indexed.text === indexedText(item.value, paths)
        ? { ...item, score: cosine(indexed.vector, queryVector) } : { ...item });
    }
    results.sort((left, right) => {
      const leftScore = dataField(left, "score"), rightScore = dataField(right, "score");
      if (leftScore !== undefined || rightScore !== undefined) {
        if (leftScore === undefined) return 1;
        if (rightScore === undefined) return -1;
        if (leftScore !== rightScore) return (rightScore as number) - (leftScore as number);
      }
      return compareText(right.updatedAt, left.updatedAt) || compareText(left.key, right.key)
        || compareText(canonicalJson(left.namespace), canonicalJson(right.namespace));
    });
    const page = results.slice(offset, offset + limit);
    // The scan above reads without refreshing, so only the returned page restarts its lifetime: when the call asks for it, or by the store's default.
    const refreshTtl = dataField(search, "refreshTtl") as boolean | undefined;
    if (refreshTtl !== false) {
      for (const item of page) {
        await (refreshTtl === undefined ? ownField(store, "get")!.call(store, item.namespace, item.key)
          : ownField(store, "get")!.call(store, item.namespace, item.key, { refreshTtl }));
      }
    }
    return page;
  }

  return {
    async put(namespace, key, value, putOptions) {
      const checked = await snapshot(namespace, key, value);
      const id = identity(checked.namespace, checked.key);
      return mutate(id, async () => {
        const text = indexedText(checked.value, paths);
        const vector = text.length === 0 ? undefined : await embed(text, "document");
        await ownField(store, "put")!.call(store, checked.namespace, checked.key, checked.value, putOptions);
        if (vector === undefined) vectors.delete(id);
        else vectors.set(id, { text, vector });
      });
    },
    get(namespace, key, getOptions) { return ownField(store, "get")!.call(store, namespace, key, getOptions); },
    async delete(namespace, key) {
      const checked = await snapshot(namespace, key, {});
      const id = identity(checked.namespace, checked.key);
      return mutate(id, async () => {
        await ownField(store, "delete")!.call(store, checked.namespace, checked.key);
        vectors.delete(id);
      });
    },
    search(prefix, searchOptions) {
      let query: unknown;
      try { query = searchOptions === undefined ? undefined : dataField(searchOptions, "query"); }
      catch (error) { return Promise.reject(error); }
      return query === undefined
        ? ownField(store, "search")!.call(store, prefix, searchOptions)
        : ranked(prefix, searchOptions!, query);
    },
    listNamespaces(namespaceOptions) { return ownField(store, "listNamespaces")!.call(store, namespaceOptions); }
  };
}
