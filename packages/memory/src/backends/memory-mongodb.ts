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
import type { BsonDocument, BsonValue } from "./memory-mongodb-bson.js";
import { createMongoWireClient, type MongoClientOptions, type MongoCommandClient } from "./memory-mongodb-client.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

// The transport's shapes are part of this backend's public surface (injectable client, options),
// re-exported here so the barrel carries the backend as ONE line.
export { createMongoWireClient, MongoFrameParser, encodeOpMsg, type MongoClientOptions, type MongoCommandClient, type MongoWireReply } from "./memory-mongodb-client.js";
export { decodeBsonDocument, encodeBsonDocument, type BsonDocument, type BsonValue } from "./memory-mongodb-bson.js";

/**
 * THE MONGODB MEMORY BACKEND: records and vectors in MongoDB, reached over a hand-rolled
 * OP_MSG wire client (`memory-mongodb-client.ts`) — chosen over the two dishonest alternatives:
 * the `mongodb`+`bson` SDK is the dependency class the product boundary refuses, and the Atlas
 * Data API (the only supported data-plane REST) was deprecated and sunset in September 2025, so a
 * "SaaS REST" driver would target a dead surface. This driver runs against ANY mongod ≥ 3.6,
 * unauthenticated or SCRAM-SHA-256.
 *
 * Same law, same bar, same rule as the pgvector/Qdrant/Chroma/Redis drivers: **store strings, not
 * structures.** A record is ONE exact `JSON.stringify(record)` string in a `record` field; exact
 * float64 vectors are JSON strings in a `vector` field. BSON never carries a float the ranking law
 * reads, so BSON double round-tripping is not even a risk surface. `search` loads every record,
 * admits, resolves the four legs and calls the identical `searchMemoryRecords` — the backend
 * serves candidates and vectors and NEVER ranks. Mem0's MongoDB integration, for contrast, ranks
 * server-side via Atlas `$vectorSearch` and requires Atlas; this driver's retrieval is exact-only
 * (`"ann"` via Atlas Search is future work and must keep exact as the byte-identical default).
 *
 * ## Collection shape (all under one injectable prefix, default `omega_memory`)
 *
 *  - `{prefix}_records` — `{ _id: recordId, record: <exact JSON string>, seq: <int> }`.
 *  - `{prefix}_vectors` — `{ space: embedderId, rid: recordId, vector: <exact JSON string> }`,
 *    upserted on `{space, rid}`. ONE collection for every embedder space (the space rule the Redis
 *    driver carries in its key names lives in a field here), which is why `delete` needs no spaces
 *    registry: a single `{rid}`-filtered delete cleans the record out of EVERY space at once.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record (`find` + `getMore`), exactly as the other four drivers do and
 *    for the same measured reason: a scope-filtered load deletes the intermediate nodes multi-hop
 *    traversal routes through.
 *  - Insertion order is a `seq` this process assigns and re-learns at `open` — single-writer, the
 *    Redis/Qdrant/Chroma stance. Sorting is done HERE from the learned map (missing seq sorts
 *    last, determinately), not server-side, because MongoDB sorts missing fields FIRST ascending
 *    and the drivers' rule is the opposite.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 */

export interface MongoStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to open a MongoDB wire-protocol connection configured by `mongo`. */
  readonly client?: MongoCommandClient;
  /**
   * Options for the default wire client. Ignored when {@link client} is supplied.
   *
   * @default {}
   */
  readonly mongo?: MongoClientOptions;
  /**
   * The database the store's collections live in.
   *
   * @default "omega_memory"
   */
  readonly database?: string;
  /**
   * Collection-name prefix, so two tenants can share a database without sharing collections.
   *
   * @default "omega_memory"
   */
  readonly collectionPrefix?: string;
}

/** Statements per write command / ids per `$in` — the same bound, same reason as the other drivers'
 * WRITE_CHUNK. */
const WRITE_CHUNK = 200;
/** Documents per `find`/`getMore` batch. The corpus is paged, never assumed to fit one batch. */
const READ_BATCH = 1000;

/** MongoDB-backed memory store with record/vector collections and configurable local recall legs. */
export class MongoDbMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "mongodb";

  private readonly client: MongoCommandClient;
  private readonly database: string;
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

  private constructor(client: MongoCommandClient, private readonly options: MongoStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.database = ownField(options, "database") ?? "omega_memory";
    this.prefix = ownField(options, "collectionPrefix") ?? "omega_memory";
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

  static async open(options: MongoStoreOptions = {}): Promise<MongoDbMemoryStore> {
    const client = ownField(options, "client") ?? createMongoWireClient(ownField(options, "mongo") ?? {});
    try {
      const store = new MongoDbMemoryStore(client, options);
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

  private recordsCollection(): string {
    return `${this.prefix}_records`;
  }
  private vectorsCollection(): string {
    return `${this.prefix}_vectors`;
  }
  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  /** Page an entire result set: `find` + `getMore` until the server reports cursor id 0. */
  private async findAll(collection: string, filter: Record<string, unknown>, projection?: Record<string, unknown>): Promise<BsonDocument[]> {
    const docs: BsonDocument[] = [];
    let reply = await this.client.command(this.database, {
      find: collection,
      filter,
      ...(projection !== undefined ? { projection } : {}),
      batchSize: READ_BATCH
    });
    for (;;) {
      const cursor = reply.cursor as BsonDocument | undefined;
      const batch = (cursor?.firstBatch ?? cursor?.nextBatch) as BsonValue[] | undefined;
      for (const doc of Array.isArray(batch) ? batch : []) {
        if (doc !== null && typeof doc === "object" && !Array.isArray(doc) && !(doc instanceof Uint8Array)) {
          docs.push(doc);
        }
      }
      const id = cursor?.id;
      if (typeof id !== "bigint" || id === 0n) {
        return docs;
      }
      reply = await this.client.command(this.database, { getMore: id, collection, batchSize: READ_BATCH });
    }
  }

  /** `ok: 1` with `writeErrors` is a reply, not a transport failure — so the STORE refuses it.
   * A swallowed write error here would read exactly like an empty memory store later. */
  private assertWriteClean(reply: BsonDocument, operation: string): void {
    const errors = reply.writeErrors;
    if (Array.isArray(errors) && errors.length > 0) {
      const first = errors[0];
      const message = first !== null && typeof first === "object" && !Array.isArray(first) ? (first as BsonDocument).errmsg : undefined;
      throw new Error(`mongodb: ${operation} reported a write error: ${typeof message === "string" ? message : JSON.stringify(first)}`);
    }
  }

  private async learnSequence(): Promise<void> {
    const rows = await this.findAll(this.recordsCollection(), {}, { seq: 1 });
    for (const row of rows) {
      const id = row._id;
      const seq = Number(row.seq);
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
   * record is ONE string field MongoDB round-trips byte-for-byte; it is never parsed and
   * re-serialized between here and `loadAll`. Replacement-style upsert on `_id`. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq; a new one is next — same rule as the other four drivers.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    const reply = await this.client.command(this.database, {
      update: this.recordsCollection(),
      updates: [{ q: { _id: record.id }, u: { _id: record.id, record: JSON.stringify(record), seq }, upsert: true }]
    });
    this.assertWriteClean(reply, "putExact");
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
    const reply = await this.client.command(this.database, {
      delete: this.recordsCollection(),
      deletes: [{ q: { _id: id }, limit: 1 }]
    });
    this.assertWriteClean(reply, "delete");
    // ONE rid-filtered delete (limit 0 = all matches) cleans the id out of EVERY embedder space —
    // the spaces registry the Redis driver needs is unnecessary here because every space shares one
    // collection. Leaving another space's row behind is the stale-vector class F-stored-perturb exists
    // to catch.
    const vectors = await this.client.command(this.database, {
      delete: this.vectorsCollection(),
      deletes: [{ q: { rid: id }, limit: 0 }]
    });
    this.assertWriteClean(vectors, "delete vectors");
    this.seqById.delete(id);
    return Number(reply.n ?? 0) === 1;
  }

  /** The identical retrieval law, over records that happen to live in MongoDB — the same body as
   * the pgvector, Qdrant, Chroma and Redis drivers, which is the seam's whole claim. */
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
    const docs = await this.findAll(this.recordsCollection(), {});
    const rows: { seq: number; record: MemoryRecord }[] = [];
    for (const doc of docs) {
      const value = doc.record;
      if (typeof value !== "string") {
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
      // Natural collection order is storage noise; the learned `seq` restores the insertion order
      // the scorer's tie-breaking observes. A record whose seq is unknown sorts last, determinately.
      rows.push({ seq: this.seqById.get(record.id) ?? Number.MAX_SAFE_INTEGER, record: record as MemoryRecord });
    }
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * chunked, degraded-refusing. The space rule is carried by the `space` FIELD: an upsert keyed on
   * `{space, rid}` can never overwrite another embedder's row. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const knownRows = await this.findAll(this.vectorsCollection(), { space: this.space() }, { rid: 1 });
    const known = new Set(knownRows.map((row) => row.rid).filter((rid): rid is string => typeof rid === "string"));
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    const updates: Record<string, unknown>[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      updates.push({
        q: { space: this.space(), rid: record.id },
        u: { space: this.space(), rid: record.id, vector: JSON.stringify(result.vector) },
        upsert: true
      });
    }
    for (let start = 0; start < updates.length; start += WRITE_CHUNK) {
      const chunk = updates.slice(start, start + WRITE_CHUNK);
      if (chunk.length > 0) {
        const reply = await this.client.command(this.database, { update: this.vectorsCollection(), updates: chunk });
        this.assertWriteClean(reply, "indexVectors");
      }
    }
    return updates.length;
  }

  /** Serve the embedding leg from MongoDB. Declines (⇒ in-process fallback) without an embedder,
   * an admitted set, or a query vector. The admitted-id filter is pushed down as a `$in` list in
   * the embedder's own space; only admitted ids are ever asked for. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const byId = new Map<string, string>();
    for (let start = 0; start < request.recordIds.length; start += WRITE_CHUNK) {
      const ids = request.recordIds.slice(start, start + WRITE_CHUNK);
      const rows = await this.findAll(this.vectorsCollection(), { space: this.space(), rid: { $in: [...ids] } });
      for (const row of rows) {
        if (typeof row.rid === "string" && typeof row.vector === "string") {
          byId.set(row.rid, row.vector);
        }
      }
    }
    // Matches follow the REQUEST's id order, not collection order — deterministic by construction.
    const matches: { id: string; vector: number[] }[] = [];
    for (const id of request.recordIds) {
      const value = byId.get(id);
      if (value === undefined) {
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

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
