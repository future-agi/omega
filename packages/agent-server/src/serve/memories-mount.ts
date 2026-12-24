import { createHash, randomUUID } from "node:crypto";
import { eraseOwnedMemories, isMemoryConnector, type JsonObject, type MemoryRecord, type MemoryScope, type MemoryScopeIdentity, type MemoryStore } from "@omega/core";
import type { StudioDevStore } from "@omega/studio";
import { refuseProviderFileId, StudioProtocolError } from "@omega/studio-protocol";
import type { ServePrincipal } from "./auth/actions.js";
import { applyStorePolicy, storePolicyCeiling, STORE_POLICY_REFUSED, type ServeStorePolicy } from "./auth/store-policy.js";
import type { ServeMount, ServeMountContext } from "./mounts/types.js";

type Entry = {
  id: string; memoryId: string; namespace: string[]; identity: MemoryScopeIdentity; scope: MemoryScope;
  metadata: JsonObject; created_at: string; updated_at: string; history: JsonObject[];
  /** Set once a DELETE removed the memory and its texts, and while the row waits for the rest of the erase. */
  erasing?: true;
};
const LOG_NOT_CLEARED = "Another connection still reads the server's database, so its write-ahead log could not be cleared.";
const ROUTE = /^\/v1\/memories(?:\/([^/]+)(\/history)?)?$/;
const ownField = (value: unknown, key: string): unknown => value !== null && typeof value === "object"
  ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
function invalid(message: string, status = 400): never {
  throw new StudioProtocolError(status === 413 ? "body_too_large" : "invalid_request", message, status);
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid("Expected a JSON object.");
  return value as Record<string, unknown>;
}
function text(value: unknown, max = 32_768): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > max) invalid("Invalid string or string length.");
  return value;
}
async function body(context: ServeMountContext): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  let parsed: Record<string, unknown>;
  for await (const chunk of context.req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((size += buffer.length) > 65_536) invalid("Request exceeds 65536 bytes.", 413);
    chunks.push(buffer);
  }
  try {
    parsed = object(JSON.parse(Buffer.concat(chunks).toString("utf8"), (_key, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) invalid("Invalid JSON number.");
      return value;
    }));
  } catch { return invalid("Request must contain a valid JSON object."); }
  refuseProviderFileId(parsed);
  return parsed;
}
function content(data: Record<string, unknown>): string {
  const value = ownField(data, "text"), messages = ownField(data, "messages");
  if (value !== undefined) {
    if (messages !== undefined) invalid("Use text or messages, not both.");
    return text(value);
  }
  if (typeof messages === "string") return text(messages);
  if (!Array.isArray(messages) || messages.length === 0) invalid("Provide text or nonempty messages.");
  return text(messages.map(message => text(ownField(object(message), "content"))).join("\n"));
}
type Primitive = string | number | boolean | null;
const IDENTITY_FIELDS = ["user_id", "agent_id", "run_id"] as const;
const PAGE = /^[1-9][0-9]{0,6}$/;
const unsupportedFilter = (): never => invalid("Unsupported memory filter.");
const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
/** Lifts identity ids out of a search `filters` object so policy and principal checks see them as top-level fields.
 * Supported: user_id, agent_id, run_id (strings), metadata equality, and one level of AND. Anything else is refused. */
function liftFilters(raw: Record<string, unknown>): { data: Record<string, unknown>; metadata: Array<[string, Primitive]> } {
  const data: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) if (key !== "filters") data[key] = ownField(raw, key);
  const filters = ownField(raw, "filters");
  if (filters === undefined) return { data, metadata: [] };
  if (!plain(filters)) return unsupportedFilter();
  const clauses: Array<Record<string, unknown>> = [filters];
  const conjunction = ownField(filters, "AND");
  if (Object.keys(filters).includes("AND")) {
    if (!Array.isArray(conjunction) || conjunction.length === 0 || conjunction.length > 32) return unsupportedFilter();
    for (const clause of conjunction as unknown[]) {
      if (!plain(clause) || Object.keys(clause).includes("AND")) return unsupportedFilter();
      clauses.push(clause);
    }
  }
  const metadata: Array<[string, Primitive]> = [];
  const ids: Array<[(typeof IDENTITY_FIELDS)[number], string]> = [];
  for (const clause of clauses) {
    for (const key of Object.keys(clause)) {
      if (key === "AND" && clause === filters) continue;
      if (key === "metadata") {
        const constraints = ownField(clause, key);
        if (!plain(constraints)) return unsupportedFilter();
        for (const name of Object.keys(constraints)) {
          const expected = ownField(constraints, name);
          if (expected !== null && typeof expected !== "string" && typeof expected !== "number" && typeof expected !== "boolean") return unsupportedFilter();
          metadata.push([name, expected]);
        }
      } else if ((IDENTITY_FIELDS as readonly string[]).includes(key)) {
        const id = ownField(clause, key);
        if (typeof id !== "string") return unsupportedFilter();
        ids.push([key as (typeof IDENTITY_FIELDS)[number], id]);
      } else return unsupportedFilter();
    }
  }
  for (const [field, id] of ids) {
    const named = ownField(data, field);
    if (named !== undefined && typeof named === "string" && named !== id) invalid("Conflicting memory identity filter.");
    if (named === undefined || typeof named === "string") data[field] = id;
  }
  return { data, metadata };
}
const view = (entry: Entry, record: MemoryRecord) => ({ id: entry.id, memory: record.content,
  metadata: entry.metadata, created_at: entry.created_at, updated_at: entry.updated_at });

/** Opt-in host store. SQLite retains stable REST ids/history; Omega stores the searchable content.
 * One server serializes requests. The two stores are not a distributed transaction: share neither
 * this index nor its backing store between independent writers without external serialization.
 * Deployment-token callers are administrators; custom-auth users are bound to their own principal.
 */
export function serveMemories(devStore: StudioDevStore, store: MemoryStore, policy?: ServeStorePolicy): ServeMount {
  let initialized = false;
  let tail = Promise.resolve();
  const db = devStore.sqlite;
  const load = async (entry: Entry) => (await store.list(entry.scope, { identity: entry.identity })).find(row => row.id === entry.memoryId);
  const save = (owner: string, entry: Entry) => scrubbed(() => db.prepare("INSERT INTO serve_mem0_items (id, owner, entry) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET entry=excluded.entry")
    .run(entry.id, owner, JSON.stringify(entry)));
  const remove = (id: string) => db.prepare("DELETE FROM serve_mem0_items WHERE id=?").run(id);
  /** Runs a write whose freed bytes are overwritten, so that a text a row no longer holds does not stay in the file. */
  function scrubbed(run: () => void): void {
    const before = Number(Object.values((db.prepare("PRAGMA secure_delete").all()[0] ?? {}) as Record<string, unknown>)[0] ?? 0);
    db.exec("PRAGMA secure_delete = ON");
    try { run(); } finally { if (before !== 1) db.exec(`PRAGMA secure_delete = ${before === 2 ? "FAST" : "OFF"}`); }
  }
  /** Empties the write-ahead log, which holds rows as they were. `false` when another connection still needs it; it is not waited for. */
  function logCleared(): boolean {
    const wait = Number(Object.values((db.prepare("PRAGMA busy_timeout").all()[0] ?? {}) as Record<string, unknown>)[0] ?? 0);
    db.exec("PRAGMA busy_timeout = 50");
    try {
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all()[0] as { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
      return row !== undefined && Number(row.busy) === 0 && Number(row.log) === Number(row.checkpointed);
    } catch { return false; } finally { db.exec(`PRAGMA busy_timeout = ${Math.trunc(wait)}`); }
  }
  /**
   * Erases the memories of `items`, which have one identity, with the texts they had before their updates (those records carry the
   * item's id as a tag). Answers per item whether the memory is gone, and why the erase is not confirmed.
   */
  const erase = async (items: readonly Entry[]): Promise<ReadonlyMap<string, { readonly deleted: boolean; readonly reason?: string }>> => {
    const byMemory = new Map(items.map(item => [item.memoryId, item])), byId = new Map(items.map(item => [item.id, item]));
    const records = new Map<string, Entry>(); // which item a record belongs to
    const erasures = await eraseOwnedMemories(store, items[0]!.identity, record => {
      const item = byMemory.get(record.id) ?? record.tags.map(tag => byId.get(tag)).find(found => found !== undefined);
      if (item !== undefined) records.set(record.id, item);
      return item !== undefined;
    });
    const logged = new Set((isMemoryConnector(store) ? await store.listOperations() : []).flatMap(({ before, after }) => [before, after])
      .flatMap(copy => { const tags = ownField(copy, "tags"); return Array.isArray(tags) ? tags as unknown[] : []; }));
    return new Map(items.map(item => {
      const own = erasures.filter(entry => records.get(entry.recordId) === item), left = own.find(entry => !entry.erased);
      const deleted = item.erasing === true || own.some(entry => entry.recordId === item.memoryId && entry.recordDeleted);
      const reason = left !== undefined ? left.reason ?? "The store could not confirm the erase."
        : logged.has(item.id) ? "The store's change history still holds an earlier text of this memory." : undefined;
      return [item.id, { deleted, ...(reason !== undefined ? { reason } : {}) }];
    }));
  };
  // Whatever order the fields were written in (a request may or may not name user_id).
  const identityKey = ({ identity }: Entry) => Object.keys(identity).sort().map(field => `${field}=${JSON.stringify(String(ownField(identity, field)))}`).join("&");
  const byIdentity = (items: readonly Entry[]) => {
    const groups = new Map<string, Entry[]>();
    for (const item of items) { const key = identityKey(item); groups.set(key, [...(groups.get(key) ?? []), item]); }
    return groups;
  };
  return {
    name: "memories", matches: ({ pathname }) => ROUTE.test(pathname), access: () => "token",
    handle: async context => {
      let release: (() => void) | undefined;
      const missing = () => context.sendError(404, "not_found", "No memory has this id or scope.", context.cors);
      try {
        if (!context.tokenAccepted) return context.sendError(401, "unauthorized", "Authentication required.", context.cors);
        const match = ROUTE.exec(context.pathname)!;
        const search = match[1] === "search" && !match[2], history = Boolean(match[2]);
        // Authorize the raw route shape before parsing caller-supplied identifiers.
        const itemRoute = match[1] !== undefined && !search;
        const method = context.method;
        if (!(search ? method === "POST" : history ? method === "GET" : !itemRoute
          ? ["GET", "POST", "DELETE"].includes(method) : ["GET", "PUT", "DELETE"].includes(method))) {
          return context.sendError(405, "method_not_allowed", "Method not allowed.", context.cors);
        }
        const action = method === "DELETE" ? "delete" : search || (method === "GET" && !itemRoute) ? "search"
          : method === "GET" ? "read" : "update";
        const operationId = action === "delete" ? "deleteStoreItem" : action === "search" ? "searchStoreItems"
          : action === "read" ? "getStoreItem" : "putStoreItem";
        const operation: Parameters<ServeStorePolicy>[0]["operation"] = { resource: "store", action, operationId, method, pathname: context.pathname };
        const denial = await context.authorizeAction(operation);
        if (denial !== undefined) return context.sendError(denial, denial === 404 ? "not_found" : "forbidden", "Store access refused.", context.cors);
        const principal = ownField(context, "principal") as ServePrincipal | undefined;
        const ceiling = policy === undefined ? undefined : storePolicyCeiling(principal);
        let id: string | undefined;
        try { id = itemRoute ? decodeURIComponent(match[1]!) : undefined; }
        catch { invalid("Invalid memory id."); }
        if (id !== undefined) text(id, 256);
        const user = ownField(principal, "kind") === "user" ? text(ownField(principal, "id"), 256) : undefined;
        const owner = JSON.stringify(user === undefined ? ["token"] : ["user", user]);
        // Node sets `url` as an own field of the IncomingMessage; read it as one.
        const requestUrl = ownField(context.req, "url");
        if (typeof requestUrl !== "string") invalid("Missing request URL.");
        if (Buffer.byteLength(requestUrl) > 8_192) invalid("URL exceeds 8192 bytes.", 413);
        const params = new URL(requestUrl, "http://memories.invalid").searchParams;
        if ([...params.keys()].length !== new Set(params.keys()).size) invalid("Duplicate query parameters are not allowed.");
        const reading = method === "GET" || method === "DELETE";
        if (!reading && params.size > 0) invalid("Use JSON body fields, not query parameters.");
        const listing = method === "GET" && !itemRoute;
        const raw = reading ? Object.fromEntries(params) : await body(context);
        const fields = method === "PUT" ? ["text", "metadata"]
          : search ? ["query", "user_id", "agent_id", "run_id", "limit", "filters", "top_k", "threshold"]
          : listing ? ["user_id", "agent_id", "run_id", "page", "page_size"]
          : reading ? ["user_id", "agent_id", "run_id"] : ["messages", "text", "user_id", "agent_id", "run_id", "metadata"];
        if (Object.keys(raw).some(field => !fields.includes(field))) invalid("Unknown memory request field.");
        const { data, metadata: metadataFilters } = search ? liftFilters(raw) : { data: raw, metadata: [] };
        const filters: MemoryScopeIdentity = Object.fromEntries(([ ["user_id", "ownerId"], ["agent_id", "agentId"], ["run_id", "sessionId"] ] as const)
          .flatMap(([field, key]) => ownField(data, field) === undefined ? [] : [[key, text(ownField(data, field), 256)]]));
        const namespace = policy === undefined ? ["memories"] : await applyStorePolicy(policy, ceiling!,
          { ...data, ...(id === undefined ? {} : { id }) }, operation);
        if (user !== undefined && ownField(filters, "ownerId") !== undefined && ownField(filters, "ownerId") !== user) return missing();
        const writing = method === "PUT" || (method === "POST" && !search);
        const hasText = ownField(data, "text") !== undefined, hasMetadata = ownField(data, "metadata") !== undefined;
        if (method === "PUT" && !hasText && !hasMetadata) invalid("Provide text or metadata.");
        const value = writing && !(method === "PUT" && !hasText) ? content(data) : undefined;
        const metadata = hasMetadata ? object(ownField(data, "metadata")) as JsonObject : {};
        const query = search ? text(ownField(data, "query"), 2_048) : "";
        const topK = ownField(data, "top_k"), namedLimit = ownField(data, "limit");
        if (topK !== undefined && namedLimit !== undefined) invalid("Use limit or top_k, not both.");
        const limit = topK !== undefined ? topK : namedLimit ?? 10;
        if (search && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)) invalid("Limit must be an integer from 1 to 100.");
        const threshold = ownField(data, "threshold");
        if (threshold !== undefined && (typeof threshold !== "number" || !Number.isFinite(threshold))) invalid("Threshold must be a finite number.");
        const pageText = ownField(data, "page"), sizeText = ownField(data, "page_size");
        const paged = pageText !== undefined || sizeText !== undefined;
        const page = pageText === undefined ? 1 : Number(pageText), pageSize = sizeText === undefined ? 100 : Number(sizeText);
        if (paged && ((pageText !== undefined && !PAGE.test(pageText as string)) || (sizeText !== undefined && !PAGE.test(sizeText as string))
          || pageSize > 1000)) invalid("Page must be a positive integer and page_size an integer from 1 to 1000.");
        if (method === "DELETE" && id === undefined && Object.keys(filters).length === 0) invalid("Bulk deletion requires an identity filter.");
        const previous = tail;
        tail = new Promise<void>(resolve => { release = resolve; });
        await previous;
        if (!initialized) {
          db.exec("CREATE TABLE IF NOT EXISTS serve_mem0_items (id TEXT PRIMARY KEY, owner TEXT NOT NULL, entry TEXT NOT NULL)");
          initialized = true;
        }
        const entries = (db.prepare("SELECT entry FROM serve_mem0_items WHERE owner=?" + (id === undefined ? "" : " AND id=?") + " ORDER BY rowid")
          .all(owner, ...(id === undefined ? [] : [id])) as Array<{ entry: string }>).map(row => JSON.parse(row.entry) as Entry)
          .filter(entry => namespace.every((part, index) => entry.namespace[index] === part)
            && Object.entries(filters).every(([key, expected]) => ownField(entry.identity, key) === expected)
            && metadataFilters.every(([key, expected]) => ownField(entry.metadata, key) === expected)
            && (method === "DELETE" || ownField(entry, "erasing") !== true));
        const entry = entries[0];
        if (id !== undefined && entry === undefined) return missing();
        if (writing) {
          const before = entry !== undefined && method === "PUT" ? await load(entry) : undefined;
          if (method === "PUT" && before === undefined) return missing();
          const old = method === "PUT" ? entry : undefined;
          const publicId = old?.id ?? randomUUID();
          const scope = old?.scope ?? (ownField(filters, "sessionId") !== undefined ? "session" : ownField(filters, "agentId") !== undefined ? "agent" : "user");
          const identity = old?.identity ?? { ...filters, ...(user === undefined ? {} : { ownerId: user }),
            ...(scope === "user" && ownField(filters, "ownerId") === undefined && user === undefined ? { ownerId: "deployment-token" } : {}),
            orgId: createHash("sha256").update(JSON.stringify(["serve-mem0", owner, namespace])).digest("hex") };
          const nextMetadata = old !== undefined && !hasMetadata ? old.metadata : metadata;
          const saved = await store.put({ ...identity, scope, content: value ?? before!.content, tags: [publicId], importance: 0.5,
            metadata: { mem0: nextMetadata } });
          const event = old === undefined ? "ADD" : "UPDATE";
          const next: Entry = { id: publicId, memoryId: saved.id, namespace: old?.namespace ?? namespace, identity, scope,
            metadata: nextMetadata, created_at: old?.created_at ?? saved.createdAt, updated_at: saved.updatedAt,
            history: [...(old?.history ?? []), { id: randomUUID(), memory_id: publicId, event,
              old_memory: before?.content ?? null, new_memory: saved.content, created_at: saved.updatedAt }] };
          try {
            save(owner, next);
            if (old !== undefined && saved.id !== old.memoryId && !await store.delete(old.memoryId, { identity: old.identity, redactContent: true })) throw new Error("Replacement refused.");
          } catch (error) {
            if (old === undefined) remove(publicId); else save(owner, old);
            if (saved.id !== old?.memoryId) await store.delete(saved.id, { identity });
            throw error;
          }
          return context.sendJson(200, { results: [{ id: publicId, memory: saved.content, event }] }, false, context.cors);
        }
        if (method === "DELETE") {
          let deleted = 0;
          const unfinished: Array<{ id: string; reason: string }> = [], finished: string[] = [];
          for (const group of byIdentity(entries).values()) {
            const done = await erase(group);
            for (const item of group) {
              const { deleted: gone, reason } = done.get(item.id)!;
              if (gone) deleted++;
              if (reason === undefined) finished.push(item.id); else unfinished.push({ id: item.id, reason });
              // The row keeps its id, with no text, until the erase is confirmed, so that the same DELETE can finish it.
              if (gone || reason === undefined) scrubbed(() => save(owner, { ...item, metadata: {}, history: [], erasing: true }));
            }
          }
          if (finished.length > 0 && !logCleared()) unfinished.push(...finished.splice(0).map(item => ({ id: item, reason: LOG_NOT_CLEARED })));
          for (const item of finished) remove(item);
          if (id !== undefined && deleted === 0 && unfinished.length === 0) return missing();
          return context.sendJson(200, { deleted: id === undefined ? deleted : deleted > 0,
            ...(unfinished.length > 0 ? { erased: false, unfinished } : {}) }, false, context.cors);
        }
        if (search) {
          // Only authorized index entries reach retrieval, including its embedding/ranking hooks.
          if (entries.length === 0) return context.sendJson(200, { results: [] }, false, context.cors);
          const groups = byIdentity(entries);
          const results: Array<ReturnType<typeof view> & { score: number }> = [];
          // Merge by lexicographic serialized identity, concatenating each native ranked sequence.
          // Native scores need not be monotonic; preserve row order and apply the global limit last.
          for (const [, group] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
            const allowed = new Map(group.map(item => [item.memoryId, item]));
            const rows = await store.search({ ...group[0]!.identity, text: query, scopes: [...new Set(group.map(item => item.scope))],
              tags: group.map(item => item.id), limit: limit as number });
            for (const row of rows) {
              const item = allowed.get(row.record.id);
              if (item !== undefined && (threshold === undefined || row.score >= (threshold as number))) results.push({ ...view(item, row.record), score: row.score });
            }
          }
          return context.sendJson(200, { results: results.slice(0, limit as number) }, false, context.cors);
        }
        if (id !== undefined) {
          const record = await load(entry!);
          if (record === undefined) return missing();
          return context.sendJson(200, history ? entry!.history : view(entry!, record), false, context.cors);
        }
        const results: Array<ReturnType<typeof view>> = [];
        for (const item of paged ? entries.slice((page - 1) * pageSize, page * pageSize) : entries) {
          const record = await load(item);
          if (record !== undefined) results.push(view(item, record));
        }
        context.sendJson(200, paged ? { count: entries.length, page, page_size: pageSize, results } : { count: entries.length, results }, false, context.cors);
      } catch (error) {
        if (context.res.headersSent || context.res.destroyed) return;
        if (error === STORE_POLICY_REFUSED) context.sendError(403, "forbidden", "Store access refused.", context.cors);
        else if (error instanceof StudioProtocolError) context.sendJson(error.status, error.toJSON(), false, context.cors);
        else context.sendError(500, "server_error", "The memory store request failed on this server.", context.cors);
      } finally { release?.(); context.req.resume(); }
    }
  };
}
