import { createId } from "./id.js";
import { InMemoryVectorStore, type Doc, type VectorStore } from "./vector-store.js";
import { traceInvoke } from "./retriever-tracing.js";

/** Positional document storage. Missing mget entries are undefined or null; methods must be own properties. */
export interface MultiVectorDocStore {
  /** Returns stored documents for ids, in order. */
  mget(ids: string[]): Promise<(Doc | undefined | null)[]>;
  /** Stores or replaces documents by id. */
  mset(entries: [string, Doc][]): Promise<void>;
  /** Removes documents by id. */
  mdelete(ids: string[]): Promise<void>;
}

/** Options snapshotted at creation; vector and document store method receivers are retained. */
export interface MultiVectorRetrieverOptions {
  /** Vector store that indexes the views (summaries, questions, chunks). */
  vectorStore: VectorStore;
  /** Document store; defaults to an in-memory store that copies values. */
  docStore?: MultiVectorDocStore;
  /** Own metadata field linking a view to its stored document. Defaults to "docId". */
  idKey?: string;
  /** How views are searched; defaults to similarity. */
  searchType?: "similarity" | "mmr";
  /** Maximum unique stored documents. Defaults to four; zero disables searches. */
  k?: number;
  /** Initial view window (MMR candidate pool), not a hard cap. Zero disables searches. */
  fetchK?: number;
}

/** Store full documents separately from the summary, question or chunk views used for retrieval. */
export interface MultiVectorRetriever {
  /** Store documents without embedding them; explicit ids override document ids, otherwise ids are generated. */
  addDocuments(docs: Doc[], options?: { ids?: string[] }): Promise<string[]>;
  /** Append views with generated ids, ignoring view ids and overriding metadata[idKey]. Parents may be absent. */
  addVectors(docId: string, views: Doc[]): Promise<string[]>;
  /** Delete full documents and all views added by this retriever for those ids; unknown ids are harmless. */
  deleteDocuments(ids: string[]): Promise<void>;
  /** Return at most k detached full documents in first-hit order, skipping missing parents. */
  invoke(query: string): Promise<Doc[]>;
}

function object(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function items(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return Array.from({ length: value.length }, (_, index) => {
    if (!Object.hasOwn(value, index)) throw new TypeError(`${label} must not have holes`);
    return own(value, String(index));
  });
}

function id(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("ids must be nonempty strings");
  return value;
}

function count(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a nonnegative safe integer`);
  }
  return value;
}

// Inspect only the structured clone: getters have already been evaluated, and user prototypes removed.
function assertNoSharedMemory(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) {
    throw new TypeError("document.metadata must not contain shared backing memory");
  }
  if (ArrayBuffer.isView(value) || (typeof WebAssembly !== "undefined" && value instanceof WebAssembly.Memory)) {
    assertNoSharedMemory(value.buffer, seen);
  } else if (value instanceof Map) {
    for (const [key, entry] of value) {
      assertNoSharedMemory(key, seen);
      assertNoSharedMemory(entry, seen);
    }
  } else if (value instanceof Set) {
    for (const entry of value) assertNoSharedMemory(entry, seen);
  } else {
    for (const key of Reflect.ownKeys(value)) assertNoSharedMemory((value as Record<PropertyKey, unknown>)[key], seen);
  }
}

function copyDoc(value: unknown, effectiveId?: string): Doc {
  object(value, "document");
  const pageContent = own(value, "pageContent");
  const metadata = own(value, "metadata");
  if (typeof pageContent !== "string") throw new TypeError("document.pageContent must be a string");
  object(metadata, "document.metadata");
  const documentId = effectiveId === undefined ? own(value, "id") : effectiveId;
  const snapshot = structuredClone(documentId === undefined
    ? { pageContent, metadata }
    : { id: id(documentId), pageContent, metadata });
  assertNoSharedMemory(snapshot.metadata);
  return snapshot;
}

// Only this known class prototype is approved. Never walk arbitrary caller prototype chains or
// invoke inherited getters. Other class-based stores can expose own forwarding methods as adapters.
const nativePrototype = InMemoryVectorStore.prototype;
const nativeMethods = new Map<string, unknown>(
  ["addDocuments", "delete", "similaritySearch", "maxMarginalRelevanceSearch"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(nativePrototype, key)?.value as unknown])
);

function capture<T>(receiver: object, key: string, allowNative = false): T {
  const method = Object.hasOwn(receiver, key)
    ? own(receiver, key)
    : allowNative && Object.getPrototypeOf(receiver) === nativePrototype ? nativeMethods.get(key) : undefined;
  if (typeof method !== "function") throw new TypeError(`store.${key} must be an own function (or an approved InMemoryVectorStore method)`);
  return method as T;
}

function memoryDocStore(): MultiVectorDocStore {
  const entries = new Map<string, Doc>();
  return {
    async mget(ids) { return ids.map((key) => { const value = entries.get(key); return value === undefined ? undefined : copyDoc(value); }); },
    async mset(pairs) { for (const [key, value] of pairs) entries.set(key, copyDoc(value)); },
    async mdelete(ids) { for (const key of ids) entries.delete(key); }
  };
}

/**
 * Create a process-local multi-vector retriever. For example, store a full document with
 * `await retriever.addDocuments([full], { ids: ["article"] })`, then index its summaries with
 * `await retriever.addVectors("article", summaries)` and retrieve full documents via `invoke`.
 *
 * Full-document upserts retain existing views; duplicate document ids use the last content.
 * View ids are always freshly generated, so caller view ids cannot overwrite another parent's
 * views. Tracking belongs to this retriever instance, not a persistent index: deletion cannot
 * remove views written externally or by a different instance. Custom vector stores must honor
 * options.ids and return those ids in input order. Writes are serialized in call order; a failed
 * write does not poison the queue. Store operations must be atomic individually; transactions
 * across the two stores are not provided. Failed deletes retain tracking so they can be retried.
 *
 * Searches start with max(k, fetchK), defaulting fetchK to k for similarity or max(20, k) for
 * MMR. If too few existing unique parents are found, the window doubles until k is filled or
 * the store returns fewer views than requested. MMR uses the window for both k and fetchK,
 * recomputing first-hit order when the candidate pool grows. Thus fetchK is an initial pool,
 * not a hard ceiling; zero explicitly disables retrieval. Stores must honor requested counts
 * and signal exhaustion with a shorter array. Growing a window can require multiple queries.
 *
 * All caller data fields must be own properties. Custom stores must expose own methods; a
 * class store can use an object of own forwarding methods. The native InMemoryVectorStore's
 * known prototype methods are also supported, without consulting arbitrary inherited members.
 * Methods are captured once and invoked with Reflect.apply and their original receivers.
 * Documents are copied at every boundary, including custom docStore reads and writes, using
 * structuredClone; shared backing memory (including shared WebAssembly.Memory) is rejected.
 * View metadata must clone to an ordinary record so its parent link survives further copies;
 * built-in containers such as Map and Date are supported as nested values, not as view metadata.
 */
export function createMultiVectorRetriever(options: MultiVectorRetrieverOptions): MultiVectorRetriever {
  object(options, "options");
  const vectorStore = own(options, "vectorStore");
  object(vectorStore, "vectorStore");
  const storeValue = own(options, "docStore");
  const docStore = storeValue === undefined ? memoryDocStore() : storeValue;
  object(docStore, "docStore");
  const keyValue = own(options, "idKey");
  const idKey = keyValue === undefined ? "docId" : id(keyValue);
  const kValue = own(options, "k");
  const k = count(kValue === undefined ? 4 : kValue, "k");
  const typeValue = own(options, "searchType");
  const searchType = typeValue === undefined ? "similarity" : typeValue;
  if (searchType !== "similarity" && searchType !== "mmr") throw new TypeError("searchType must be similarity or mmr");
  const fetchValue = own(options, "fetchK");
  const fetchK = count(fetchValue === undefined ? (searchType === "mmr" ? Math.max(20, k) : k) : fetchValue, "fetchK");
  const add = capture<VectorStore["addDocuments"]>(vectorStore, "addDocuments", true);
  const remove = capture<VectorStore["delete"]>(vectorStore, "delete", true);
  const search = searchType === "similarity" ? capture<VectorStore["similaritySearch"]>(vectorStore, "similaritySearch", true) : undefined;
  const mmr = searchType === "mmr" ? capture<VectorStore["maxMarginalRelevanceSearch"]>(vectorStore, "maxMarginalRelevanceSearch", true) : undefined;
  const mget = capture<MultiVectorDocStore["mget"]>(docStore, "mget");
  const mset = capture<MultiVectorDocStore["mset"]>(docStore, "mset");
  const mdelete = capture<MultiVectorDocStore["mdelete"]>(docStore, "mdelete");
  const viewIds = new Map<string, Set<string>>();
  let pending: Promise<unknown> = Promise.resolve();
  function write<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => undefined);
    return result;
  }

  return traceInvoke({
    async addDocuments(docs, addOptions = {}) {
      object(addOptions, "options");
      const inputs = items(docs, "docs");
      const supplied = own(addOptions, "ids");
      const explicit = supplied === undefined ? undefined : items(supplied, "ids").map(id);
      if (explicit !== undefined && explicit.length !== inputs.length) throw new TypeError("ids must match document count");
      const snapshots = inputs.map((input, index) => {
        object(input, "document");
        const given = explicit === undefined ? own(input, "id") : explicit[index];
        return copyDoc(input, given === undefined ? createId("doc") : id(given));
      });
      const ids = snapshots.map((value) => value.id!);
      return write(async () => {
        if (snapshots.length > 0) await Reflect.apply(mset, docStore, [snapshots.map((value): [string, Doc] => [value.id!, copyDoc(value)])]);
        return [...ids];
      });
    },

    async addVectors(docId, views) {
      const parent = id(docId);
      const snapshots = items(views, "views").map((view) => {
        const snapshot = copyDoc(view, createId("view"));
        // Built-in containers lose custom properties during structuredClone, including the parent link.
        if (Object.getPrototypeOf(snapshot.metadata) !== Object.prototype) throw new TypeError("view metadata must be a record");
        Object.defineProperty(snapshot.metadata, idKey, { value: parent, enumerable: true, writable: true, configurable: true });
        return snapshot;
      });
      const ids = snapshots.map((value) => value.id!);
      return write(async () => {
        if (snapshots.length === 0) return [];
        const returned: unknown = await Reflect.apply(add, vectorStore, [snapshots.map((value) => copyDoc(value)), { ids: [...ids] }]);
        // Track the requested ids even if a custom store violates its return-value contract, so
        // a subsequent deletion can still clean up any correctly keyed writes it performed.
        const tracked = viewIds.get(parent) ?? new Set<string>();
        for (const key of ids) tracked.add(key);
        viewIds.set(parent, tracked);
        const actual = items(returned, "view ids").map(id);
        if (actual.length !== ids.length || actual.some((key, index) => key !== ids[index])) {
          throw new TypeError("vectorStore.addDocuments must honor and return supplied ids");
        }
        return [...ids];
      });
    },

    async deleteDocuments(ids) {
      const parents = [...new Set(items(ids, "ids").map(id))];
      return write(async () => {
        if (parents.length === 0) return;
        const views = parents.flatMap((parent) => [...(viewIds.get(parent) ?? [])]);
        if (views.length > 0) await Reflect.apply(remove, vectorStore, [[...views]]);
        await Reflect.apply(mdelete, docStore, [[...parents]]);
        for (const parent of parents) viewIds.delete(parent);
      });
    },

    async invoke(query) {
      if (typeof query !== "string") throw new TypeError("query must be a string");
      if (k === 0 || fetchK === 0) return [];
      // Include writes already requested when invocation began, without blocking later writes.
      await pending;
      let window = Math.max(k, fetchK);
      while (true) {
        const found: unknown = search === undefined
          ? await Reflect.apply(mmr!, vectorStore, [query, { k: window, fetchK: window }])
          : await Reflect.apply(search, vectorStore, [query, window]);
        const views = items(found, "search results");
        if (views.length > window) throw new TypeError("vectorStore search must honor requested count");
        const parents = new Set<string>();
        for (const view of views) {
          const snapshot = copyDoc(view);
          const parent = own(snapshot.metadata, idKey);
          if (typeof parent === "string" && parent.length > 0) parents.add(parent);
        }
        const keys = [...parents];
        const results: Doc[] = [];
        if (keys.length > 0) {
          const stored = items(await Reflect.apply(mget, docStore, [[...keys]]), "docStore results");
          if (stored.length !== keys.length) throw new TypeError("docStore.mget must return one slot per id");
          for (const value of stored) {
            if (value !== undefined && value !== null) results.push(copyDoc(value));
            if (results.length === k) break;
          }
        }
        if (results.length === k || views.length < window || window === Number.MAX_SAFE_INTEGER) return results;
        window = Math.min(Number.MAX_SAFE_INTEGER, window * 2);
      }
    }
  }, "multi_vector", { k });
}
