import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { ownField, ownJsonCopy } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";
import {
  MAX_NAMESPACE_PARTS, checkedStoreOptions, expiryOf, integer, jsonObject, namespace, namespaceOptions, operatorsOf, part,
  refreshOf, searchOptions, type CheckedNamespaceOptions
} from "./workflow-store-checks.js";

/**
 * A dense tuple of literal namespace components, not a path. Empty selects the root namespace.
 * Length and indexes are copied from own data descriptors; holes, accessors and own iterator
 * overrides are rejected. Inherited iterators are ignored, never invoked.
 */
export type WorkflowNamespace = readonly string[];

/** A detached JSON record. Timestamps are UTC ISO strings; upsert preserves createdAt. */
export interface WorkflowStoreItem {
  namespace: string[];
  key: string;
  value: JsonObject;
  createdAt: string;
  updatedAt: string;
}

/** Options of one {@link WorkflowStore.put}. */
export interface WorkflowStorePutOptions {
  /**
   * Seconds the item lives after this write: a finite number above 0. `null` keeps the item with no expiry even when the
   * store has a default. Absent: the store's default (`defaultTtlSeconds`), else no expiry. Writing the item again starts
   * its time again; a read that refreshes (`refreshTtl`) restarts it too, for the same number of seconds. An expired item is
   * never returned by `get`, `search` or `listNamespaces`, and `sweep` deletes it.
   */
  readonly ttlSeconds?: number | null;
}

/** Options of {@link InMemoryWorkflowStore} and {@link SqliteWorkflowStore}. */
export interface WorkflowStoreOptions {
  /** Seconds a written item lives when its `put` gives no `ttlSeconds`: a finite number above 0. Absent: items do not expire. */
  readonly defaultTtlSeconds?: number;
  /**
   * Whether `get` and `search` restart the lifetime of each item they return, as a sliding expiry. A call's `refreshTtl`
   * overrides it. An item with no expiry is unaffected, and a refresh does not change `updatedAt` or the search order.
   * @default false
   */
  readonly refreshTtlOnRead?: boolean;
  /** The clock in milliseconds since the epoch, for tests. @default Date.now */
  readonly now?: () => number;
}

/** Options of {@link SqliteWorkflowStore}. */
export interface SqliteWorkflowStoreOptions extends WorkflowStoreOptions {
  /** The database file (created when missing), or `":memory:"` for a store that ends with the process. */
  readonly path: string;
}

/** Options of {@link WorkflowStore.get}. */
export interface WorkflowStoreGetOptions {
  /**
   * Restart the item's lifetime (the seconds its last `put` gave it) when it is returned. Absent: the store's
   * `refreshTtlOnRead`. `false` reads without refreshing.
   */
  readonly refreshTtl?: boolean;
}

export interface WorkflowStoreSearchOptions {
  /**
   * Each named top-level field must match. A plain value or object matches by exact structural equality, with no coercion.
   * An object whose keys all start with `$` holds comparison operators, all of which must hold: `$eq` and `$ne` compare
   * by structural equality (a missing field satisfies `$ne` only), and `$gt`, `$gte`, `$lt` and `$lte` take a finite number
   * or a string and match a field of the same type (strings compare by UTF-16 code unit in `InMemoryWorkflowStore` and `SqliteWorkflowStore`, and by Unicode code point in `PostgresWorkflowStore`, which differ only for characters above U+FFFF against those from U+E000 to U+FFFF). Any other `$` key, or a mix of `$`
   * keys and plain keys, throws a TypeError.
   */
  readonly filter?: JsonObject;
  /** Restart the lifetime of each returned item, as {@link WorkflowStoreGetOptions.refreshTtl} does. Only the returned page is refreshed. */
  readonly refreshTtl?: boolean;
  /** Non-negative integer, at most 1000. @default 10 */
  readonly limit?: number;
  /** Non-negative safe integer. @default 0 */
  readonly offset?: number;
}

export interface WorkflowStoreNamespaceOptions {
  readonly prefix?: WorkflowNamespace;
  readonly suffix?: WorkflowNamespace;
  /** Truncate matching namespaces before deduplication and paging; zero yields the root. */
  readonly maxDepth?: number;
  /** Non-negative integer, at most 1000. @default 100 */
  readonly limit?: number;
  /** Non-negative safe integer. @default 0 */
  readonly offset?: number;
}

/**
 * Injectable, cross-thread JSON storage, independent of ranked agent memory and task journals.
 * Implementations must detach values/namespaces on input and output, validate JSON and bounds,
 * and atomically upsert a namespace/key. Search is newest-updated first. Namespace listing is
 * lexicographic by tuple, with prefix/suffix matching before depth truncation, deduplication and paging.
 */
export interface WorkflowStore {
  put(namespace: WorkflowNamespace, key: string, value: JsonObject, options?: WorkflowStorePutOptions): Promise<void>;
  get(namespace: WorkflowNamespace, key: string, options?: WorkflowStoreGetOptions): Promise<WorkflowStoreItem | undefined>;
  delete(namespace: WorkflowNamespace, key: string): Promise<void>;
  search(namespacePrefix: WorkflowNamespace, options?: WorkflowStoreSearchOptions): Promise<WorkflowStoreItem[]>;
  listNamespaces(options?: WorkflowStoreNamespaceOptions): Promise<string[][]>;
  /** Deletes every expired item and returns how many it deleted. A store with no expiry does not need it. */
  sweep?(): Promise<number>;
}

const NAMESPACE_PAGE_SIZE = 1000;
const MAX_NAMESPACE_PAGES = 16;

function startsWith(value: WorkflowNamespace, prefix: WorkflowNamespace): boolean {
  return prefix.length <= value.length && prefix.every((component, index) => component === value[index]);
}

function compareNamespaces(left: WorkflowNamespace, right: WorkflowNamespace): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  }
  return left.length - right.length;
}

function equal(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object"
    || Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key)
    && equal(ownField(left, key) as JsonValue, ownField(right, key) as JsonValue));
}

/** The predicate for a checked filter: exact fields by structural equality, operator fields by their comparisons. */
function filterMatcher(filter: JsonObject | undefined): (value: JsonObject) => boolean {
  if (filter === undefined) return () => true;
  const conditions = Object.keys(filter).map((name) => ({ name, expected: ownField(filter, name) as JsonValue,
    operators: operatorsOf(ownField(filter, name) as JsonValue) }));
  return (value) => conditions.every(({ name, expected, operators }) => {
    const present = Object.hasOwn(value, name), actual = present ? ownField(value, name)! : undefined;
    if (operators === undefined) return present && equal(actual!, expected);
    return operators.every(([operator, operand]) => {
      if (operator === "$ne") return !present || !equal(actual!, operand);
      if (!present) return false;
      if (operator === "$eq") return equal(actual!, operand);
      if (typeof actual !== typeof operand || (typeof actual !== "number" && typeof actual !== "string")) return false;
      const left = actual, right = operand as typeof left;
      return operator === "$gt" ? left > right : operator === "$gte" ? left >= right : operator === "$lt" ? left < right : left <= right;
    });
  });
}

function copyItem(item: WorkflowStoreItem): WorkflowStoreItem {
  return { namespace: namespace(item.namespace), key: item.key, value: jsonObject(item.value), createdAt: item.createdAt, updatedAt: item.updatedAt };
}

function listMemoryNamespaces(items: Iterable<WorkflowStoreItem>, options: CheckedNamespaceOptions, partition?: string): string[][] {
  const maxDepth = ownField(options, "maxDepth"), { prefix, suffix, limit, offset } = options;
  if (limit === 0) return [];
  const distinct = new Map<string, string[]>();
  for (const item of items) {
    if (partition !== undefined && item.namespace[0] !== partition) continue;
    const ns = partition === undefined ? item.namespace : item.namespace.slice(1);
    if (!startsWith(ns, prefix) || suffix.length > ns.length || !startsWith(ns.slice(ns.length - suffix.length), suffix)) continue;
    const truncated = ns.slice(0, maxDepth);
    distinct.set(JSON.stringify(ownJsonCopy(truncated)), truncated);
  }
  return [...distinct.values()].sort(compareNamespaces).slice(offset, offset + limit);
}

// Keep the single-scan binding internal, without exposing a raw store or another public method.
const memoryNamespaceListings = new WeakMap<WorkflowStore, (options: CheckedNamespaceOptions, partition: string) => string[][]>();

/**
 * Process-local store: 64 namespace components, 256 UTF-8 bytes per component/key, 64 KiB JSON
 * per value and at most 64 levels of nesting. JSON fields (including array lengths) are copied from
 * one own data descriptor each; accessors are rejected and Proxy get traps are not used for values.
 * Writes are synchronous within each async operation; monotonically increasing ISO timestamps
 * provide deterministic newest-update ordering.
 * It has no disk persistence, eviction, semantic ranking or cross-process coordination. Items live until deleted unless a
 * `ttlSeconds` or `defaultTtlSeconds` is set; `sweep()` deletes the expired ones.
 */
export class InMemoryWorkflowStore implements WorkflowStore {
  readonly #items = new Map<string, WorkflowStoreItem>();
  readonly #expires = new Map<string, number>();
  readonly #lifetimes = new Map<string, number>();
  readonly #defaultTtl: number | undefined;
  readonly #refreshOnRead: boolean | undefined;
  readonly #now: () => number;
  #clock = 0;

  constructor(options?: WorkflowStoreOptions) {
    ({ defaultTtl: this.#defaultTtl, now: this.#now, refreshOnRead: this.#refreshOnRead } = checkedStoreOptions(options));
    memoryNamespaceListings.set(this, (listing, partition) => listMemoryNamespaces(this.#live(), listing, partition));
  }

  #expired(id: string): boolean {
    const at = this.#expires.get(id);
    return at !== undefined && at <= this.#now();
  }

  #live(): WorkflowStoreItem[] {
    if (this.#expires.size === 0) return [...this.#items.values()];
    return [...this.#items].filter(([id]) => !this.#expired(id)).map(([, item]) => item);
  }

  /** Deletes every expired item and returns how many it deleted. */
  async sweep(): Promise<number> {
    let count = 0;
    for (const id of [...this.#expires.keys()]) {
      if (this.#expired(id)) { this.#items.delete(id); this.#expires.delete(id); this.#lifetimes.delete(id); count++; }
    }
    return count;
  }

  async put(ns: WorkflowNamespace, key: string, value: JsonObject, options?: WorkflowStorePutOptions): Promise<void> {
    const checkedNamespace = namespace(ns), checkedKey = part(key, "key"), snapshot = jsonObject(value);
    const id = JSON.stringify(ownJsonCopy([checkedNamespace, checkedKey]));
    const lifetime = expiryOf(options, this.#defaultTtl, 0), expiresAt = lifetime === undefined ? undefined : this.#now() + lifetime;
    const previous = this.#expired(id) ? undefined : this.#items.get(id);
    this.#clock = Math.max(this.#now(), this.#clock + 1);
    const now = new Date(this.#clock).toISOString();
    if (lifetime === undefined || expiresAt === undefined) { this.#expires.delete(id); this.#lifetimes.delete(id); }
    else { this.#expires.set(id, expiresAt); this.#lifetimes.set(id, lifetime); }
    this.#items.set(id, { namespace: checkedNamespace, key: checkedKey, value: snapshot,
      createdAt: previous?.createdAt ?? now, updatedAt: now });
  }

  /** Restarts the lifetime of a live item that has one. */
  #touch(id: string): void {
    const lifetime = this.#lifetimes.get(id);
    if (lifetime !== undefined && this.#expires.has(id) && !this.#expired(id)) this.#expires.set(id, this.#now() + lifetime);
  }

  async get(ns: WorkflowNamespace, key: string, options?: WorkflowStoreGetOptions): Promise<WorkflowStoreItem | undefined> {
    const id = JSON.stringify(ownJsonCopy([namespace(ns), part(key, "key")]));
    const refresh = refreshOf(options, this.#refreshOnRead);
    const item = this.#expired(id) ? undefined : this.#items.get(id);
    if (item !== undefined && refresh) this.#touch(id);
    return item === undefined ? undefined : copyItem(item);
  }

  async delete(ns: WorkflowNamespace, key: string): Promise<void> {
    const id = JSON.stringify(ownJsonCopy([namespace(ns), part(key, "key")]));
    this.#items.delete(id);
    this.#expires.delete(id);
    this.#lifetimes.delete(id);
  }

  async search(prefix: WorkflowNamespace, options: WorkflowStoreSearchOptions = {}): Promise<WorkflowStoreItem[]> {
    const checkedPrefix = namespace(prefix), checkedOptions = searchOptions(options);
    const matches = filterMatcher(ownField(checkedOptions, "filter")), { limit, offset } = checkedOptions;
    const refresh = refreshOf(checkedOptions, this.#refreshOnRead);
    const page = this.#live()
      .filter((item) => startsWith(item.namespace, checkedPrefix) && matches(item.value))
      .sort((left, right) => right.updatedAt < left.updatedAt ? -1 : right.updatedAt > left.updatedAt ? 1 : 0)
      .slice(offset, offset + limit);
    if (refresh) for (const item of page) this.#touch(JSON.stringify(ownJsonCopy([item.namespace, item.key])));
    return page.map(copyItem);
  }

  async listNamespaces(options: WorkflowStoreNamespaceOptions = {}): Promise<string[][]> {
    return listMemoryNamespaces(this.#live(), namespaceOptions(options));
  }
}

const inMemoryListNamespaces = InMemoryWorkflowStore.prototype.listNamespaces;

/**
 * Host-only binding for a run's already checked identity. Both ids are required, even in a single
 * tenant application. The returned frozen view closes over a leading partition and exposes no raw
 * store or rebinding hook. The host must authenticate the ids; a tuple is not an authorization check.
 * One namespace component is reserved for the partition, leaving 63 user components on this view.
 * Suffixes match only visible components. Suffixes that cannot include the partition delegate
 * directly; ambiguous suffixes use one in-memory scan or ordered, full-depth backend pages.
 * Backend scanning stops once the requested distinct visible page is filled, retaining one backend
 * page, the requested results and the previous namespace. At most 16 calls of 1000 namespaces (16000 total) are made;
 * an oversized backend page or an exhausted scan budget throws RangeError, never a partial result.
 * Narrow the prefix/suffix if a request exceeds the budget. This bounds adapter work, not the time
 * spent awaiting a backend call; backend implementations remain responsible for their own timeouts.
 */
export function bindWorkflowStore(store: WorkflowStore, scope: {
  readonly orgId?: string | undefined;
  readonly workspaceId?: string | undefined;
}): WorkflowStore {
  const orgId = part(ownField(scope, "orgId"), "orgId"), workspaceId = part(ownField(scope, "workspaceId"), "workspaceId");
  const partition = `omega-run-${createHash("sha256").update(JSON.stringify(ownJsonCopy([orgId, workspaceId]))).digest("hex")}`;
  const scoped = (ns: WorkflowNamespace) => [partition, ...namespace(ns, MAX_NAMESPACE_PARTS - 1)];
  const visible = (ns: WorkflowNamespace) => {
    const checkedNamespace = namespace(ns);
    if (checkedNamespace[0] !== partition) throw new Error("Workflow store returned a namespace outside the run partition");
    return checkedNamespace.slice(1);
  };
  const item = (record: WorkflowStoreItem): WorkflowStoreItem => {
    const copy = copyItem(record);
    return { ...copy, namespace: visible(copy.namespace) };
  };
  return Object.freeze({
    async put(ns: WorkflowNamespace, key: string, value: JsonObject, options?: WorkflowStorePutOptions) {
      const checked = options === undefined ? undefined : expiryOf(options, undefined, 0);
      const ttl = options === undefined ? undefined : ownField(options, "ttlSeconds");
      await (checked === undefined && ttl !== null
        ? store.put(scoped(ns), part(key, "key"), jsonObject(value))
        : store.put(scoped(ns), part(key, "key"), jsonObject(value), { ttlSeconds: ttl as number | null }));
    },
    async get(ns: WorkflowNamespace, key: string, options?: WorkflowStoreGetOptions) {
      const refreshTtl = options === undefined ? undefined : (refreshOf(options, undefined), ownField(options, "refreshTtl"));
      const record = refreshTtl === undefined ? await store.get(scoped(ns), part(key, "key"))
        : await store.get(scoped(ns), part(key, "key"), { refreshTtl });
      return record === undefined ? undefined : item(record);
    },
    async delete(ns: WorkflowNamespace, key: string) {
      await store.delete(scoped(ns), part(key, "key"));
    },
    async search(prefix: WorkflowNamespace, options: WorkflowStoreSearchOptions = {}) {
      return (await store.search(scoped(prefix), searchOptions(options))).map(item);
    },
    async listNamespaces(options: WorkflowStoreNamespaceOptions = {}) {
      const checkedOptions = namespaceOptions(options, MAX_NAMESPACE_PARTS - 1);
      const maxDepth = ownField(checkedOptions, "maxDepth"), { prefix, suffix, limit, offset } = checkedOptions;
      if (limit === 0) return [];
      const scopedPrefix = [partition, ...prefix];
      // A suffix includes the hidden component only when it is the entire raw namespace.
      if (suffix.length === 0 || suffix[0] !== partition || !startsWith(suffix, scopedPrefix)) {
        return (await store.listNamespaces({ prefix: scopedPrefix, suffix, limit, offset,
          ...(maxDepth === undefined ? {} : { maxDepth: maxDepth + 1 }) })).map(visible);
      }
      const memoryListing = memoryNamespaceListings.get(store);
      // Do not bypass overridden backend behavior (including subclasses and decorators).
      if (memoryListing !== undefined && store.listNamespaces === inMemoryListNamespaces) {
        return memoryListing(checkedOptions, partition);
      }
      const results: string[][] = [];
      let previous: string[] | undefined;
      let seen = 0;
      for (let pageIndex = 0; pageIndex < MAX_NAMESPACE_PAGES; pageIndex++) {
        const page = await store.listNamespaces({ prefix: scopedPrefix, suffix, limit: NAMESPACE_PAGE_SIZE,
          offset: pageIndex * NAMESPACE_PAGE_SIZE });
        const pageSize = integer(ownField(page, "length"), 0, "backend namespace page length", NAMESPACE_PAGE_SIZE);
        for (let index = 0; index < pageSize; index++) {
          const userNamespace = visible(ownField(page, index)!);
          if (suffix.length > userNamespace.length || !startsWith(userNamespace.slice(userNamespace.length - suffix.length), suffix)) continue;
          const truncated = userNamespace.slice(0, maxDepth);
          // Lexicographic tuple order is preserved by truncation, so duplicates are adjacent.
          if (previous !== undefined && compareNamespaces(previous, truncated) === 0) continue;
          previous = truncated;
          if (seen++ < offset) continue;
          results.push(truncated);
          if (results.length === limit) return results;
        }
        if (pageSize < NAMESPACE_PAGE_SIZE) return results;
      }
      throw new RangeError(`Workflow store namespace listing exceeded the ${MAX_NAMESPACE_PAGES}-page (${MAX_NAMESPACE_PAGES * NAMESPACE_PAGE_SIZE}-namespace) scan limit`);
    }
  });
}

interface SqliteStatement { run(...args: unknown[]): { changes: number | bigint }; get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] }
interface SqliteDatabase { exec(sql: string): void; prepare(sql: string): SqliteStatement; close(): void }
interface WorkflowStoreRow { namespace: string; key: string; value: string; created_at: string; updated_at: string }

/**
 * A WorkflowStore kept in one SQLite file (Node's `node:sqlite`), so items survive a restart. It follows the
 * {@link InMemoryWorkflowStore} rules: the same limits, the same detached values, the same newest-update-first search and
 * namespace listing, and the same `ttlSeconds` and `defaultTtlSeconds`. A delete or a sweep removes the row, and the
 * database overwrites freed content (`secure_delete`), so no soft-deleted copy stays in the file. A search or namespace
 * listing reads only the rows under its namespace prefix (an indexed range); a value `filter` is then applied to those
 * rows in memory. A second connection that holds the write lock makes a write wait up to 5 seconds. Writes from one
 * process only; one file per process. Call `close()` when done.
 */
export class SqliteWorkflowStore implements WorkflowStore {
  readonly #db: SqliteDatabase;
  readonly #defaultTtl: number | undefined;
  readonly #refreshOnRead: boolean | undefined;
  readonly #now: () => number;
  #clock = 0;

  constructor(options: SqliteWorkflowStoreOptions) {
    const path = ownField(options, "path");
    if (typeof path !== "string" || path.length === 0) throw new TypeError("path must be a non-empty string");
    ({ defaultTtl: this.#defaultTtl, now: this.#now, refreshOnRead: this.#refreshOnRead } = checkedStoreOptions(options));
    const sqlite = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => SqliteDatabase };
    try {
      this.#db = new sqlite.DatabaseSync(path);
    } catch (error) {
      throw new Error(`SqliteWorkflowStore could not open "${path}": ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#db.exec("PRAGMA secure_delete = ON");
    // A second process (or connection) that holds the write lock makes this one wait up to 5 s, not fail with SQLITE_BUSY at once.
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec(`CREATE TABLE IF NOT EXISTS workflow_store_items (
      id TEXT PRIMARY KEY, namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at INTEGER)`);
    // A file made before refresh-on-read has no lifetime column: add it. Its items keep their expiry but cannot be refreshed.
    const columns = this.#db.prepare("PRAGMA table_info(workflow_store_items)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "ttl_ms")) this.#db.exec("ALTER TABLE workflow_store_items ADD COLUMN ttl_ms INTEGER");
    this.#db.exec("CREATE INDEX IF NOT EXISTS workflow_store_items_namespace ON workflow_store_items (namespace)");
    const newest = this.#db.prepare("SELECT MAX(updated_at) AS at FROM workflow_store_items").get() as { at: string | null };
    this.#clock = newest.at === null ? 0 : Date.parse(newest.at);
  }

  /** Closes the database file. */
  close(): void {
    this.#db.close();
  }

  async put(ns: WorkflowNamespace, key: string, value: JsonObject, options?: WorkflowStorePutOptions): Promise<void> {
    const checkedNamespace = namespace(ns), checkedKey = part(key, "key"), snapshot = jsonObject(value);
    const id = JSON.stringify(ownJsonCopy([checkedNamespace, checkedKey]));
    const lifetime = expiryOf(options, this.#defaultTtl, 0), expiresAt = lifetime === undefined ? undefined : this.#now() + lifetime;
    this.#clock = Math.max(this.#now(), this.#clock + 1);
    const at = new Date(this.#clock).toISOString();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("DELETE FROM workflow_store_items WHERE id = ? AND expires_at IS NOT NULL AND expires_at <= ?").run(id, this.#now());
      this.#db.prepare(`INSERT INTO workflow_store_items (id, namespace, key, value, created_at, updated_at, expires_at, ttl_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value,
        updated_at = excluded.updated_at, expires_at = excluded.expires_at, ttl_ms = excluded.ttl_ms`)
        .run(id, JSON.stringify(checkedNamespace), checkedKey, JSON.stringify(snapshot), at, at, expiresAt ?? null, lifetime ?? null);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Restarts the lifetime of the live items with these ids that have one. */
  #touch(ids: string[]): void {
    if (ids.length === 0) return;
    const now = this.#now();
    const statement = this.#db.prepare(`UPDATE workflow_store_items SET expires_at = ? + ttl_ms
      WHERE id = ? AND ttl_ms IS NOT NULL AND expires_at IS NOT NULL AND expires_at > ?`);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of ids) statement.run(now, id, now);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  async get(ns: WorkflowNamespace, key: string, options?: WorkflowStoreGetOptions): Promise<WorkflowStoreItem | undefined> {
    const id = JSON.stringify(ownJsonCopy([namespace(ns), part(key, "key")]));
    if (refreshOf(options, this.#refreshOnRead)) this.#touch([id]);
    const row = this.#db.prepare(`SELECT namespace, key, value, created_at, updated_at FROM workflow_store_items
      WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)`).get(id, this.#now()) as WorkflowStoreRow | undefined;
    return row === undefined ? undefined : this.#item(row);
  }

  async delete(ns: WorkflowNamespace, key: string): Promise<void> {
    this.#db.prepare("DELETE FROM workflow_store_items WHERE id = ?").run(JSON.stringify(ownJsonCopy([namespace(ns), part(key, "key")])));
  }

  async search(prefix: WorkflowNamespace, options: WorkflowStoreSearchOptions = {}): Promise<WorkflowStoreItem[]> {
    const checkedPrefix = namespace(prefix), checkedOptions = searchOptions(options);
    const filter = ownField(checkedOptions, "filter"), { limit, offset } = checkedOptions;
    const refresh = refreshOf(checkedOptions, this.#refreshOnRead), matches = filterMatcher(filter);
    // The prefix and, with no value filter, the page are decided in SQL; a value filter still runs on the prefix's rows.
    const rows = this.#live("namespace, key, value, created_at, updated_at", checkedPrefix,
      filter === undefined ? { limit, offset } : undefined) as WorkflowStoreRow[];
    const page = rows.map((row) => this.#item(row))
      .filter((item) => startsWith(item.namespace, checkedPrefix) && matches(item.value))
      .slice(filter === undefined ? 0 : offset, filter === undefined ? limit : offset + limit);
    if (refresh) this.#touch(page.map((item) => JSON.stringify(ownJsonCopy([item.namespace, item.key]))));
    return page;
  }

  async listNamespaces(options: WorkflowStoreNamespaceOptions = {}): Promise<string[][]> {
    const checked = namespaceOptions(options);
    // One row per distinct namespace under the prefix; suffix, depth, order and paging run on those.
    const rows = this.#live("DISTINCT namespace", checked.prefix) as { namespace: string }[];
    const items = rows.map((row) => ({ namespace: JSON.parse(row.namespace) as string[] }));
    return listMemoryNamespaces(items as WorkflowStoreItem[], checked);
  }

  /** Deletes every expired row and returns how many it deleted. */
  async sweep(): Promise<number> {
    return Number(this.#db.prepare("DELETE FROM workflow_store_items WHERE expires_at IS NOT NULL AND expires_at <= ?").run(this.#now()).changes);
  }

  /**
   * The live rows under `prefix`, newest update first. A namespace is stored as its JSON text, so every row under the prefix
   * starts with the prefix's JSON minus the closing bracket and continues with `,` or `]`: one indexed range (`]` is below `^`).
   */
  #live(columns: string, prefix: readonly string[], page?: { limit: number; offset: number }): unknown[] {
    const head = prefix.length === 0 ? undefined : JSON.stringify(prefix).slice(0, -1);
    const sql = `SELECT ${columns} FROM workflow_store_items WHERE (expires_at IS NULL OR expires_at > ?)`
      + (head === undefined ? "" : " AND namespace >= ? AND namespace < ?")
      + (columns.startsWith("DISTINCT") ? "" : " ORDER BY updated_at DESC")
      + (page === undefined ? "" : " LIMIT ? OFFSET ?");
    return this.#db.prepare(sql).all(this.#now(), ...(head === undefined ? [] : [head, `${head}^`]),
      ...(page === undefined ? [] : [page.limit, page.offset]));
  }

  #item(row: WorkflowStoreRow): WorkflowStoreItem {
    return { namespace: JSON.parse(row.namespace) as string[], key: row.key, value: JSON.parse(row.value) as JsonObject,
      createdAt: row.created_at, updatedAt: row.updated_at };
  }
}
