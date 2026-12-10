import { DEFAULT_RECALL_RETRIEVAL } from "../default-recall-retrieval.js";
import { ownCopy, ownField } from "../internal/own-fields.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector, type MemoryStore } from "../stores/memory.js";
import type { JsonObject, MemoryRecord, MemoryRetrievalPolicy, MemoryScope } from "../types.js";

/**
 * Mem0 identity selectors mapped to owner, agent and session IDs. Filter-taking facade methods require at least one;
 * ID-only methods (get, update, delete, history) use the supplied store's authority without identity filters.
 */
export interface Mem0Filters {
  readonly user_id?: string;
  readonly agent_id?: string;
  readonly run_id?: string;
}
/**
 * Identity filters and optional metadata for adding literal memories. `add` stores the text as given. Inference is not
 * supported: extract facts first (`extractMemoryCascade`, `createConversationFactWriter`) and add them with `infer: false`.
 */
export interface Mem0AddOptions extends Mem0Filters {
  readonly metadata?: JsonObject;
  /** No extraction or reconciliation: true is refused before any write. */
  readonly infer?: false;
}
/** Identity filters, an optional result-count limit and an optional retrieval policy for Mem0 search. */
export interface Mem0SearchOptions extends Mem0Filters {
  readonly limit?: number;
  /**
   * The retrieval policy sent to the store. Without an own data value, search sends a copy of
   * {@link DEFAULT_RECALL_RETRIEVAL}, the store keys of the agent runtime's default recall profile. A policy given here
   * replaces that default whole; it is not merged with it. Pass `{}` for the store's own defaults: keyword scoring blended
   * with vector scores when the store has an embedder or a vector source, and keyword scoring alone without one.
   * An own `undefined` counts as absent. Any other value must be a plain object; an accessor or an inherited value is ignored.
   */
  readonly retrieval?: MemoryRetrievalPolicy;
}
/** Role-labelled text accepted as a message by the Mem0 facade. */
export interface Mem0Message { readonly role: string; readonly content: string }
/** Mem0-shaped memory text, metadata, timestamps, and a score that is null outside scored search results. */
export interface Mem0Result {
  readonly id: string;
  readonly memory: string;
  readonly score: number | null;
  readonly metadata: JsonObject;
  readonly created_at: string;
  readonly updated_at: string;
}
/**
 * The result of `Mem0Memory.update`. `replaced_id` is null when the record kept its id, and the previous id when the
 * store replaced the record under a new one.
 */
export interface Mem0UpdateResult extends Mem0Result {
  /** The id the record had before the update when the store replaced it under a new id, or null when it kept its id. */
  readonly replaced_id: string | null;
}
/** An ADD, UPDATE, or DELETE history entry with nullable before/after text and a creation timestamp. */
export interface Mem0HistoryEntry {
  readonly id: string;
  readonly memory_id: string;
  readonly event: "ADD" | "UPDATE" | "DELETE";
  readonly old_memory: string | null;
  readonly new_memory: string | null;
  readonly created_at: string;
}

type Identity = { ownerId?: string; agentId?: string; sessionId?: string };
const IDS = [["user_id", "ownerId"], ["agent_id", "agentId"], ["run_id", "sessionId"]] as const;
function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${field} must be a non-empty string`);
  return value;
}
function select(filters: Mem0Filters, extra: readonly string[] = []): { scope: MemoryScope; identity: Identity } {
  if (filters === null || typeof filters !== "object" || Array.isArray(filters)) throw new TypeError("Expected scope filters");
  for (const key of Object.keys(filters)) {
    if (!IDS.some(([name]) => name === key) && !extra.includes(key)) throw new TypeError(`Unsupported Mem0 option: ${key}`);
  }
  const identity: Identity = Object.create(null) as Identity;
  for (const [name, field] of IDS) {
    const value = ownField(filters, name);
    if (value !== undefined) identity[field] = text(value, name);
  }
  if (Object.keys(identity).length === 0) throw new TypeError("At least one user_id, agent_id or run_id is required");
  return { scope: identity.sessionId !== undefined ? "session" : identity.agentId !== undefined ? "agent" : "user", identity };
}
function matches(record: MemoryRecord, identity: Identity): boolean {
  return IDS.every(([, field]) => {
    const wanted = ownField(identity, field);
    return wanted === undefined || ownField(record, field) === wanted;
  });
}
function result(record: MemoryRecord, score: number | null = null): Mem0Result {
  const row = ownCopy(record);
  return { id: row.id, memory: row.content, score, metadata: structuredClone(row.metadata ?? {}),
    created_at: row.createdAt, updated_at: row.updatedAt };
}
function render(input: string | readonly Mem0Message[]): string {
  if (typeof input === "string") return text(input, "text");
  if (!Array.isArray(input)) throw new TypeError("Expected text or non-empty messages");
  const length = ownField(input, "length")!;
  if (length === 0) throw new TypeError("Expected text or non-empty messages");
  const lines: string[] = [];
  for (let index = 0; index < length; index += 1) {
    if (!Object.hasOwn(input, index)) throw new TypeError("Expected a message object at every array position");
    const message: unknown = ownField(input, index);
    if (message === null || typeof message !== "object") throw new TypeError("Expected a message object");
    lines.push(`${text(ownField(message, "role"), "role")}: ${text(ownField(message, "content"), "content")}`);
  }
  return text(lines.join("\n"), "text");
}
function snapshotText(snapshot: JsonObject | undefined): string | null {
  const value = snapshot == null ? undefined : ownField(snapshot, "content");
  return typeof value === "string" ? value : null;
}

/**
 * Opt-in, in-process Mem0-shaped API; not an authentication boundary or wire-compatible client.
 * ID-only methods retain the supplied store's authority. Use an appropriately isolated store.
 * Search sends the default recall store keys unless the call passes its own `retrieval`. On an `InMemoryMemoryStore` or a
 * `FileMemoryStore`, update edits the record in place and keeps its id; on any other store it writes a replacement under a
 * new id and deletes the original (`replaced_id` names the old id). History requires the store's listOperations capability.
 */
export class Mem0Memory {
  constructor(private readonly store: MemoryStore) {}

  async add(input: string | readonly Mem0Message[], options: Mem0AddOptions): Promise<Mem0Result[]> {
    const selected = select(options, ["metadata", "infer"]);
    const infer = ownField(options, "infer");
    if (infer !== undefined && infer !== false) {
      throw new TypeError("Mem0 inference is unsupported by this class; extract facts first with extractMemoryCascade or "
        + "createConversationFactWriter, then call add with infer: false");
    }
    const content = render(input), metadata = ownField(options, "metadata");
    if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) {
      throw new TypeError("metadata must be a JSON object");
    }
    const saved = await ownField(this.store, "put")!.call(this.store, {
      scope: selected.scope, ...selected.identity, content, tags: [], importance: 0.5,
      ...(metadata === undefined ? {} : { metadata: structuredClone(metadata) })
    });
    return [result(saved)];
  }

  async search(query: string, options: Mem0SearchOptions): Promise<Mem0Result[]> {
    const selected = select(options, ["limit", "retrieval"]), limit = ownField(options, "limit");
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new TypeError("limit must be a positive safe integer");
    const given = Object.getOwnPropertyDescriptor(options, "retrieval");
    let retrieval: MemoryRetrievalPolicy = { ...DEFAULT_RECALL_RETRIEVAL };
    if (given !== undefined && "value" in given && given.value !== undefined) {
      const value: unknown = given.value;
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("retrieval must be a plain object");
      retrieval = value as MemoryRetrievalPolicy;
    }
    const hits = await ownField(this.store, "search")!.call(this.store, {
      text: text(query, "query"), scopes: [selected.scope], ...selected.identity, retrieval,
      ...(limit === undefined ? {} : { limit })
    });
    // Exact supplied-id filters can narrow native visibility; never refill or rerank the store's cut.
    return hits.filter((hit) => matches(ownField(hit, "record")!, selected.identity))
      .map((hit) => result(ownField(hit, "record")!, ownField(hit, "score")!));
  }

  private async records(filters: Mem0Filters): Promise<MemoryRecord[]> {
    const selected = select(filters);
    return (await ownField(this.store, "list")!.call(this.store, selected.scope, { identity: selected.identity }))
      .filter((row) => matches(row, selected.identity));
  }

  private async record(id: string): Promise<MemoryRecord | undefined> {
    text(id, "id");
    return (await ownField(this.store, "list")!.call(this.store)).find((row) => ownField(row, "id") === id);
  }

  async get(id: string): Promise<Mem0Result | null> {
    const row = await this.record(id);
    return row === undefined ? null : result(row);
  }

  async get_all(filters: Mem0Filters): Promise<Mem0Result[]> {
    return (await this.records(filters)).map((row) => result(row));
  }

  /**
   * Replace a memory's text. On an `InMemoryMemoryStore` or a `FileMemoryStore` the store edits the record in place
   * (same id and creation time, one `record.update` in history, the write gate applied) and `replaced_id` is null.
   * On any other store this is a non-atomic put-then-delete: the result carries a new id and `replaced_id` is the old
   * one; on delete failure the replacement is kept and its id is reported for recovery.
   */
  async update(id: string, content: string): Promise<Mem0UpdateResult> {
    text(content, "text");
    const row = await this.record(id);
    if (row === undefined) throw new Error(`Unknown memory: ${id}`);
    if (this.store instanceof InMemoryMemoryStore || this.store instanceof FileMemoryStore) {
      const edited = await this.store.update(id, { content });
      if (edited === undefined) throw new Error(`Unknown memory: ${id}`);
      return { ...result(edited), replaced_id: null };
    }
    const { id: _id, createdAt: _created, updatedAt: _updated, ...input } = ownCopy(row);
    const saved = await ownField(this.store, "put")!.call(this.store, { ...input, content });
    try {
      if (!await this.delete(id)) throw new Error("Original record was not deleted");
    } catch (cause) {
      throw new Error(`Mem0 update wrote replacement ${ownField(saved, "id")} but could not delete ${id}`, { cause });
    }
    return { ...result(saved), replaced_id: id };
  }

  async delete(id: string): Promise<boolean> {
    return ownField(this.store, "delete")!.call(this.store, text(id, "id"));
  }

  /** Sequential, non-atomic, and not an audit-log erasure. */
  async delete_all(filters: Mem0Filters): Promise<number> {
    let deleted = 0;
    for (const row of await this.records(filters)) if (await this.delete(ownField(row, "id")!)) deleted += 1;
    return deleted;
  }

  async history(id: string): Promise<Mem0HistoryEntry[]> {
    text(id, "id");
    const list = ownField(this.store as Partial<MemoryConnector>, "listOperations");
    if (typeof list !== "function") throw new Error("Mem0 history requires listOperations on the supplied store");
    return (await list.call(this.store, { memoryId: id })).flatMap((operation) => {
      const op = ownCopy(operation);
      let event: Mem0HistoryEntry["event"];
      switch (op.kind) {
        case "record.put": {
          const metadata = ownCopy(op.metadata), repair = metadata["tenantIdRepair"];
          // Native repair is a same-ID put; its before digest survives snapshot redaction.
          event = op.before !== undefined || typeof metadata["beforeSha256"] === "string"
            || (repair !== null && typeof repair === "object" && !Array.isArray(repair)) ? "UPDATE" : "ADD";
          break;
        }
        case "record.delete": event = "DELETE"; break;
        case "record.update":
        case "record.temporal":
        case "record.consolidate": event = "UPDATE"; break;
        default: return []; // Block/link/snapshot events are not record mutations.
      }
      return [{ id: op.id, memory_id: id, event,
        old_memory: snapshotText(op.before), new_memory: snapshotText(op.after), created_at: op.createdAt }];
    });
  }
}
