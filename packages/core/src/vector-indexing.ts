import { canonicalJson, sha256Hex } from "./canonical-json.js";
import type { Doc, VectorStore } from "./vector-store.js";

/** Timestamped (content hash, source group) memberships scoped to one logical vector collection. */
/** Identifies the vector collection these records describe. */
export interface RecordManager {
  readonly namespace: string;
  /**
   * Upsert each (key, group) pair at now(), retaining other groups and their timestamps.
   * Repeated keys with different groups preserve every membership; null is a regular group.
   * Reject a clock below timeAtLeast.
   */
  update(keys: string[], options: { groupIds: (string | null)[]; timeAtLeast?: number }): Promise<void>;
  /** Return one existence flag per key in input order; true while any membership remains. */
  exists(keys: string[]): Promise<boolean[]>;
  /**
   * Return unique keys with any membership matching BOTH optional group and strictly-before filters.
   * With allMemberships=true, return only keys whose EVERY membership matches both filters:
   * deleting those memberships leaves the hash unreferenced. Empty groupIds matches nothing.
   */
  listKeys(options: { before?: number; groupIds?: (string | null)[]; allMemberships?: boolean }): Promise<string[]>;
  /**
   * Remove only memberships matching BOTH optional filters; omit options to remove all memberships.
   * A key exists until its final membership is removed. Missing keys are no-ops.
   */
  deleteKeys(keys: string[], options?: { before?: number; groupIds?: (string | null)[] }): Promise<void>;
  /** Return a finite timestamp in the same units as update/listKeys. */
  now(): Promise<number>;
}

/** Cleanup and batching policy for a single document-indexing run. */
export interface IndexDocumentsOptions {
  /**
   * null (default) retains stale hashes; incremental cleans each batch's sources after that batch; scoped_full cleans
   * only the sources the run saw, once after the last batch; full cleans the whole collection after the last batch.
   */
  cleanup?: null | "incremental" | "scoped_full" | "full";
  /** Own metadata field or callback on a disposable document snapshot; required for incremental and scoped_full cleanup. */
  sourceIdKey?: string | ((doc: Doc) => string);
  /** Positive safe integer; defaults to 100 unique documents. */
  batchSize?: number;
  /** Positive safe integer; how many stale hashes one vector-store delete and one record delete cover. Defaults to 1000. */
  cleanupBatchSize?: number;
  /** Re-embed even existing hashes; defaults to false. */
  forceUpdate?: boolean;
}

/** Documents a run reads: an array, any iterable or an async iterable. `IndexDocumentsSource` adds the loader form. */
export type IndexDocumentsInput = Iterable<Doc> | AsyncIterable<Doc>;
/** What `indexDocuments` takes as its first argument: an `IndexDocumentsInput`, or a loader function returning one or a promise of one. */
export type IndexDocumentsSource = IndexDocumentsInput | (() => IndexDocumentsInput | Promise<IndexDocumentsInput>);

/** Counts unique hashes, not input rows; repeated documents within a run do not contribute twice. */
export interface IndexDocumentsResult {
  /** Previously unrecorded hashes, including changed content from an existing source. */
  numAdded: number;
  /** Existing hashes re-embedded with forceUpdate; NOT changed-content replacements. */
  numUpdated: number;
  /** Existing hashes refreshed without embedding. */
  numSkipped: number;
  /** Stale hashes deleted from both the vector store and record manager. */
  numDeleted: number;
}

function object(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function items(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return Array.from({ length: value.length }, (_, index) => {
    if (!Object.hasOwn(value, index)) throw new TypeError(`${label} must not have holes or inherited entries`);
    return own(value, String(index));
  });
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${label} must be a nonempty string`);
  return value;
}

function timestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError("timestamp must be finite");
  return value;
}

function keys(value: unknown): string[] {
  return items(value, "keys").map((key) => text(key, "key"));
}

function groups(value: unknown): (string | null)[] {
  return items(value, "groupIds").map((group) => group === null ? null : text(group, "group id"));
}

function membershipFilter(options: { before?: number; groupIds?: (string | null)[] }): (group: string | null, time: number) => boolean {
  object(options, "options");
  const beforeValue = own(options, "before");
  const before = beforeValue === undefined ? undefined : timestamp(beforeValue);
  const groupValue = own(options, "groupIds");
  const groupIds = groupValue === undefined ? undefined : new Set(groups(groupValue));
  return (group, time) => (before === undefined || time < before) && (groupIds === undefined || groupIds.has(group));
}

/**
 * Instance-local records with insertion-order listing and detached input/output arrays.
 * The namespace is descriptive: instances never share storage, even with equal namespaces.
 * The default clock is Date.now (milliseconds); an injected clock must return finite, nondecreasing
 * values. update validates the entire batch before mutation and rejects timeAtLeast violations.
 * Each key retains independently timestamped group memberships and its original insertion position;
 * refreshing one group never transfers ownership away from another group.
 */
/** Identifies the vector collection these records describe. */
export class InMemoryRecordManager implements RecordManager {
  readonly namespace: string;
  private readonly clock: () => number;
  private readonly records = new Map<string, Map<string | null, number>>();

  /** Create an isolated namespace with an optional synchronous clock in application-defined units. */
  constructor(options: { namespace: string; clock?: () => number }) {
    object(options, "options");
    this.namespace = text(own(options, "namespace"), "namespace");
    const clock = own(options, "clock");
    if (clock !== undefined && typeof clock !== "function") throw new TypeError("clock must be a function");
    this.clock = clock === undefined ? Date.now : clock as () => number;
  }

  /** Validate and snapshot inputs, then upsert at one clock reading for the whole batch. */
  async update(input: string[], options: { groupIds: (string | null)[]; timeAtLeast?: number }): Promise<void> {
    const validated = keys(input);
    object(options, "options");
    const groupIds = groups(own(options, "groupIds"));
    if (groupIds.length !== validated.length) throw new TypeError("groupIds must match keys length");
    const minimum = own(options, "timeAtLeast");
    const timeAtLeast = minimum === undefined ? undefined : timestamp(minimum);
    const time = await this.now();
    if (timeAtLeast !== undefined && time < timeAtLeast) throw new Error("clock is below timeAtLeast");
    for (let i = 0; i < validated.length; i += 1) {
      const key = validated[i]!;
      const memberships = this.records.get(key) ?? new Map<string | null, number>();
      memberships.set(groupIds[i]!, time);
      this.records.set(key, memberships);
    }
  }

  /** Preserve input order and duplicates in the returned flags. */
  async exists(input: string[]): Promise<boolean[]> {
    return keys(input).map((key) => this.records.has(key));
  }

  /** Return a detached, unique-key list using any-match (default) or all-match membership filters. */
  async listKeys(options: { before?: number; groupIds?: (string | null)[]; allMemberships?: boolean } = {}): Promise<string[]> {
    const matches = membershipFilter(options);
    const allValue = own(options, "allMemberships");
    const allMemberships = allValue === undefined ? false : allValue;
    if (typeof allMemberships !== "boolean") throw new TypeError("allMemberships must be a boolean");
    return Array.from(this.records)
      .filter(([, memberships]) => {
        const entries = Array.from(memberships);
        return allMemberships ? entries.every(([group, time]) => matches(group, time)) : entries.some(([group, time]) => matches(group, time));
      })
      .map(([key]) => key);
  }

  /** Validate all keys and filters before mutation; delete a key only after its final membership. */
  async deleteKeys(input: string[], options: { before?: number; groupIds?: (string | null)[] } = {}): Promise<void> {
    const validated = keys(input);
    const matches = membershipFilter(options);
    for (const key of validated) {
      const memberships = this.records.get(key);
      if (memberships === undefined) continue;
      for (const [group, time] of memberships) {
        if (matches(group, time)) memberships.delete(group);
      }
      if (memberships.size === 0) this.records.delete(key);
    }
  }

  /** Read and validate the injected clock without changing it. */
  async now(): Promise<number> {
    return timestamp(this.clock());
  }
}

// canonicalJson deliberately supports lossy JSON conversions (and does not normalize built-ins).
// Indexing instead rejects values it cannot hash faithfully. Validate the clone so accessors run once.
function assertJson(value: unknown, path = new Set<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return;
  if (typeof value !== "object" || value === null) throw new TypeError("metadata must contain only lossless JSON values");
  if (path.has(value)) throw new TypeError("metadata must not contain cycles");
  path.add(value);
  try {
    if (Array.isArray(value)) {
      const entries = items(value, "metadata array");
      if (Object.keys(value).length !== entries.length) throw new TypeError("metadata arrays must not have extra properties");
      for (const entry of entries) assertJson(entry, path);
    } else {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError("metadata must contain only JSON objects, not built-ins");
      for (const key of Object.keys(value)) assertJson(own(value, key), path);
    }
  } finally {
    path.delete(value);
  }
}

function snapshot(input: unknown): Doc {
  object(input, "document");
  const pageContent = own(input, "pageContent");
  if (typeof pageContent !== "string") throw new TypeError("document.pageContent must be a string");
  const metadata = own(input, "metadata");
  object(metadata, "document.metadata");
  const id = own(input, "id");
  if (id !== undefined && typeof id !== "string") throw new TypeError("document.id must be a string");
  const cloned = structuredClone({ pageContent, metadata, ...(id === undefined ? {} : { id }) });
  assertJson(cloned.metadata);
  return cloned;
}

/**
 * Index detached snapshots under SHA-256(canonicalJson({ pageContent, metadata })); caller ids do
 * not participate in hashing. Options are checked before `docs` is read. For array input (including
 * an array a loader returns), every document and every incremental or scoped_full source id is checked
 * before any writes, including those in later batches; a streamed source is checked one batch at a
 * time, as described below. Deduplication spans the whole call. Metadata uses JSON value semantics
 * (object key order/reference identity ignored) and must survive structuredClone as lossless JSON:
 * no Date/Map/Set, binary values, cycles, undefined, nonfinite numbers, -0, sparse arrays or array
 * extra properties. Unlike VectorStore's broader metadata contract, these values reject rather
 * than silently collide. Inherited fields are never document/source/option/array input values.
 *
 * Embedding, batching and result counts deduplicate by hash, but every distinct (hash, source)
 * membership is retained, even when caller ids select different sources for identical content.
 * Each batch checks existence, adds new/forced hashes to the vector store, then refreshes ALL its
 * memberships (including skips) with timeAtLeast = run start. Incremental cleanup follows each
 * batch and touches all sources of its hashes; full cleanup follows all batches, even an empty run.
 * Cleanup selects strictly earlier memberships, deletes only vectors whose final reference would
 * be removed, then deletes the selected memberships. numDeleted counts removed hashes, not source
 * memberships. Equal timestamps survive, so clocks must advance between runs for cleanup to work.
 *
 * Changed content is numAdded when its hash is new; cleanup counts the old hash in numDeleted only
 * when no source still needs it. numUpdated is reserved for forceUpdate of an already recorded hash.
 * Duplicates do not increment numSkipped.
 *
 * `docs` may also be an iterable, an async iterable or a loader function returning one, so a corpus streams in
 * batches instead of being held in memory. A streamed source is read one batch at a time: a document that fails
 * validation stops the run after the earlier batches are committed, and only hashes (not documents) are kept to
 * deduplicate across the call. `cleanup: "scoped_full"` deletes stale memberships once after the last batch, only
 * for the sources the run saw (it needs `sourceIdKey`, and an empty run deletes nothing). Stale hashes are
 * deleted `cleanupBatchSize` at a time.
 *
 * This is NOT transactional: external failures propagate immediately with no rollback. A successful
 * vector add followed by record failure leaves unrecorded vectors; record-delete failure can leave
 * records for already deleted vectors. Earlier batches remain committed. Callers must reconcile
 * partial failures and serialize runs per collection; namespace does not prefix vector ids, so use
 * a dedicated vector collection per record manager. No cross-store atomicity or concurrency lock
 * is provided. Custom managers must preserve per-group timestamps, ordered existence flags, unique
 * listKeys results, allMemberships selection, and filtered deleteKeys as specified by RecordManager;
 * legacy single-group or unfiltered-delete managers are not compatible with shared-source cleanup.
 */
export async function indexDocuments(
  docs: IndexDocumentsSource, recordManager: RecordManager, vectorStore: VectorStore, options: IndexDocumentsOptions = {}
): Promise<IndexDocumentsResult> {
  object(options, "options");
  const cleanupValue = own(options, "cleanup");
  const cleanup = cleanupValue === undefined ? null : cleanupValue;
  if (cleanup !== null && cleanup !== "incremental" && cleanup !== "scoped_full" && cleanup !== "full") throw new TypeError("invalid cleanup mode");
  const sourceIdKey = own(options, "sourceIdKey");
  if (sourceIdKey !== undefined && typeof sourceIdKey !== "string" && typeof sourceIdKey !== "function") {
    throw new TypeError("sourceIdKey must be a string or function");
  }
  const needsSource = cleanup === "incremental" || cleanup === "scoped_full";
  if (needsSource && sourceIdKey === undefined) throw new TypeError(`${cleanup} cleanup requires sourceIdKey`);
  const batchValue = own(options, "batchSize");
  const batchChoice = batchValue === undefined ? 100 : batchValue;
  if (typeof batchChoice !== "number" || !Number.isSafeInteger(batchChoice) || batchChoice <= 0) throw new TypeError("batchSize must be a positive safe integer");
  const batchSize: number = batchChoice;
  const cleanupBatchValue = own(options, "cleanupBatchSize");
  const cleanupChoice = cleanupBatchValue === undefined ? 1000 : cleanupBatchValue;
  if (typeof cleanupChoice !== "number" || !Number.isSafeInteger(cleanupChoice) || cleanupChoice <= 0) {
    throw new TypeError("cleanupBatchSize must be a positive safe integer");
  }
  const cleanupBatchSize: number = cleanupChoice;
  const forceValue = own(options, "forceUpdate");
  const forceUpdate = forceValue === undefined ? false : forceValue;
  if (typeof forceUpdate !== "boolean") throw new TypeError("forceUpdate must be a boolean");

  const source = typeof docs === "function" ? await (docs as () => unknown)() : docs;
  const streamed = !Array.isArray(source);
  if (streamed && (source === null || typeof source !== "object"
    || (typeof (source as AsyncIterable<Doc>)[Symbol.asyncIterator] !== "function" && typeof (source as Iterable<Doc>)[Symbol.iterator] !== "function"))) {
    throw new TypeError("docs must be an array, an iterable, an async iterable or a loader function returning one");
  }

  interface Entry { doc: Doc; key: string; groupIds: Set<string | null> }
  interface Batch { entries: Entry[]; extra: { key: string; groupId: string | null }[] }
  const describeDoc = (input: unknown): { doc: Doc; key: string; groupId: string | null } => {
    const doc = snapshot(input);
    const groupSource = typeof sourceIdKey === "function"
      ? (sourceIdKey as (doc: Doc) => unknown)(structuredClone(doc))
      : sourceIdKey === undefined ? undefined : own(doc.metadata, sourceIdKey);
    if (needsSource && (typeof groupSource !== "string" || groupSource.length === 0)) {
      throw new TypeError(`${cleanup} document source id must be a nonempty string`);
    }
    const groupId = groupSource === undefined || groupSource === null ? null : text(groupSource, "source id");
    return { doc, key: sha256Hex(canonicalJson({ pageContent: doc.pageContent, metadata: doc.metadata })), groupId };
  };

  // An array is snapshotted and checked whole before any write; a streamed source is read one batch at a time.
  let prepared: Entry[] | undefined;
  if (!streamed) {
    const unique = new Map<string, Entry>();
    for (const input of items(source, "docs")) {
      const { doc, key, groupId } = describeDoc(input);
      const existing = unique.get(key);
      if (existing === undefined) unique.set(key, { doc, key, groupIds: new Set([groupId]) });
      else existing.groupIds.add(groupId);
    }
    prepared = Array.from(unique.values());
  }
  const start = timestamp(await recordManager.now());
  const result: IndexDocumentsResult = { numAdded: 0, numUpdated: 0, numSkipped: 0, numDeleted: 0 };
  const clean = async (groupIds?: string[]): Promise<void> => {
    // Fresh filter objects isolate this run from a custom manager mutating its arguments.
    const filter = () => ({ before: start, ...(groupIds === undefined ? {} : { groupIds: [...groupIds] }) });
    const stale = keys(await recordManager.listKeys(filter()));
    if (stale.length === 0) return;
    const unreferenced = new Set(keys(await recordManager.listKeys({ ...filter(), allMemberships: true })));
    for (let offset = 0; offset < stale.length; offset += cleanupBatchSize) {
      const chunk = stale.slice(offset, offset + cleanupBatchSize);
      const dead = chunk.filter((key) => unreferenced.has(key));
      if (dead.length > 0) await vectorStore.delete([...dead]);
      await recordManager.deleteKeys([...chunk], filter());
      result.numDeleted += dead.length;
    }
  };
  async function* batches(): AsyncGenerator<Batch> {
    if (prepared !== undefined) {
      for (let offset = 0; offset < prepared.length; offset += batchSize) yield { entries: prepared.slice(offset, offset + batchSize), extra: [] };
      return;
    }
    // Only hashes and their source ids are kept across batches; a repeat of a seen (hash, source) is dropped.
    const seen = new Map<string, Set<string | null>>();
    let current: Batch = { entries: [], extra: [] };
    for await (const input of source as AsyncIterable<Doc> | Iterable<Doc>) {
      const { doc, key, groupId } = describeDoc(input);
      const known = seen.get(key);
      if (known === undefined) {
        seen.set(key, new Set([groupId]));
        current.entries.push({ doc, key, groupIds: new Set([groupId]) });
      } else if (!known.has(groupId)) {
        known.add(groupId);
        const inBatch = current.entries.find((entry) => entry.key === key);
        if (inBatch !== undefined) inBatch.groupIds.add(groupId);
        else current.extra.push({ key, groupId });
      }
      if (current.entries.length >= batchSize) { yield current; current = { entries: [], extra: [] }; }
    }
    if (current.entries.length > 0 || current.extra.length > 0) yield current;
  }
  const touched = new Set<string>();
  for await (const { entries: batch, extra } of batches()) {
    const batchKeys = batch.map((entry) => entry.key);
    const exists = batch.length === 0 ? [] : items(await recordManager.exists([...batchKeys]), "existence flags");
    if (exists.length !== batch.length || exists.some((flag) => typeof flag !== "boolean")) {
      throw new TypeError("record manager must return one boolean per key");
    }
    const writes = batch.filter((_, index) => forceUpdate || !exists[index]);
    if (writes.length > 0) {
      await vectorStore.addDocuments(writes.map((entry) => structuredClone(entry.doc)), { ids: writes.map((entry) => entry.key) });
    }
    const memberships = [...batch.flatMap((entry) => Array.from(entry.groupIds, (groupId) => ({ key: entry.key, groupId }))), ...extra];
    await recordManager.update(memberships.map((entry) => entry.key), { groupIds: memberships.map((entry) => entry.groupId), timeAtLeast: start });
    for (const flag of exists) {
      if (!flag) result.numAdded += 1;
      else if (forceUpdate) result.numUpdated += 1;
      else result.numSkipped += 1;
    }
    const batchGroups = [...new Set(memberships.map((entry) => entry.groupId!))];
    if (cleanup === "incremental") await clean(batchGroups);
    else if (cleanup === "scoped_full") for (const groupId of batchGroups) touched.add(groupId);
  }
  if (cleanup === "scoped_full" && touched.size > 0) await clean([...touched]);
  if (cleanup === "full") await clean();
  return result;
}

export { assertJson as assertLosslessJson };
