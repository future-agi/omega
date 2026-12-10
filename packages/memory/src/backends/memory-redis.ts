import {
  admittedMemoryRecords, memoryCallerMayDeleteId, memoryCallerList, memoryCallerQuery, memoryCallerRecord, memoryAdministratorRecord, memoryOperationActor, memoryVectorSearchRequest, resolveMemoryTenancy, type MemoryTenancy,
  createMemoryRecord,
  resolveMemoryRetrievalPlan,
  MemoryGistCache,
  searchAdmittedMemory,
  type MemoryConnectorDescriptor,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryStoreMutationOptions, type MemoryDeleteOptions, type MemoryListOptions
} from "../stores/memory.js";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
import { embedTextsBatched, memoryRecordEmbeddingText, type MemoryEmbedder } from "../embedding.js";
import { resolveStoreEmbedder } from "../memory-embedding-default.js";
import { createMemoryGraphRecall, resolveMemoryGraphSearchOptions, type MemoryGraphRecall } from "../memory-graph-recall.js";
import { resolveMemoryLexicalSearchOptions, type MemoryLexicalRecall } from "../memory-lexical-recall.js";
import { resolveStoreLexicalRecall } from "../memory-lexical-default.js";
import { resolveStoreSelector } from "../memory-selection-default.js";
import type { MemorySelector } from "../memory-selection.js";
import { createRedisRespClient, type RedisClientOptions, type RedisCommandClient, type RedisReply } from "./memory-redis-client.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * THE FOURTH EXTERNAL MEMORY BACKEND: records and vectors in Redis, chosen for field share — Redis
 * is the most widely deployed piece of infrastructure on mem0's vector-store list
 * (`mem0/vector_stores/redis.py`), and the one most likely to already be running in the room.
 *
 * Same law, same bar, same rule as the pgvector/Qdrant/Chroma drivers: **store strings, not
 * structures.** Records live in a hash field as the exact `JSON.stringify(record)` bytes; exact
 * float64 vectors live in a per-embedder hash as JSON strings nothing can renumber (round-trip
 * verified against a live redis:7: `0.12345678901234568` and `1e-9` came back byte-identical).
 * `search` loads every record, admits, resolves the four legs and calls the identical
 * `searchMemoryRecords` — the backend serves candidates and vectors and NEVER ranks.
 *
 * One honest difference from mem0's Redis integration, stated rather than discovered: mem0's
 * driver requires Redis Stack (the RediSearch module's `FT.CREATE`/`FT.SEARCH` VSS path). This
 * driver runs against ANY Redis-protocol server — no modules — because the ranking law is
 * in-process and the backend's job is exact storage. The cost is that retrieval is exact-only:
 * there is no `"ann"` mode here yet; an ANN arm via `FT.SEARCH` on servers that have it is future
 * work and a driver that grows it must keep exact as the byte-identical default.
 *
 * ## Key shape (all under one injectable prefix, default `omega_memory`)
 *
 *  - `{prefix}:records`  — hash, field = record id, value = the record's exact JSON string.
 *  - `{prefix}:seq`      — hash, field = record id, value = insertion sequence (decimal string).
 *  - `{prefix}:vectors:{embedderId}` — hash per embedder space, field = record id, value = the
 *    exact float64 vector as a JSON string. A row from another embedder is in another hash — the
 *    space rule the other drivers enforce with an `embedder_id` filter falls out of the keying.
 *  - `{prefix}:spaces`   — set of embedder-space names that ever indexed here, so `delete` can
 *    clean a record's vectors out of every space, not only the current embedder's.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record (`HGETALL`), exactly as the other three drivers do and for the
 *    same measured reason: a scope-filtered load deletes the intermediate nodes multi-hop
 *    traversal routes through. ~1MB `HGETALL` verified intact against a live daemon.
 *  - Insertion order is a `seq` this process assigns and re-learns at `open` — single-writer, the
 *    same stance as Qdrant/Chroma; pgvector's `bigserial` is the answer past that.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 */

export interface RedisStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to open a Redis-protocol (RESP) connection configured by `redis`. */
  readonly client?: RedisCommandClient;
  /**
   * Options for the default RESP connection. Ignored when `client` is supplied.
   *
   * @default {}
   */
  readonly redis?: RedisClientOptions;
  /**
   * Key prefix, so two tenants can share a server without sharing keys.
   *
   * @default "omega_memory"
   */
  readonly keyPrefix?: string;
}

/** Fields per HSET/HMGET request — the same bound, same reason as the other drivers' WRITE_CHUNK. */
const WRITE_CHUNK = 200;

/** Redis-backed record and vector store using prefixed hashes and stored sequence numbers for record order. */
export class RedisMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "redis";

  private readonly client: RedisCommandClient;
  private readonly prefix: string;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(client: RedisCommandClient, private readonly options: RedisStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.prefix = ownField(options, "keyPrefix") ?? "omega_memory";
    const embedder = resolveStoreEmbedder(options.embedder);
    if (embedder !== undefined) {
      this.embedder = embedder;
    }
    if (options.embeddingWeight !== undefined) {
      this.embeddingWeight = options.embeddingWeight;
    }
    if (options.graph !== undefined && options.graph !== false) {
      this.graphRecall = createMemoryGraphRecall(options.graph === true ? {} : options.graph);
    }
    const lexicalRecall = resolveStoreLexicalRecall(options.lexical);
    if (lexicalRecall !== undefined) {
      this.lexicalRecall = lexicalRecall;
    }
    const selector = resolveStoreSelector(options.selector); this.selectionOff = options.selector === null;
    if (selector !== undefined) {
      this.selector = selector;
    }
  }

  static async open(options: RedisStoreOptions = {}): Promise<RedisMemoryStore> {
    const client = ownField(options, "client") ?? createRedisRespClient(ownField(options, "redis") ?? {});
    try {
      const store = new RedisMemoryStore(client, options);
      await store.learnSequence();
      return store;
    } catch (error) {
      // `open` never returned the store, so nothing else can close the connection it made. A client
      // the caller passed in stays open: closing it is the caller's call.
      if (ownField(options, "client") === undefined) {
        await client.close?.().catch(() => undefined);
      }
      throw error;
    }
  }

  private recordsKey(): string {
    return `${this.prefix}:records`;
  }
  private seqKey(): string {
    return `${this.prefix}:seq`;
  }
  private vectorsKey(): string {
    return `${this.prefix}:vectors:${this.embedder?.id ?? "unknown"}`;
  }
  /** The set of embedder-space names that ever indexed under this prefix — what lets `delete`
   * clean a record's vectors out of EVERY space, not only the current one. */
  private spacesKey(): string {
    return `${this.prefix}:spaces`;
  }

  private async learnSequence(): Promise<void> {
    const flat = asFlatHash(await this.client.send("HGETALL", this.seqKey()));
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const id = flat[i];
      const seq = Number(flat[i + 1]);
      if (typeof id === "string" && Number.isFinite(seq)) {
        this.seqById.set(id, seq);
        this.nextSeq = Math.max(this.nextSeq, seq + 1);
      }
    }
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return {
      // Exact-only, stated in the type: no ANN mode exists to advertise. See the module header.
      retrievalMode: "exact",
      capabilities: {
        backend: "vector",
        keywordSearch: true,
        vectorSearch: true,
        entityLinking: this.graphRecall !== undefined,
        relationGraph: this.graphRecall !== undefined,
        sharedBlocks: false,
        operationLog: false,
        versionedSnapshots: false,
        restorableSnapshots: false,
        transactions: false
      }
    };
  }

  async put(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, _opts?: MemoryStoreMutationOptions): Promise<MemoryRecord> {
    memoryOperationActor(_opts == null ? undefined : ownField(_opts, "actor"), "put"); return this.putExact(createMemoryRecord(memoryCallerRecord(record, this.tenancy), this.options)); // S4c round 3: the options' own actor (P-POLL B2), its ids through the one boundary; multi-tenant: a record naming no orgId is refused first
  }

  /** Persist a record EXACTLY as given — the migration/replication half of the contract. The
   * record is the hash VALUE, one string Redis round-trips byte-for-byte; it is never parsed and
   * re-serialized between here and `loadAll`. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq; a new one is next — same rule as the other three drivers.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.send("HSET", this.recordsKey(), record.id, JSON.stringify(record));
    await this.client.send("HSET", this.seqKey(), record.id, String(seq));
    return record;
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    // memoryCallerList reads the options once and, in a multi-tenant store, refuses a call with no identity before loadAll().
    return memoryCallerList(options, async () => (await this.loadAll()).filter((record) => scope === undefined || record.scope === scope), this.tenancy, scope);
  }

  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, opts, () => this.loadAll(), this.tenancy))) {
      return false;
    }
    const removed = await this.client.send("HDEL", this.recordsKey(), id);
    await this.client.send("HDEL", this.seqKey(), id);
    // Every embedder space that ever indexed here is registered in `{prefix}:spaces`; delete
    // cleans the id out of ALL of them. Cleaning only the current space would leave a stale
    // vector that a re-put of the same id under the other embedder would serve without re-embedding
    // — the exact class the F-stored-perturb falsifier exists to catch.
    const spaces = await this.client.send("SMEMBERS", this.spacesKey());
    for (const space of Array.isArray(spaces) ? spaces : []) {
      if (typeof space === "string") {
        await this.client.send("HDEL", `${this.prefix}:vectors:${space}`, id);
      }
    }
    this.seqById.delete(id);
    return removed === 1;
  }

  /** The identical retrieval law, over records that happen to live in Redis — the same body as the
   * pgvector, Qdrant and Chroma drivers, which is the seam's whole claim. */
  async search(given: MemoryQuery, selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number }): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy), records = await this.loadAll(); // multi-tenant: the query is checked first
    const admitted = admittedMemoryRecords(records, query);
    const embedding = await resolveMemoryVectorSearchOptions(this, query, admitted, this.embeddingWeight);
    const plan = resolveMemoryRetrievalPlan(query);
    const graph = await resolveMemoryGraphSearchOptions(this.graphRecall, query, records, admitted, {
      ...(plan?.graphDepth !== undefined ? { depth: plan.graphDepth } : {}),
      ...(plan?.graphWeight !== undefined ? { weight: plan.graphWeight } : {})
    });
    const lexical = resolveMemoryLexicalSearchOptions(this.lexicalRecall, query, records, admitted);
    return searchAdmittedMemory(records, admitted, query, {
      embedding,
      graph,
      lexical,
      embedder: this.embedder,
      gistCache: this.gistCache,
      selector: this.selectionOff ? undefined : this.selector, selection: this.selectionOff ? undefined : selection, reload: () => this.loadAll()
    });
  }

  private async loadAll(): Promise<MemoryRecord[]> {
    const flat = asFlatHash(await this.client.send("HGETALL", this.recordsKey()));
    const rows: { seq: number; record: MemoryRecord }[] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const id = flat[i];
      const value = flat[i + 1];
      if (typeof id !== "string" || typeof value !== "string") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id !== "string" || typeof record.content !== "string" || typeof ownField(record, "scope") !== "string") {
        continue;
      }
      // HGETALL order is the hash table's, i.e. noise; `seq` restores the insertion order the
      // scorer's tie-breaking observes. A record whose seq row is missing sorts last, determinately.
      rows.push({ seq: this.seqById.get(record.id) ?? Number.MAX_SAFE_INTEGER, record: record as MemoryRecord });
    }
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * chunked, degraded-refusing. The space rule is carried by the KEY: another embedder's vectors
   * live in another hash entirely, so a stale-space row cannot even be seen, let alone served. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const knownReply = await this.client.send("HKEYS", this.vectorsKey());
    const known = new Set(Array.isArray(knownReply) ? knownReply.filter((key): key is string => typeof key === "string") : []);
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    const rows: string[] = [];
    let count = 0;
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      rows.push(record.id, JSON.stringify(result.vector));
      count += 1;
    }
    for (let start = 0; start < rows.length; start += WRITE_CHUNK * 2) {
      const chunk = rows.slice(start, start + WRITE_CHUNK * 2);
      if (chunk.length > 0) {
        await this.client.send("HSET", this.vectorsKey(), ...chunk);
      }
    }
    if (count > 0) {
      await this.client.send("SADD", this.spacesKey(), this.embedder.id ?? "unknown");
    }
    return count;
  }

  /** Serve the embedding leg from Redis. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector. The admitted-id filter is pushed down as the `HMGET` field
   * list — Redis returns null placeholders for absent fields, and only the admitted ids are ever
   * asked for. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const matches: { id: string; vector: number[] }[] = [];
    for (let start = 0; start < request.recordIds.length; start += WRITE_CHUNK) {
      const ids = request.recordIds.slice(start, start + WRITE_CHUNK);
      const values = await this.client.send("HMGET", this.vectorsKey(), ...ids);
      if (!Array.isArray(values)) {
        continue;
      }
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        const value = values[i];
        if (typeof id !== "string" || typeof value !== "string") {
          continue;
        }
        let vector: unknown;
        try {
          vector = JSON.parse(value);
        } catch {
          continue;
        }
        if (Array.isArray(vector) && vector.every((component) => typeof component === "number")) {
          matches.push({ id, vector });
        }
      }
    }
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

/** HGETALL parses to a flat [field, value, field, value, …] array in RESP2. Anything else is an
 * empty hash or a protocol surprise; both read as empty. */
function asFlatHash(reply: RedisReply): RedisReply[] {
  return Array.isArray(reply) ? reply : [];
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
