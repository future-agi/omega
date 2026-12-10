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
import {
  createCassandraCqlClient,
  type CassandraClientOptions,
  type CassandraCqlClient
} from "./memory-cassandra-client.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * APACHE CASSANDRA AS A MEMORY BACKEND — on mem0's own vector-store list (`cassandra` is one of
 * its 25 keys), reached over the hand-rolled bounded CQL v4 client beside this module rather than
 * the boundary-refused `cassandra-driver` tree.
 *
 * Same law, same bar, same rule as the pgvector/Qdrant/Chroma/Redis/Mongo drivers: **store
 * strings, not structures.** The record is one text column holding the exact
 * `JSON.stringify(record)` bytes; exact float64 vectors are text columns holding JSON strings
 * nothing can renumber. `search` loads every record under the prefix, admits, resolves the four
 * legs and calls the identical `searchMemoryRecords` — the backend serves candidates and vectors
 * and NEVER ranks. Cassandra's own typed columns (its 5.0 `vector<float, n>` type included) are
 * deliberately unused: a float32 ANN column is freight the byte-identical law cannot read, and the
 * seam where an `"ann"` mode would go is `retrievalMode`, declared non-byte-identical like every
 * other driver's.
 *
 * ## Schema (fixed tables in an injectable keyspace; tenancy by a bound `prefix` column)
 *
 *  - `{keyspace}.omega_records (prefix, id, record, seq)` — PRIMARY KEY (prefix, id). `record` is
 *    the exact JSON string; `seq` is the insertion sequence as a decimal string (the Redis
 *    driver's exact shape, one column over).
 *  - `{keyspace}.omega_vectors (prefix, space, id, vec)` — PRIMARY KEY ((prefix, space), id). A
 *    row from another embedder is in another PARTITION — the space rule the other drivers enforce
 *    with a filter falls out of the partition key.
 *  - `{keyspace}.omega_spaces (prefix, space)` — every embedder space that ever indexed under the
 *    prefix, so `delete` can clean a record's vectors out of EVERY space (the composite partition
 *    key makes "delete from all spaces" impossible without enumerating them first).
 *
 * The keyspace name is interpolated into DDL (bound values cannot carry identifiers), so it is
 * validated against the identifier grammar at `open`; the prefix only ever travels as a bound
 * value and may be any string. All columns are text — the whole wire codec stays UTF-8 bytes.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record under the prefix (single-partition SELECT), exactly as the other
 *    drivers do and for the same measured reason; there is no paging, and a corpus past the
 *    server's frame limits fails with a sentence, never a truncation.
 *  - Insertion order is a `seq` this process assigns and re-learns at `open` — single-writer, the
 *    Redis/Qdrant/Chroma stance; pgvector's `bigserial` is the answer past that.
 *  - Consistency is ONE, replication `SimpleStrategy`/RF1 in the DDL this module owns — the
 *    single-node deployment the docker suite measures. A real cluster brings its own keyspace (the
 *    DDL is `IF NOT EXISTS`) and its own injected client if it wants QUORUM.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 */

export interface CassandraStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to open a CQL connection configured by `cassandra`. */
  readonly client?: CassandraCqlClient;
  /**
   * Options for the default CQL connection. Ignored when `client` is supplied.
   *
   * @default {}
   */
  readonly cassandra?: CassandraClientOptions;
  /**
   * Keyspace that holds the store's three tables. It is written into DDL, so it must match
   * `[A-Za-z_][A-Za-z0-9_]{0,47}`, or `open` throws. When the keyspace is missing, `open` creates it with
   * `SimpleStrategy` and a replication factor of 1; create it yourself first for a real cluster.
   *
   * @default "omega_memory"
   */
  readonly keyspace?: string;
  /**
   * Row prefix, so two tenants can share a keyspace without sharing rows. It is always sent as a bound value,
   * never written into a statement, so any string is safe.
   *
   * @default "omega_memory"
   */
  readonly keyPrefix?: string;
}

/** Ids per SELECT ... IN (...) chunk — the same bound, same reason as the other drivers' WRITE_CHUNK. */
const CHUNK = 200;

const KEYSPACE_GRAMMAR = /^[a-z_][a-z0-9_]{0,47}$/i;

/** Cassandra-backed memory and vector storage using shared memory admission and ranking. */
export class CassandraMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "cassandra";

  private readonly client: CassandraCqlClient;
  private readonly keyspace: string;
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

  private constructor(client: CassandraCqlClient, private readonly options: CassandraStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.keyspace = ownField(options, "keyspace") ?? "omega_memory";
    if (!KEYSPACE_GRAMMAR.test(this.keyspace)) {
      throw new Error(`cassandra: keyspace ${JSON.stringify(this.keyspace)} is not a plain identifier — it is interpolated into DDL, so the grammar is enforced instead of escaped`);
    }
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

  static async open(options: CassandraStoreOptions = {}): Promise<CassandraMemoryStore> {
    const client = ownField(options, "client") ?? createCassandraCqlClient(ownField(options, "cassandra") ?? {});
    try {
      const store = new CassandraMemoryStore(client, options);
      const ks = store.keyspace;
      await client.execute(
        `CREATE KEYSPACE IF NOT EXISTS ${ks} WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}`
      );
      await client.execute(`CREATE TABLE IF NOT EXISTS ${ks}.omega_records (prefix text, id text, record text, seq text, PRIMARY KEY (prefix, id))`);
      await client.execute(
        `CREATE TABLE IF NOT EXISTS ${ks}.omega_vectors (prefix text, space text, id text, vec text, PRIMARY KEY ((prefix, space), id))`
      );
      await client.execute(`CREATE TABLE IF NOT EXISTS ${ks}.omega_spaces (prefix text, space text, PRIMARY KEY (prefix, space))`);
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

  private table(name: "omega_records" | "omega_vectors" | "omega_spaces"): string {
    return `${this.keyspace}.${name}`;
  }
  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  private async learnSequence(): Promise<void> {
    const result = await this.client.execute(`SELECT id, seq FROM ${this.table("omega_records")} WHERE prefix = ?`, [this.prefix]);
    if (result.kind !== "rows") {
      return;
    }
    for (const [id, seqText] of result.rows) {
      const seq = Number(seqText);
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
   * record is one text cell, the exact JSON string; it is never parsed and re-serialized between
   * here and `loadAll`. An INSERT is an upsert in Cassandra, which is precisely the semantics
   * `putExact` wants. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq; a new one is next — same rule as the sibling drivers.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.execute(`INSERT INTO ${this.table("omega_records")} (prefix, id, record, seq) VALUES (?, ?, ?, ?)`, [
      this.prefix,
      record.id,
      JSON.stringify(record),
      String(seq)
    ]);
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
    // Cassandra's DELETE reports nothing, so existence is read first — the one extra round trip
    // that keeps this driver's contract identical to the siblings'.
    const existing = await this.client.execute(`SELECT id FROM ${this.table("omega_records")} WHERE prefix = ? AND id = ?`, [this.prefix, id]);
    const existed = existing.kind === "rows" && existing.rows.length > 0;
    await this.client.execute(`DELETE FROM ${this.table("omega_records")} WHERE prefix = ? AND id = ?`, [this.prefix, id]);
    // Every embedder space that ever indexed under this prefix is registered in omega_spaces;
    // delete cleans the id out of ALL of them. The composite partition key (prefix, space) makes
    // the enumeration mandatory, not stylistic: a single unscoped DELETE cannot exist. Cleaning
    // only the current space would leave a stale vector a re-put under the other embedder would
    // serve without re-embedding — the class the F-stored-perturb falsifier exists to catch.
    const spaces = await this.client.execute(`SELECT space FROM ${this.table("omega_spaces")} WHERE prefix = ?`, [this.prefix]);
    for (const [space] of spaces.kind === "rows" ? spaces.rows : []) {
      if (typeof space === "string") {
        await this.client.execute(`DELETE FROM ${this.table("omega_vectors")} WHERE prefix = ? AND space = ? AND id = ?`, [
          this.prefix,
          space,
          id
        ]);
      }
    }
    this.seqById.delete(id);
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Cassandra — the same body as
   * every sibling driver, which is the seam's whole claim. */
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
    const result = await this.client.execute(`SELECT id, record FROM ${this.table("omega_records")} WHERE prefix = ?`, [this.prefix]);
    const rows: { seq: number; record: MemoryRecord }[] = [];
    for (const [id, value] of result.kind === "rows" ? result.rows : []) {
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
      // Partition-clustering order is the id's, i.e. noise to the scorer; the learned `seq`
      // restores the insertion order tie-breaking observes. A record whose seq was never learned
      // sorts last, determinately.
      rows.push({ seq: this.seqById.get(record.id) ?? Number.MAX_SAFE_INTEGER, record: record as MemoryRecord });
    }
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((row) => row.record);
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * chunked, degraded-refusing. The space rule is carried by the PARTITION KEY: another embedder's
   * vectors live in another partition entirely. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const knownResult = await this.client.execute(`SELECT id FROM ${this.table("omega_vectors")} WHERE prefix = ? AND space = ?`, [
      this.prefix,
      this.space()
    ]);
    const known = new Set((knownResult.kind === "rows" ? knownResult.rows : []).map((row) => row[0]).filter((id): id is string => typeof id === "string"));
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    let count = 0;
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      await this.client.execute(`INSERT INTO ${this.table("omega_vectors")} (prefix, space, id, vec) VALUES (?, ?, ?, ?)`, [
        this.prefix,
        this.space(),
        record.id,
        JSON.stringify(result.vector)
      ]);
      count += 1;
    }
    if (count > 0) {
      await this.client.execute(`INSERT INTO ${this.table("omega_spaces")} (prefix, space) VALUES (?, ?)`, [this.prefix, this.space()]);
    }
    return count;
  }

  /** Serve the embedding leg from Cassandra. Declines (⇒ in-process fallback) without an embedder,
   * an admitted set, or a query vector. The admitted-id filter is pushed down as per-chunk
   * `id IN (?, …)` marker lists — plain text markers, so the whole statement stays inside the
   * all-text codec (no collection types on the wire). */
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
    for (let start = 0; start < request.recordIds.length; start += CHUNK) {
      const ids = request.recordIds.slice(start, start + CHUNK);
      const markers = ids.map(() => "?").join(", ");
      const result = await this.client.execute(
        `SELECT id, vec FROM ${this.table("omega_vectors")} WHERE prefix = ? AND space = ? AND id IN (${markers})`,
        [this.prefix, this.space(), ...ids]
      );
      for (const [id, value] of result.kind === "rows" ? result.rows : []) {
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
    // IN-clause result order is the clustering order, not the request's; restore the admitted
    // order so the leg's output is deterministic across servers.
    const rank = new Map(request.recordIds.map((id, index) => [id, index]));
    matches.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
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

// The transport ships through this module's own re-exports, so the barrel line is ONE — the
// MongoDB precedent.
export {
  createCassandraCqlClient,
  type CassandraClientOptions,
  type CassandraCqlClient
} from "./memory-cassandra-client.js";
export {
  CQL_OPCODE,
  CqlFrameParser,
  CqlServerError,
  decodeCqlAuthenticateBody,
  decodeCqlResult,
  encodeCqlAuthResponseBody,
  encodeCqlFrame,
  encodeCqlQueryBody,
  encodeCqlStartupBody,
  type CqlResponseFrame,
  type CqlResult
} from "./memory-cassandra-frames.js";

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
