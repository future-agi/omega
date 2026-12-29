import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readStoreIndex, storeIndexTexts } from "./memory-store-index.js"; import { serveEmbeddingCache, type ServeMemoryStoreEmbeddingCacheSetting } from "./memory-store-embedding-cache.js";
import { cosineSimilarity, embedTextsBatched, type JsonObject, type MemoryEmbedder } from "@omega/core";
import type { StudioDevStore, StudioProject } from "@omega/studio";
import type { BridgeStoreOpItem, BridgeStoreOpRequest, BridgeStoreOpResult } from "@omega/studio-adapter-bridge";
import { refuseProviderFileId, StudioProtocolError } from "@omega/studio-protocol";
import type { ServeMount, ServeMountContext } from "./mounts/types.js";
import type { ServeStoreTarget } from "./auth/actions.js";
import { applyStorePolicy, storePolicyCeiling, STORE_POLICY_REFUSED, type ServeStorePolicy } from "./auth/store-policy.js";

/** Policy, embedding and clock options for the authenticated keyed memory store. */
export interface ServeMemoryStoreOptions extends ServeMemoryStoreEmbeddingCacheSetting {
  readonly storePolicy?: ServeStorePolicy | undefined;
  readonly embedder?: MemoryEmbedder;
  readonly clock?: () => number;
  /**
   * The served project. When it has one or more Python LangGraph bridge entries, these routes read and write the
   * project's one bridge Store (the one every entry's runs are given) instead of this server's table, so the graphs
   * and HTTP see the same items.
   */
  readonly project?: () => StudioProject;
  /** Runs `run` after `delayMs`: the retry timer of the serve-table move (default: an unref'd `setTimeout`). */
  readonly schedule?: (run: () => void, delayMs: number) => void;
  /** A number in [0, 1) for the retry jitter (default: `Math.random`). */
  readonly random?: () => number;
  /** Aborted when the server closes its store: no pass runs and no retry is scheduled after that. */
  readonly signal?: AbortSignal;
  /** How long an HTTP delete waits for the move's lock on its key before answering 503 and deleting nothing (default 30 s, the bridge call timeout). */
  readonly lockTimeoutMs?: number;
}
type BridgeStore = (request: BridgeStoreOpRequest) => Promise<BridgeStoreOpResult>;
const own = (value: unknown, key: string): unknown => {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
};
const unavailable: BridgeStore = async () => ({ status: "timeout" });
/**
 * The project's one bridge Store, or undefined to keep this server's table. Every Python LangGraph entry reaches the
 * same child and the same project Store, so the loaded entry whose id sorts first serves all requests (stable across
 * reloads). With LangGraph entries but none usable now (a reload, a load error, no Store operation), and with no
 * LangGraph entry but a bridge entry that failed to load (its framework is unknown until it loads), the answer is a
 * retryable 503, not this server's table.
 */
export function projectBridgeStore(project: StudioProject | undefined): BridgeStore | undefined {
  const bridges = (project?.entries ?? []).filter((entry) => entry.kind === "bridge");
  const langgraph = bridges.filter((entry) => own(entry, "framework") === "langgraph");
  const usable = langgraph.flatMap((entry) => {
    const store = own(own(own(own(entry, "body"), "fixture"), "app"), "bridgeStore");
    const id = own(entry, "id");
    return own(entry, "loadError") === undefined && typeof store === "function" && typeof id === "string"
      ? [{ id, store: store as BridgeStore }] : [];
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (usable.length > 0) return usable[0]!.store;
  if (langgraph.length > 0 || bridges.some((entry) => own(entry, "loadError") !== undefined)) return unavailable;
  return undefined;
}
/** The narrower of a requested prefix and a policy scope (`*` matches one label when `wildcard`); null when disjoint. */
function narrowPrefix(prefix: string[], scope: string[] | undefined, wildcard = false): string[] | null {
  if (scope === undefined) return prefix;
  const narrowed: string[] = [];
  for (let index = 0; index < Math.max(prefix.length, scope.length); index++) {
    const asked = prefix[index], owned = scope[index];
    if (owned === undefined) narrowed.push(asked!);
    else if (asked === undefined || asked === owned || (wildcard && asked === "*")) narrowed.push(owned);
    else return null;
  }
  return narrowed;
}
const bridgeView = (item: BridgeStoreOpItem) => ({ namespace: [...item.namespace], key: item.key, value: item.value,
  expiresAt: item.expiresAt, created_at: item.created_at, updated_at: item.updated_at });
type Row = {
  namespace: string; key: string; value: string; expiresAt: number | null;
  created_at: string | null; updated_at: string | null;
  ttlSeconds: number | null; indexFields: string | null; revision: string | null;
};
const ITEMS = "/studio/v1/store/items";
const NAMESPACES = "/studio/v1/store/namespaces";
const OPERATIONS = {
  GET: ["read", "getStoreItem"],
  PUT: ["update", "putStoreItem"],
  DELETE: ["delete", "deleteStoreItem"]
} as const;
const bounded = (value: unknown, bytes: number): value is string =>
  typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= bytes;
function invalid(message: string, status = 400): never {
  throw new StudioProtocolError(status === 413 ? "body_too_large" : "invalid_request", message, status);
}
function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return invalid("Request must contain valid JSON."); }
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("Expected a JSON object.");
  return value as Record<string, unknown>;
}
function namespaceParts(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 8 || !value.every((part) => bounded(part, 128))) invalid("Namespace must have up to 8 nonempty strings of at most 128 bytes.");
  return value;
}
/** The field that holds the namespace, or the prefix of a search or a listing. */
const namespaceField = (data: Record<string, unknown>, listing: boolean): unknown =>
  listing ? (data.prefix === undefined ? [] : data.prefix) : Object.hasOwn(data, "namespace_prefix") ? data.namespace_prefix : Object.hasOwn(data, "namespace") ? data.namespace : undefined;
/**
 * What the request names, for the authorization handlers: the same namespace and key that the operation then uses. Undefined when they
 * are not valid (the request is refused below) and for a listing with a `*`, which stands for any label, so no handler can check it.
 */
function storeTargetOf(data: Record<string, unknown>, listing: boolean, search: boolean): ServeStoreTarget | undefined {
  let namespace: string[];
  try { namespace = namespaceParts(namespaceField(data, listing)); } catch { return undefined; }
  if (listing && namespace.includes("*")) return undefined;
  if (search) return { namespace: [...namespace] };
  return bounded(data.key, 256) ? { namespace: [...namespace], key: data.key as string } : undefined;
}
const prefixMatches = (namespace: string[], prefix: string[], wildcard = false) =>
  namespace.length >= prefix.length && prefix.every((part, index) => part === namespace[index] || (wildcard && part === "*"));
function compareNamespaces(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.length - b.length;
}
// A nested object condition is a recursive subset, as the reference Store reads it: every key must be present and match,
// a list matches by length and order, a scalar by strict JSON equality. A missing key never matches (not even null).
// Keys are letters, digits, "_" or "-", an operator below the top-level field is refused, and the depth and size are
// bounded: the same limits the Python Store translation applies, so both Stores answer or refuse the same shapes.
const nestedKey = (key: string): boolean => key.length > 0 && [...key].every((char) => /[A-Za-z0-9_-]/u.test(char));
const NESTED_DEPTH = 8;
const NESTED_LEAVES = 64;
function nestedMatcher(condition: unknown): (actual: unknown) => boolean {
  let leaves = 0;
  const build = (node: unknown, depth: number): ((actual: unknown) => boolean) => {
    if (depth > NESTED_DEPTH) invalid("A nested store filter is at most 8 levels deep.");
    if (++leaves > NESTED_LEAVES) invalid("A nested store filter has at most 64 conditions.");
    if (Array.isArray(node)) {
      const items = node.map((item) => build(item, depth + 1));
      return (actual) => Array.isArray(actual) && actual.length === items.length && items.every((match, index) => match(actual[index]));
    }
    if (node !== null && typeof node === "object") {
      const keys = Object.keys(node);
      const fields = keys.map((key) => {
        if (key.startsWith("$")) invalid("A nested store filter compares plain values; an operator is only allowed on a top-level field.");
        if (!nestedKey(key)) invalid("A nested store filter key is letters, digits, \"_\" or \"-\".");
        return [key, build((node as Record<string, unknown>)[key], depth + 1)] as const;
      });
      return (actual) => actual !== null && typeof actual === "object" && !Array.isArray(actual)
        && fields.every(([key, match]) => Object.hasOwn(actual, key) && match((actual as Record<string, unknown>)[key]));
    }
    if (typeof node === "number" && !Number.isFinite(node)) invalid("A nested store filter number must be finite.");
    return (actual) => actual === node;
  };
  return build(condition, 1);
}
// Literal top-level fields; missing fields never match. Ordering accepts finite numbers only.
function valueFilter(filter: unknown): (value: Record<string, unknown>) => boolean {
  const predicates = Object.entries(object(filter)).map(([field, condition]) => {
    const entries = condition !== null && typeof condition === "object" && !Array.isArray(condition)
      ? Object.entries(condition) : [];
    if (condition !== null && typeof condition === "object" && !Array.isArray(condition) && !entries.some(([name]) => name.startsWith("$"))) {
      const matchNested = nestedMatcher(condition);
      return (value: Record<string, unknown>) => Object.hasOwn(value, field) && matchNested(value[field]);
    }
    const operators = entries.some(([name]) => name.startsWith("$")) ? entries : [["$eq", condition] as const];
    for (const [operator, operand] of operators) {
      if (!["$eq", "$ne", "$gt", "$gte", "$lt", "$lte"].includes(operator)) invalid("Unknown filter operator.");
      if (operator !== "$eq" && operator !== "$ne" && (typeof operand !== "number" || !Number.isFinite(operand))) {
        invalid("Ordered filter operands must be finite numbers.");
      }
    }
    return (value: Record<string, unknown>) => Object.hasOwn(value, field) && operators.every(([operator, operand]) => {
      const actual = value[field];
      if (operator === "$eq") return isDeepStrictEqual(actual, operand);
      if (operator === "$ne") return !isDeepStrictEqual(actual, operand);
      if (typeof actual !== "number" || !Number.isFinite(actual) || typeof operand !== "number") return false;
      if (operator === "$gt") return actual > operand;
      if (operator === "$gte") return actual >= operand;
      return operator === "$lt" ? actual < operand : actual <= operand;
    });
  });
  return (value) => predicates.every((predicate) => predicate(value));
}
async function body(context: ServeMountContext): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of context.req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 65_536) invalid("Request exceeds 65536 bytes.", 413);
    chunks.push(buffer);
  }
  return object(parse(Buffer.concat(chunks).toString("utf8")));
}

/**
 * Whether the Store refused for a reason that does not change: judged by status and code only, never by message text.
 * Everything else (an unknown code, timeout, failed, unsupported) is transient and stops the pass; too-large is classified by the caller.
 */
const isPermanent = (result: BridgeStoreOpResult): boolean =>
  result.status === "invalid" || (result.status === "refused" && result.code === "store_value_unsupported");
/** The shape checks a put through the HTTP routes meets in bridge mode, for a row read back from the serve table. */
function holdable(namespace: unknown, key: string, value: unknown, index: false | string[] | undefined): boolean {
  try {
    const labels = namespaceParts(namespace);
    if (labels.some((part) => part.includes(".")) || !bounded(key, 256)) return false;
    object(value);
    if (index !== undefined) readStoreIndex(index, true);
    return true;
  } catch { return false; }
}

/** Per-server authenticated keyed memory; embeddings are never persisted, and fresh on every search unless the opt-in in-process embeddingCache is set. */
export function serveMemoryStore(devStore: StudioDevStore, options: ServeMemoryStoreOptions = {}): ServeMount {
  const clock = options.clock ?? Date.now;
  const embedder = options.embedder, documentCache = serveEmbeddingCache(options.embeddingCache);
  let initialized = false;
  const ensureSchema = () => {
    if (initialized) return;
    const db = devStore.sqlite;
    db.exec("SAVEPOINT memory_store_schema");
    try {
      db.exec("CREATE TABLE IF NOT EXISTS serve_memory_items (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY(namespace, key))");
      const columns = new Set((db.prepare("PRAGMA table_info(serve_memory_items)").all() as Array<{ name: string }>).map((column) => column.name));
      // Nullable history/duration stays unknown for legacy rows; revisions prevent same-clock ABA writes.
      for (const definition of ["created_at TEXT", "updated_at TEXT", "ttl_seconds INTEGER", "index_fields TEXT", "revision TEXT"]) {
        if (!columns.has(definition.split(" ")[0]!)) db.exec(`ALTER TABLE serve_memory_items ADD COLUMN ${definition}`);
      }
      db.exec("RELEASE memory_store_schema");
    } catch (error) {
      db.exec("ROLLBACK TO memory_store_schema; RELEASE memory_store_schema");
      throw error;
    }
    initialized = true;
  };
  // Rows an earlier serve-table mode wrote move into the project Store in the BACKGROUND, single-flight per process:
  // every live row whatever the caller's scope, as written (same labels, key, value, index and exact remaining TTL).
  // No request waits for the move; requests go to the project Store as usual. A row leaves the table only after the
  // Store holds the same item (a put answered ok, or a get that returned an equal value), and only at the revision read
  // before. Kept and counted: a key the Store already holds or holds over 1 MiB (bridge-held), a put over a Store cap
  // (cap), a row the Store refuses for good or that fails the HTTP checks (refused), a row that is not JSON (unreadable),
  // a row changed during the pass (changed). A timeout, failed, an unknown refusal code, an unsupported child or an
  // exception stops the pass; it retries with exponential backoff (5 s doubling, at most 10 min, plus up to 25% jitter).
  // A put answered failed keeps its row (kept-failed) and the pass goes on; the pass then ends as stopped, so the retry runs.
  // The pass reads the table in pages of 500 rows by (namespace, key) and re-resolves the project Store every 100 rows.
  // Each key is locked from its get through its put and source-row delete; an HTTP delete of that key takes the same lock.
  // Safe across two servers on one table: get-before-put, the Store's key upsert and the revision-guarded delete.
  const schedule = options.schedule ?? ((run: () => void, delayMs: number) => { setTimeout(run, delayMs).unref(); });
  const random = options.random ?? Math.random;
  let moved = false;
  let running = false;
  let waiting = false;
  let stops = 0;
  const aborted = () => options.signal?.aborted === true;
  const lockTimeoutMs = options.lockTimeoutMs ?? 30_000;
  const PAGE = 500, RELOAD_EVERY = 100;
  // Per-key locks (namespace JSON + key) between the move and an HTTP delete.
  const held = new Map<string, Promise<void>>();
  const lockId = (namespace: string[], key: string) => JSON.stringify([namespace, key]);
  /** Takes the key's lock; with a timeout, undefined when it was not free in time (nothing is taken then). */
  async function lock(id: string, timeoutMs?: number): Promise<(() => void) | undefined> {
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    for (let current = held.get(id); current !== undefined; current = held.get(id)) {
      if (deadline === undefined) { await current; continue; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const free = await Promise.race([current.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); })]);
      clearTimeout(timer);
      if (!free && held.get(id) === current) return undefined;
    }
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    held.set(id, mine);
    return () => { if (held.get(id) === mine) held.delete(id); release(); };
  }
  type Pass = { done: true } | { done: false; reason: string; summary: string };
  async function moveRows(bridge: BridgeStore): Promise<Pass> {
    const db = devStore.sqlite;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='serve_memory_items'").get() === undefined) return { done: true };
    ensureSchema();
    type MoveRow = Pick<Row, "namespace" | "key" | "value" | "expiresAt" | "indexFields" | "revision">;
    const page = db.prepare(`SELECT namespace, key, value, expires_at AS expiresAt, index_fields AS indexFields, revision FROM serve_memory_items
      WHERE (expires_at IS NULL OR expires_at>?) AND (namespace>? OR (namespace=? AND key>?)) ORDER BY namespace, key LIMIT ${PAGE}`);
    const started = clock();
    const counts = { moved: 0, bridgeHeld: 0, cap: 0, refused: 0, unreadable: 0, changed: 0, failed: 0, expired: 0 };
    let total = 0;
    const summary = () => `rows=${total} moved=${counts.moved} kept-bridge-held=${counts.bridgeHeld} kept-cap=${counts.cap} kept-refused=${counts.refused} kept-unreadable=${counts.unreadable} kept-changed=${counts.changed} kept-failed=${counts.failed} expired=${counts.expired}`;
    const remove = (row: MoveRow) => {
      const removed = db.prepare("DELETE FROM serve_memory_items WHERE namespace=? AND key=? AND revision IS ?").run(row.namespace, row.key, row.revision);
      if (Number(removed.changes) > 0) counts.moved += 1; else counts.changed += 1;
    };
    const stop = (reason: string): Pass => ({ done: false, reason, summary: summary() });
    let after: { namespace: string; key: string } = { namespace: "", key: "" };
    for (;;) {
      const rows = page.all(started, after.namespace, after.namespace, after.key) as MoveRow[];
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!;
      for (const row of rows) {
        if (aborted()) return stop("closed");
        if (total > 0 && total % RELOAD_EVERY === 0 && projectBridgeStore(options.project?.()) !== bridge) return stop("bridge-changed");
        total += 1;
        const outcome = await moveRow(row);
        if (outcome !== undefined) return stop(outcome);
      }
    }
    if (counts.failed > 0) return stop("failed");
    if (total > 0) process.stderr.write(`omega serve: project Store move: ${summary()}\n`);
    return { done: true };
    async function moveRow(row: MoveRow): Promise<string | undefined> {
      let namespace: string[], value: JsonObject, index: false | string[] | undefined;
      try {
        namespace = JSON.parse(row.namespace) as string[];
        value = JSON.parse(row.value) as JsonObject;
        index = row.indexFields === null ? undefined : JSON.parse(row.indexFields) as false | string[];
      } catch { counts.unreadable += 1; return undefined; }
      // The default index the serve PUT stores means "no index given": the project's store.index fields apply, as for an HTTP put without one.
      if (isDeepStrictEqual(index, ["$"])) index = undefined;
      // The checks the HTTP put applies in bridge mode: a row that fails one can never be held, so it stays and is counted.
      if (!holdable(namespace, row.key, value, index)) { counts.refused += 1; return undefined; }
      const release = await lock(lockId(namespace, row.key));
      try {
        // An HTTP delete may have removed the row (or a request replaced it) since the page was read: leave it alone.
        if (db.prepare("SELECT 1 FROM serve_memory_items WHERE namespace=? AND key=? AND revision IS ?").get(row.namespace, row.key, row.revision) === undefined) { counts.changed += 1; return undefined; }
        const found = await bridge({ op: "get", namespace, key: row.key });
        if (found.status === "ok") {
          // The same item is already there (a crash between put and delete, or a put that landed after a client abort).
          // It stands in for the row only when it lives at least as long: a Store copy that expires sooner would lose the item.
          const item = found.reply.op === "get" ? found.reply.item : undefined;
          const expires = item?.expiresAt ?? null, at = clock();
          const lasts = expires === null || (row.expiresAt !== null && expires >= row.expiresAt - 1_000 && expires > at);
          if (item !== undefined && isDeepStrictEqual(item.value, value) && lasts) remove(row); else counts.bridgeHeld += 1;
          return undefined;
        }
        if (found.status === "too-large") { counts.bridgeHeld += 1; return undefined; }
        if (isPermanent(found)) { counts.refused += 1; return undefined; }
        if (found.status !== "not-found") return found.status;
        const at = clock();
        if (row.expiresAt !== null && row.expiresAt <= at) { counts.expired += 1; return undefined; }
        // No expiry stays no expiry: `ttl: null` is explicit, so a default_ttl does not apply.
        const put = await bridge({ op: "put", namespace, key: row.key, value, ...(index === undefined ? {} : { index }),
          ttl: row.expiresAt === null ? null : (row.expiresAt - at) / 60_000 });
        // A serve value is at most 64 KiB and a put reply at most 1 MiB, so too-large here is always a Store cap.
        if (put.status === "too-large") { counts.cap += 1; return undefined; }
        if (isPermanent(put)) { counts.refused += 1; return undefined; }
        // A failed put keeps this row and the pass goes on; the pass ends as stopped at the end, so the retry runs.
        if (put.status === "failed") { counts.failed += 1; return undefined; }
        if (put.status !== "ok") return put.status;
        remove(row);
        return undefined;
      } finally { release!(); }
    }
  }
  // One pass at a time. A stop logs counts and the retry delay, then schedules the next pass with the Store in use then.
  const runPass = async (bridge: BridgeStore): Promise<void> => {
    running = true;
    let outcome: Pass;
    try { outcome = await moveRows(bridge); } catch { outcome = { done: false, reason: "error", summary: "rows=unknown" }; }
    running = false;
    if (outcome.done) { moved = true; return; }
    if (aborted()) return;
    const base = Math.min(600_000, 5_000 * 2 ** Math.min(stops, 10));
    const delay = base + Math.floor(random() * base * 0.25);
    stops += 1;
    process.stderr.write(`omega serve: project Store move stopped: reason=${outcome.reason} ${outcome.summary} retry-in-ms=${delay}\n`);
    waiting = true;
    schedule(() => {
      waiting = false;
      if (aborted()) return;
      const next = projectBridgeStore(options.project?.());
      if (next !== undefined) void runPass(next);
    }, delay);
  };
  const startMove = (bridge: BridgeStore) => { if (!moved && !running && !waiting && !aborted()) void runPass(bridge); };
  return {
    name: "memory-store",
    matches: ({ pathname }) => pathname === ITEMS || pathname === `${ITEMS}/search` || pathname === NAMESPACES,
    access: () => "token",
    handle: async (context) => {
      try {
        const listing = context.pathname === NAMESPACES;
        const search = listing || context.pathname === `${ITEMS}/search`;
        const operation = search ? (context.method === "POST" ? ["search", listing ? "listStoreNamespaces" : "searchStoreItems"] as const : undefined)
          : Object.hasOwn(OPERATIONS, context.method) ? OPERATIONS[context.method as keyof typeof OPERATIONS] : undefined;
        if (operation === undefined) return context.sendError(405, "method_not_allowed", "Method not allowed.", context.cors);
        // The handlers are shown what the request names. One that cannot be read is said to be malformed only to a caller they let in.
        const data: Record<string, unknown> = Object.create(null);
        let malformed: { readonly error: unknown } | undefined;
        try {
          if (Buffer.byteLength(context.req.url ?? "") > 8_192) invalid("URL exceeds 8192 bytes.", 413);
          if (context.method === "GET" || context.method === "DELETE") {
            const params = new URL(context.req.url!, "http://store.invalid").searchParams;
            if ([...params.keys()].length !== new Set(params.keys()).size) invalid("Duplicate query parameters are not allowed.");
            Object.assign(data, Object.fromEntries(params));
            data.namespace = parse(String(data.namespace ?? ""));
          } else Object.assign(data, await body(context));
        } catch (error) { malformed = { error }; }
        const storeTarget = malformed === undefined ? storeTargetOf(data, listing, search) : undefined;
        const denial = await context.authorizeAction({
          resource: "store", action: operation[0], operationId: operation[1], ...(storeTarget === undefined ? {} : { storeTarget })
        });
        if (denial !== undefined) return context.sendError(denial, denial === 404 ? "not_found" : "forbidden", "Store access refused.", context.cors);
        const policy = options.storePolicy;
        const ceiling = policy === undefined ? undefined : storePolicyCeiling(Object.hasOwn(context, "principal") ? context.principal : undefined);
        if (malformed !== undefined) throw malformed.error;
        // A provider file id comes from the app's own code: a value stored from a request carries none.
        if (context.method === "PUT") refuseProviderFileId(data);
        const fields = listing ? ["prefix", "suffix", "max_depth", "limit", "offset"] : search ? ["namespace", "namespace_prefix", "filter", "query", "limit", "offset", "refresh_ttl"]
          : context.method === "PUT" ? ["namespace", "key", "value", "ttlSeconds", "index"]
          : context.method === "GET" ? ["namespace", "key", "refresh_ttl"] : ["namespace", "key"];
        if (Object.keys(data).some((field) => !fields.includes(field))) invalid("Unknown store request field.");
        const refresh = data.refresh_ttl;
        if (context.method === "GET" ? refresh !== undefined && refresh !== "true" && refresh !== "false"
          : refresh != null && typeof refresh !== "boolean") invalid("refresh_ttl must be a boolean (or null in search).");
        const refreshTtl = refresh === true || refresh === "true";
        // Once per request: the Store in use decides the index rule below, and the call later.
        const bridge = projectBridgeStore(options.project?.());
        const index = readStoreIndex(data.index, bridge !== undefined);
        const prefix = Object.hasOwn(data, "namespace_prefix");
        if (prefix && Object.hasOwn(data, "namespace")) invalid("Use namespace or namespace_prefix, not both.");
        const namespace = namespaceParts(namespaceField(data, listing));
        const suffix = namespaceParts(data.suffix === undefined ? [] : data.suffix);
        const matchesValue = valueFilter(data.filter === undefined ? {} : data.filter);
        const key = data.key as string;
        if (!search && !bounded(key, 256)) invalid("Key must have 1 to 256 bytes.");
        const query = data.query === undefined ? "" : data.query;
        if (typeof query !== "string" || Buffer.byteLength(query) > 2_048) invalid("Query must be a string of at most 2048 bytes.");
        const limit = data.limit === undefined ? (listing ? 100 : 10) : data.limit;
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) invalid("Limit must be an integer from 1 to 100.");
        const offset = data.offset === undefined ? 0 : data.offset;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) invalid("Offset must be a nonnegative safe integer.");
        const depth = data.max_depth === undefined ? 8 : data.max_depth;
        if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 1 || depth > 8) invalid("max_depth must be an integer from 1 to 8.");
        const ttl = data.ttlSeconds ?? null;
        if (ttl !== null && (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 1 || ttl > 31_536_000)) invalid("TTL must be null or 1 to 31536000 whole seconds.");
        if (context.method === "PUT") object(data.value);
        const scope = policy === undefined ? undefined : await applyStorePolicy(policy, ceiling!, data, {
          operationId: operation[1], resource: "store", action: operation[0], method: context.method, pathname: context.pathname
        });
        if (scope !== undefined && !listing && !prefix && !prefixMatches(namespace, scope)) {
          return context.sendError(404, "not_found", "No live item has this namespace and key.", context.cors);
        }
        const owned = scope === undefined ? "" : JSON.stringify(scope);
        const descendant = owned.slice(0, -1) + ",";
        const scopeSql = scope === undefined ? "" : " AND (namespace=? OR substr(namespace,1,length(?))=?)";
        const scopeBindings = scope === undefined ? [] : [owned, descendant, descendant];
        if (bridge !== undefined) {
          // The project Store: native labels are joined with ".", so a dotted label could not round-trip.
          if ([...namespace, ...suffix].some((part) => part.includes("."))) invalid("A LangGraph store namespace label cannot contain \".\".");
          if (search && !listing && !prefix) invalid("Search a LangGraph store with namespace_prefix.");
          if (search && offset > 10_000) invalid("Offset on a LangGraph store is at most 10000.");
          // Native filters read dotted keys as JSON paths: refuse what would change meaning. A nested object was checked by valueFilter above.
          for (const field of Object.keys(data.filter === undefined ? {} : object(data.filter))) {
            if (!/^[A-Za-z0-9_-]+$/.test(field)) invalid("A LangGraph store filter field is letters, digits, \"_\" or \"-\".");
          }
          const empty = () => context.sendJson(200, listing ? [] : { mode: "list", items: [] }, false, context.cors);
          let request: BridgeStoreOpRequest;
          if (listing) {
            const narrowed = narrowPrefix(namespace, scope, true);
            if (narrowed === null) return empty();
            request = { op: "namespaces", limit, offset, maxDepth: depth,
              ...(narrowed.length === 0 ? {} : { prefix: narrowed }), ...(suffix.length === 0 ? {} : { suffix }) };
          } else if (search) {
            const narrowed = narrowPrefix(namespace, scope);
            if (narrowed === null) return empty();
            const text = query.trim();
            request = { op: "search", namespacePrefix: narrowed, limit, offset, refreshTtl,
              ...(data.filter === undefined ? {} : { filter: object(data.filter) as JsonObject }),
              ...(text ? { query: text } : {}) };
          } else if (context.method === "PUT") {
            // ttlSeconds is whole seconds; the native Store keeps minutes. Omitted means the entry's default_ttl.
            request = { op: "put", namespace, key, value: object(data.value) as JsonObject,
              ...(Object.hasOwn(data, "ttlSeconds") ? { ttl: ttl === null ? null : ttl / 60 } : {}),
              ...(data.index === undefined || data.index === null ? {} : { index }) };
          } else request = context.method === "GET" ? { op: "get", namespace, key, refreshTtl } : { op: "delete", namespace, key };
          // The first routed request in this process starts the background move of earlier serve-table rows; none waits for it.
          startMove(bridge);
          let serveRowDeleted = false;
          let result: BridgeStoreOpResult;
          if (context.method === "DELETE") {
            // Under the key's lock (the move holds it from its get to its delete), the serve row goes first and then the Store item,
            // so the move cannot put the old row back. Past the wait bound, nothing is deleted.
            const release = await lock(lockId(namespace, key), lockTimeoutMs);
            if (release === undefined) return context.sendError(503, "store_unavailable", "The LangGraph entry's Store is busy; retry.", context.cors);
            try {
              const db = devStore.sqlite;
              if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='serve_memory_items'").get() !== undefined) {
                ensureSchema();
                const removed = db.prepare("DELETE FROM serve_memory_items WHERE namespace=? AND key=? RETURNING expires_at AS expiresAt")
                  .all(JSON.stringify(namespace), key) as Array<{ expiresAt: number | null }>;
                const at = clock();
                serveRowDeleted = removed.some((row) => row.expiresAt === null || row.expiresAt > at);
              }
              result = await bridge(request);
            } finally { release(); }
          } else if (context.method === "PUT") {
            // The move holds this key's lock from its get to its put and row delete, so a write that lands in between waits for it
            // instead of being overwritten by the older row. Past the wait bound, nothing is written.
            const release = await lock(lockId(namespace, key), lockTimeoutMs);
            if (release === undefined) return context.sendError(503, "store_unavailable", "The LangGraph entry's Store is busy; retry.", context.cors);
            try {
              result = await bridge(request);
              // Only an accepted put supersedes the serve row (matched by its stored namespace and key); a failed put changes nothing.
              if (result.status === "ok") {
                const db = devStore.sqlite;
                if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='serve_memory_items'").get() !== undefined) {
                  ensureSchema();
                  db.prepare("DELETE FROM serve_memory_items WHERE namespace=? AND key=?").run(JSON.stringify(namespace), key);
                }
              }
            } finally { release(); }
          } else result = await bridge(request);
          if (result.status === "ok") {
            const reply = result.reply;
            if (reply.op === "put" || reply.op === "get") return context.sendJson(200, bridgeView(reply.item), false, context.cors);
            if (reply.op === "delete") {
              return reply.deleted || serveRowDeleted
                ? context.sendJson(200, { deleted: true }, false, context.cors)
                : context.sendError(404, "not_found", "No live item has this namespace and key.", context.cors);
            }
            if (reply.op === "search") {
              return context.sendJson(200, { mode: reply.mode, items: reply.items.map((item) => ({ ...bridgeView(item), score: item.score ?? null })) }, false, context.cors);
            }
            if (reply.op === "namespaces") return context.sendJson(200, reply.namespaces, false, context.cors);
          }
          if (result.status === "not-found") return serveRowDeleted ? context.sendJson(200, { deleted: true }, false, context.cors) : context.sendError(404, "not_found", "No live item has this namespace and key.", context.cors);
          // The current child keeps a per-item ttl without store.ttl and does not send this code; kept as a guard for an older child.
          if (result.status === "refused" && result.code === "store_ttl_unconfigured") {
            invalid("This LangGraph entry has no store.ttl in langgraph.json, so its Store cannot expire items: omit ttlSeconds.");
          }
          if (result.status === "refused" && result.code === "store_value_unsupported") {
            invalid("The LangGraph entry's Store cannot hold this namespace or value (a reserved \"langgraph\" root, an integer beyond 64 bits or nesting deeper than 254).");
          }
          if (result.status === "refused" || result.status === "invalid") invalid("The LangGraph entry's Store refused this request.");
          if (result.status === "too-large") return context.sendError(413, "body_too_large", "The LangGraph store reply exceeds the size limit.", context.cors);
          if (result.status === "failed") return context.sendError(500, "server_error", "The memory store request failed on this server.", context.cors);
          // timeout, or a child without the Store operation: retryable. The serve table never answers once a Store is selected.
          if (result.status === "unsupported") return context.sendError(503, "store_unavailable", "The LangGraph entry's bridge child does not offer the Store operation.", context.cors);
          return context.sendError(503, "store_unavailable", "The LangGraph entry's Store is busy; retry.", context.cors);
        }
        const db = devStore.sqlite;
        ensureSchema();
        const ns = JSON.stringify(namespace);
        const now = clock();
        if (context.method === "PUT") {
          const expiresAt = ttl === null ? null : now + ttl * 1_000;
          const stamp = new Date(now).toISOString();
          const saved = db.prepare(`INSERT INTO serve_memory_items (namespace, key, value, expires_at, created_at, updated_at, ttl_seconds, index_fields, revision)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET
            value=excluded.value, expires_at=excluded.expires_at, updated_at=excluded.updated_at,
            created_at=CASE WHEN serve_memory_items.expires_at<=? THEN excluded.created_at ELSE serve_memory_items.created_at END,
            ttl_seconds=excluded.ttl_seconds, index_fields=excluded.index_fields, revision=excluded.revision RETURNING created_at, updated_at`)
            .get(ns, key, JSON.stringify(data.value), expiresAt, stamp, stamp, ttl, JSON.stringify(index), randomUUID(), now) as Pick<Row, "created_at" | "updated_at">;
          return context.sendJson(200, { namespace, key, value: data.value, expiresAt, ...saved }, false, context.cors);
        }
        const unexpired = "(expires_at IS NULL OR expires_at>?)";
        const live = `namespace=? AND ${unexpired}`;
        if (listing) {
          const paths = (db.prepare(`SELECT DISTINCT namespace FROM serve_memory_items WHERE ${unexpired}${scopeSql}`).all(now, ...scopeBindings) as Array<{ namespace: string }>)
            .map((row) => JSON.parse(row.namespace) as string[])
            .filter((path) => prefixMatches(path, namespace, true) && prefixMatches(path.slice(-suffix.length), suffix, true));
          const unique = [...new Set(paths.map((path) => JSON.stringify(path.slice(0, depth))))]
            .map((path) => JSON.parse(path) as string[]).sort(compareNamespaces);
          return context.sendJson(200, unique.slice(offset, offset + limit), false, context.cors);
        }
        if (context.method === "DELETE") {
          const deleted = Number(db.prepare(`DELETE FROM serve_memory_items WHERE ${live} AND key=?`).run(ns, now, key).changes) > 0;
          return deleted
            ? context.sendJson(200, { deleted: true }, false, context.cors)
            : context.sendError(404, "not_found", "No live item has this namespace and key.", context.cors);
        }
        const selection = `SELECT namespace, key, value, expires_at AS expiresAt, created_at, updated_at,
          ttl_seconds AS ttlSeconds, index_fields AS indexFields, revision FROM serve_memory_items WHERE ${prefix ? unexpired : live}`;
        const rows = (db.prepare(selection + scopeSql + (search ? " ORDER BY key, namespace" : " AND key=?"))
          .all(...(prefix ? [now] : [ns, now]), ...scopeBindings, ...(search ? [] : [key])) as Row[])
          .filter((row) => (!prefix || prefixMatches(JSON.parse(row.namespace), namespace)) && matchesValue(JSON.parse(row.value)));
        const view = (row: Row) => ({ namespace: JSON.parse(row.namespace), key: row.key, value: JSON.parse(row.value),
          expiresAt: row.expiresAt, created_at: row.created_at, updated_at: row.updated_at });
        const refreshed = (row: Row, at: number) => {
          if (refreshTtl && row.ttlSeconds !== null && row.expiresAt !== null && row.expiresAt > at) {
            const expiresAt = at + row.ttlSeconds * 1_000;
            const changed = db.prepare(`UPDATE serve_memory_items SET expires_at=?
              WHERE namespace=? AND key=? AND revision IS ? AND expires_at IS ? AND expires_at>?`)
              .run(expiresAt, row.namespace, row.key, row.revision, row.expiresAt, at).changes;
            if (Number(changed) > 0) row.expiresAt = expiresAt;
          }
          return view(row);
        };
        if (!search) {
          const row = rows[0];
          const at = clock();
          if (row === undefined || (row.expiresAt !== null && row.expiresAt <= at)) return context.sendError(404, "not_found", "No live item has this namespace and key.", context.cors);
          return context.sendJson(200, refreshed(row, at), false, context.cors);
        }
        const text = query.trim();
        const mode = text ? (embedder === undefined ? "lexical" : "semantic") : "list";
        let scores: Array<number | null> = rows.map((row) => text ? Number(row.value.toLowerCase().includes(text.toLowerCase())) : null);
        const fieldsToEmbed = mode === "semantic" ? rows.flatMap((row, index) =>
          storeIndexTexts(JSON.parse(row.value), readStoreIndex(JSON.parse(row.indexFields ?? "null"))).map((text) => ({ text, index }))) : [];
        if (mode === "semantic") scores.fill(-Infinity);
        if (text && embedder !== undefined && fieldsToEmbed.length > 0) {
          try {
            const identity = embedder.id;
            const pass = documentCache?.open(embedder, identity, fieldsToEmbed.map((field) => [rows[field.index]!.namespace, field.text] as const)); const documents = await (pass?.documents ?? embedTextsBatched(embedder, fieldsToEmbed.map((field) => field.text), "document"));
            const queries = await embedTextsBatched(embedder, [text], "query");
            const q = queries[0]!.vector;
            const unusable = [...documents, ...queries].some(({ vector, degraded }) => {
              const norm = vector.reduce((sum, value) => sum + value * value, 0);
              return degraded === true || vector.length !== q.length || !vector.every(Number.isFinite) || !Number.isFinite(norm) || norm <= 0;
            });
            if (unusable || embedder.id !== identity) { pass?.refuse(queries[0]!); throw new Error("Unusable embedding space."); } pass?.commit();
            fieldsToEmbed.forEach(({ index }, i) => {
              scores[index] = Math.max(scores[index]!, cosineSimilarity(q, documents[i]!.vector));
            });
          } catch { return context.sendError(503, "embedding_unavailable", "Semantic embeddings are unavailable; no semantic results were returned.", context.cors); }
        }
        const visibleAt = clock();
        const items = rows.map((row, index) => ({ row, score: scores[index] ?? null }))
          .filter(({ row, score }) => (row.expiresAt === null || row.expiresAt > visibleAt)
            && (mode !== "lexical" || (score ?? 0) > 0) && (mode !== "semantic" || Number.isFinite(score)))
          .sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(offset, offset + limit)
          .map(({ row, score }) => ({ ...refreshed(row, visibleAt), score }));
        context.sendJson(200, { mode, items }, false, context.cors);
      } catch (error) {
        if (context.res.headersSent || context.res.destroyed) return;
        if (error === STORE_POLICY_REFUSED) context.sendError(403, "forbidden", "Store access refused.", context.cors);
        else if (error instanceof StudioProtocolError) context.sendJson(error.status, error.toJSON(), false, context.cors);
        else context.sendError(500, "server_error", "The memory store request failed on this server.", context.cors);
      } finally { context.req.resume(); }
    }
  };
}
