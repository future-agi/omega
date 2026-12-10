import { createHash } from "node:crypto";
import { SqliteByteStore, type ByteStore } from "./kv-stores.js";
import { ownField } from "./own-fields.js";
import type { SqliteRecordManagerDatabase } from "./sqlite-record-manager.js";
import type { JsonValue } from "./types.js";

/** The organization, user and workspace ids and explicit session id of the workflow run a node cache read or write is for, as the run names them. */
export interface WorkflowNodeCacheScope {
  readonly orgId?: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
}

/**
 * Storage for opt-in workflow node outputs. Keys encode [workflow id, node id, input key]. A workflow runner passes the
 * run's ids as `scope`; the key does not carry them. The built-in caches hold entries apart by `scope`
 * ({@link InMemoryWorkflowNodeCache}, and {@link sqliteWorkflowNodeCache} and {@link workflowNodeCacheFromByteStore}
 * without a `namespace`); a cache you write yourself holds entries apart only if it uses `scope`. Share a store only
 * across compatible workflow definitions and identity/trust scopes.
 */
export interface WorkflowNodeCache {
  /** Return a successful output, or undefined for an absent or expired entry. */
  get(key: string, scope?: WorkflowNodeCacheScope): Promise<JsonValue | undefined>;
  /** Store a successful output, optionally expiring it after ttlMs milliseconds. */
  set(key: string, value: JsonValue, ttlMs?: number, scope?: WorkflowNodeCacheScope): Promise<void>;
}

/**
 * In-process node cache with optional expiry and isolated JSON value copies. Entries are held apart by the `scope` of a
 * read or write: an entry written for one set of run ids is read only with the same ids.
 */
export class InMemoryWorkflowNodeCache implements WorkflowNodeCache {
  private readonly entries = new Map<string, { value: JsonValue; expiresAt: number | undefined }>();

  /** Return a copy of an unexpired output; expired entries are removed on access. */
  async get(key: string, scope?: WorkflowNodeCacheScope): Promise<JsonValue | undefined> {
    key = scopedEntryKey(key, scope);
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return JSON.parse(JSON.stringify(entry.value)) as JsonValue;
  }

  /** Store a copy; zero TTL expires immediately and an omitted TTL does not expire. */
  async set(key: string, value: JsonValue, ttlMs?: number, scope?: WorkflowNodeCacheScope): Promise<void> {
    this.entries.set(scopedEntryKey(key, scope), {
      value: JSON.parse(JSON.stringify(value)) as JsonValue,
      expiresAt: ttlMs === undefined ? undefined : Date.now() + ttlMs
    });
  }
}

/** Options of {@link workflowNodeCacheFromByteStore}. */
export interface WorkflowNodeCacheByteStoreOptions {
  /**
   * Prefix of every store key, as `<namespace>:<key digest>`. Use one namespace per tenant or trust scope that
   * shares a store. A non-empty, well-formed string of at most 200 characters, without a NUL. Without one, each workflow
   * has its own default namespace, `node-cache.<first 16 hex digits of the sha-256 of the workflow id>`, taken from the
   * workflow id in the key; a key that is not a workflow key goes to `node-cache`. When the run names an `orgId`, `userId`,
   * `workspaceId` or explicit `sessionId` (the `scope` of a read or write), the default namespace also carries them, as
   * `<namespace>/<first 16 hex digits of the sha-256 of the four ids>`, and the key digest covers the ids as well as the
   * key, so runs with different ids do not share entries.
   * A namespace you give is used as given, whatever the ids: a multi-tenant app whose runs name no ids sets one per tenant.
   */
  readonly namespace?: string;
}

/** Options of {@link sqliteWorkflowNodeCache}. */
export interface SqliteWorkflowNodeCacheOptions extends WorkflowNodeCacheByteStoreOptions {
  /** SQLite table of the entries: an identifier of at most 63 characters. Default `omega_node_cache`. */
  readonly table?: string;
}

const DEFAULT_NAMESPACE = "node-cache";

function optionValue(options: unknown, key: string): unknown {
  return options !== null && typeof options === "object" && Object.hasOwn(options, key) ? ownField(options, key) : undefined;
}

function checkOptions(options: unknown, allowed: readonly string[]): void {
  if (options === null || typeof options !== "object" || Array.isArray(options)) throw new TypeError("Node cache options must be an object.");
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !allowed.includes(key)) throw new TypeError(`Unknown node cache option: ${String(key)}.`);
  }
}

// encodeURIComponent throws on a lone surrogate, which would not survive as a store key.
function wellFormed(text: string): boolean {
  try { encodeURIComponent(text); return true; } catch { return false; }
}

// Keys are JSON `[workflow id, node id, input key]`; the workflow id picks the default namespace.
function workflowIdOf(key: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : undefined;
  } catch {
    return undefined;
  }
}

function scopeIdOf(scope: unknown, field: keyof WorkflowNodeCacheScope): string | null {
  const id = optionValue(scope, field);
  if (id === undefined) return null;
  if (typeof id !== "string") throw new TypeError(`A node cache scope ${field} must be a string.`);
  return id;
}

/** The canonical encoding of a read or write's scope, `[orgId, userId, workspaceId, sessionId]` (null for an unset id), or undefined for none. */
function canonicalScopeOf(scope: unknown): string | undefined {
  const ids = [scopeIdOf(scope, "orgId"), scopeIdOf(scope, "userId"), scopeIdOf(scope, "workspaceId"), scopeIdOf(scope, "sessionId")];
  // Each id is a string or null, stringified on its own: the same text as JSON.stringify of the array.
  return ids.every((id) => id === null) ? undefined : `[${ids.map((id) => (id === null ? "null" : JSON.stringify(id))).join(",")}]`;
}

/** The key with the scope bound in, as `[<scope ids>, key]`; a key without a scope is used as given. */
function scopedEntryKey(key: string, scope: unknown): string {
  const canonical = canonicalScopeOf(scope);
  return canonical === undefined ? key : `[${canonical},${JSON.stringify(key)}]`;
}

function defaultNamespaceFor(key: string, canonicalScope: string | undefined): string {
  const workflowId = workflowIdOf(key);
  const namespace = workflowId === undefined ? DEFAULT_NAMESPACE : `${DEFAULT_NAMESPACE}.${createHash("sha256").update(workflowId, "utf8").digest("hex").slice(0, 16)}`;
  // A run without ids keeps the per-workflow namespace; one with ids gets a `/` segment, which that namespace never has.
  if (canonicalScope === undefined) return namespace;
  return `${namespace}/${createHash("sha256").update(canonicalScope, "utf8").digest("hex").slice(0, 16)}`;
}

function namespaceOf(options: unknown): string | undefined {
  const namespace = optionValue(options, "namespace");
  if (namespace === undefined) return undefined;
  if (typeof namespace !== "string" || namespace.length < 1 || namespace.length > 200 || namespace.includes("\0") || !wellFormed(namespace)) {
    throw new TypeError("namespace must be a non-empty, well-formed string of at most 200 characters without a NUL.");
  }
  return namespace;
}

interface Envelope { readonly v: 1; readonly k: string; readonly e: number | null; readonly d: JsonValue }

/**
 * A {@link WorkflowNodeCache} on any {@link ByteStore}, so cached node outputs survive a restart and, with a store that
 * several processes open, are shared between replicas. Each entry is stored as `<namespace>:<sha-256 of the key>`, so a
 * key of any length fits the store's key limit. The entry holds the original key, the JSON value and the expiry time:
 * a read that fails, finds another key, an unreadable entry or an expired entry answers undefined, and removes the entry when
 * the store allows deletes. The expiry is checked on read against `Date.now()`; stores without a TTL of their own
 * keep an expired entry until it is read or overwritten. Clocks of the processes that share a store should agree.
 *
 * Without a `namespace`, each workflow id, and each set of run ids, has its own default namespace (see
 * {@link WorkflowNodeCacheByteStoreOptions}).
 * Keep one namespace per trust scope: any process that can open the store can read and write its entries.
 * Entries are stored as given, in plaintext JSON. To encrypt them, pass a `ByteStore` that encrypts on `mset` and
 * decrypts on `mget`.
 *
 * @example
 * const cache = workflowNodeCacheFromByteStore(new SqliteByteStore(database), { namespace: "orders" });
 * new AgentWorkflowRunner({ runtime, nodeCache: cache });
 */
export function workflowNodeCacheFromByteStore(store: ByteStore, options: WorkflowNodeCacheByteStoreOptions = {}): WorkflowNodeCache {
  checkOptions(options, ["namespace"]);
  const explicitNamespace = namespaceOf(options);
  const mget = store === null || typeof store !== "object" ? undefined : ownField(store, "mget");
  if (typeof mget !== "function" || typeof ownField(store, "mset") !== "function" || typeof ownField(store, "mdelete") !== "function") {
    throw new TypeError("store must be a ByteStore with mget, mset and mdelete.");
  }
  const storeKey = (key: string, scope: unknown): string => {
    if (typeof key !== "string") throw new TypeError("A node cache key must be a string.");
    if (explicitNamespace !== undefined) return `${explicitNamespace}:${createHash("sha256").update(key, "utf8").digest("hex")}`;
    // The default namespace carries a digest of the run's ids, and the entry key binds the whole scope as well.
    const canonicalScope = canonicalScopeOf(scope);
    const entryKey = canonicalScope === undefined ? key : scopedEntryKey(key, scope);
    return `${defaultNamespaceFor(key, canonicalScope)}:${createHash("sha256").update(entryKey, "utf8").digest("hex")}`;
  };
  const remove = async (stored: string): Promise<void> => {
    try {
      await store.mdelete([stored]);
    } catch {
      // Cleanup is best effort: a store that forbids deletes, or a busy database, keeps the entry, which still reads as a miss.
    }
  };
  const parse = (bytes: Uint8Array): Envelope | undefined => {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
      const expires = optionValue(parsed, "e");
      if (optionValue(parsed, "v") !== 1 || typeof optionValue(parsed, "k") !== "string" || !Object.hasOwn(parsed as object, "d")
        || (expires !== null && typeof expires !== "number")) return undefined;
      return parsed as Envelope;
    } catch {
      return undefined;
    }
  };
  return {
    async get(key, scope) {
      const stored = storeKey(key, scope);
      let bytes: Uint8Array | undefined;
      try {
        [bytes] = await store.mget([stored]);
      } catch {
        // Reads are best effort like writes and cleanup: a busy database or an unreadable row is a miss, and the node runs.
        return undefined;
      }
      if (bytes === undefined) return undefined;
      const entry = parse(bytes);
      if (entry === undefined || entry.k !== key || (entry.e !== null && Date.now() >= entry.e)) {
        await remove(stored);
        return undefined;
      }
      return entry.d;
    },
    async set(key, value, ttlMs, scope) {
      const stored = storeKey(key, scope);
      if (ttlMs !== undefined && (typeof ttlMs !== "number" || Number.isNaN(ttlMs) || ttlMs < 0)) {
        throw new RangeError("ttlMs must be a number of at least 0.");
      }
      const json = JSON.stringify(value);
      if (json === undefined) throw new TypeError("A node cache value must be JSON.");
      const expires = ttlMs === undefined || ttlMs === Infinity ? "null" : String(Date.now() + ttlMs);
      const body = `{"v":1,"k":${JSON.stringify(key)},"e":${expires},"d":${json}}`;
      await store.mset([[stored, new Uint8Array(Buffer.from(body, "utf8"))]]);
    }
  };
}

/**
 * A node cache in a SQLite database you own, for `nodeCache` of a workflow runner. Entries live in one table,
 * `omega_node_cache` by default, and survive a restart. Processes that open the same database file share them. The
 * caller opens and closes the connection. See {@link workflowNodeCacheFromByteStore} for expiry and namespaces.
 *
 * @example
 * const cache = sqliteWorkflowNodeCache(new DatabaseSync("node-cache.db"));
 * new AgentWorkflowRunner({ runtime, nodeCache: cache });
 */
export function sqliteWorkflowNodeCache(database: SqliteRecordManagerDatabase, options: SqliteWorkflowNodeCacheOptions = {}): WorkflowNodeCache {
  checkOptions(options, ["namespace", "table"]);
  const table = optionValue(options, "table");
  const namespace = namespaceOf(options);
  return workflowNodeCacheFromByteStore(
    new SqliteByteStore(database, { table: table === undefined ? "omega_node_cache" : (table as string) }),
    namespace === undefined ? {} : { namespace }
  );
}
