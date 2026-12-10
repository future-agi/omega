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
import { createBoltQueryClient, type BoltClientOptions, type BoltQueryClient } from "./memory-memgraph-client.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * MEMGRAPH AS A MEMORY BACKEND — the second graph database cognee's community adapters cover, and
 * the one with no HTTP data plane at all: Memgraph serves Bolt and only Bolt, which is why this
 * driver ships the hand-rolled Bolt client beside it (`memory-memgraph-client.ts` +
 * `memory-bolt-packstream.ts`) while its sibling `memory-neo4j.ts` deliberately does NOT use that
 * client. Neo4j publishes a supported REST Query API; where a supported door exists, the
 * hand-rolled transport is a liability rather than an asset. Here there is no other door.
 *
 * Same law, same bar, same rule as every sibling driver: **store strings, not structures.** The
 * record is one node property holding the exact `JSON.stringify(record)` bytes; exact float64
 * vectors are node properties holding JSON strings nothing can renumber. Values travel as real
 * Bolt PARAMETERS — PackStream carries a UTF-8 string as a length-prefixed byte run, so nothing
 * on this path can requote or renumber anything. `search` loads every record, admits, resolves the
 * four legs and calls the identical `searchMemoryRecords` — the backend serves candidates and
 * vectors and NEVER ranks. Memgraph's own vector index is deliberately unused, for the reason
 * every sibling states: a float32 ANN index is freight the byte-identical law cannot read, and
 * `retrievalMode` is the seam where an `"ann"` mode would go.
 *
 * ## Graph shape (identical to the Neo4j driver's, so the two are comparable at a glance)
 *
 *  - `(:OmegaRecord {prefix, rid, rec, seq})` — `rec` the exact record JSON, `seq` the insertion
 *    sequence.
 *  - `(:OmegaVector {prefix, space, vec})-[:VECTOR_OF]->(:OmegaRecord)` — one vector node per
 *    embedder space, EDGED to its record, so `delete` cleans every space in one `DETACH DELETE`.
 *
 * Tenancy is a bound `prefix` PROPERTY, never a label: labels are Cypher identifiers, and a store
 * name in the query text is an escaping rule this driver refuses to own — the same call the Neo4j
 * and FalkorDB drivers make, for the same reason.
 *
 * ## What is Memgraph-shaped rather than Neo4j-shaped, verified live rather than assumed
 *
 *  - **Index DDL is Memgraph's own**: `CREATE INDEX ON :Label(property)`. Neo4j's
 *    `CREATE INDEX name IF NOT EXISTS FOR (n:Label) ON (n.prop)` is not accepted, so the two
 *    drivers cannot share this statement even though they share the graph shape.
 *  - **The Bolt server string SAYS NEO4J.** Memgraph advertises
 *    `Neo4j/v5.11.0 compatible graph database server - Memgraph` so that stock Neo4j drivers work
 *    against it. A reachability probe that asserts "Neo4j" would therefore pass on Memgraph and a
 *    probe that asserts the absence of "Neo4j" would fail on it; the identity assertion this
 *    driver's suite and the kit runner use is {@link memgraphStorageInfo}, a Memgraph-ONLY
 *    statement. That is the valkey lesson (identity, not an open port) at its sharpest so far,
 *    because here the server is actively claiming to be something else.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record under the prefix, exactly as every sibling does and for the same
 *    measured reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal
 *    routes through.
 *  - Insertion order is a `seq` this process assigns and re-learns at `open`, with the ORDER BY
 *    done by the database — single-writer, the Redis/Qdrant/Chroma stance.
 *  - Auto-commit statements only; nothing here spans a transaction.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 */

export interface MemgraphStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to open a Bolt connection configured by `memgraph`. */
  readonly client?: BoltQueryClient;
  /**
   * Options for the default Bolt connection. Ignored when `client` is supplied.
   *
   * @default {}
   */
  readonly memgraph?: BoltClientOptions;
  /**
   * Tenancy prefix, so two tenants can share a server without seeing each other's records. It is always sent as
   * a query parameter, never written into the query text, so any string is safe.
   *
   * @default "omega_memory"
   */
  readonly keyPrefix?: string;
}

/** Ids per `IN` list — the same bound, same reason as the sibling drivers' WRITE_CHUNK. */
const CHUNK = 200;

/** Memgraph Bolt-backed memory and vector storage using shared memory admission and ranking. */
export class MemgraphMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "memgraph";

  private readonly client: BoltQueryClient;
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

  private constructor(client: BoltQueryClient, private readonly options: MemgraphStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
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

  static async open(options: MemgraphStoreOptions = {}): Promise<MemgraphMemoryStore> {
    const client = ownField(options, "client") ?? createBoltQueryClient(ownField(options, "memgraph") ?? {});
    const store = new MemgraphMemoryStore(client, options);
    // Memgraph's own DDL, and it is idempotent — a second `CREATE INDEX ON` for the same label and
    // property is accepted, so there is nothing to swallow (unlike FalkorDB, which errors).
    await client.run("CREATE INDEX ON :OmegaRecord(rid)");
    await client.run("CREATE INDEX ON :OmegaVector(space)");
    await store.learnSequence();
    return store;
  }

  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  private async learnSequence(): Promise<void> {
    const result = await this.client.run("MATCH (r:OmegaRecord {prefix:$prefix}) RETURN r.rid AS rid, r.seq AS seq", {
      prefix: this.prefix
    });
    for (const [rid, seq] of result.values) {
      if (typeof rid !== "string" || typeof seq !== "number" || !Number.isFinite(seq)) {
        continue;
      }
      this.seqById.set(rid, seq);
      this.nextSeq = Math.max(this.nextSeq, seq + 1);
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
   * record is ONE property holding the exact JSON string; it is never parsed and re-serialized
   * between here and `loadAll`. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq; a new one is next — same rule as every sibling driver.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.run("MERGE (r:OmegaRecord {prefix:$prefix, rid:$rid}) SET r.rec=$rec, r.seq=$seq", {
      prefix: this.prefix,
      rid: record.id,
      rec: JSON.stringify(record),
      seq
    });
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
    const existing = await this.client.run("MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) RETURN r.rid AS rid", {
      prefix: this.prefix,
      rid: id
    });
    // ONE statement cleans the record and its vectors in EVERY embedder space, because the edge
    // already says which vectors are the record's. A stale vector left in another space is what a
    // re-put of the same id under a different embedder would serve without re-embedding — the
    // exact class the F-stored-perturb falsifier exists to catch, closed here by the graph shape.
    await this.client.run(
      "MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) OPTIONAL MATCH (v:OmegaVector)-[:VECTOR_OF]->(r) DETACH DELETE v, r",
      { prefix: this.prefix, rid: id }
    );
    this.seqById.delete(id);
    return existing.values.length > 0;
  }

  /** The identical retrieval law, over records that happen to live in Memgraph — the same body as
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

  /** The insertion order is the DATABASE's — `ORDER BY r.seq`, with a never-sequenced record
   * sorting last exactly as the siblings' `Number.MAX_SAFE_INTEGER` fallback does. */
  private async loadAll(): Promise<MemoryRecord[]> {
    const result = await this.client.run("MATCH (r:OmegaRecord {prefix:$prefix}) RETURN r.rec AS rec ORDER BY r.seq", {
      prefix: this.prefix
    });
    const out: MemoryRecord[] = [];
    for (const [value] of result.values) {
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
      out.push(record as MemoryRecord);
    }
    return out;
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * degraded-refusing. The space rule is carried by the `space` property on the vector node;
   * another embedder's vector is a DIFFERENT node on the same record's edge. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const knownResult = await this.client.run(
      "MATCH (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r:OmegaRecord) RETURN r.rid AS rid",
      { prefix: this.prefix, space: this.space() }
    );
    const known = new Set<string>();
    for (const [rid] of knownResult.values) {
      if (typeof rid === "string") {
        known.add(rid);
      }
    }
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
      await this.client.run(
        "MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) MERGE (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r) SET v.vec=$vec",
        { prefix: this.prefix, rid: record.id, space: this.space(), vec: JSON.stringify(result.vector) }
      );
      count += 1;
    }
    return count;
  }

  /** Serve the embedding leg from Memgraph. Declines (⇒ in-process fallback) without an embedder,
   * an admitted set, or a query vector. The admitted-id filter is pushed down as a bound `IN`
   * list — only admitted ids are ever asked for, and only this embedder's space can answer. */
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
      const result = await this.client.run(
        "MATCH (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r:OmegaRecord) WHERE r.rid IN $ids RETURN r.rid AS rid, v.vec AS vec",
        { prefix: this.prefix, space: this.space(), ids }
      );
      for (const [rid, value] of result.values) {
        if (typeof rid !== "string" || typeof value !== "string") {
          continue;
        }
        let vector: unknown;
        try {
          vector = JSON.parse(value);
        } catch {
          continue;
        }
        if (Array.isArray(vector) && vector.every((component) => typeof component === "number")) {
          matches.push({ id: rid, vector });
        }
      }
    }
    // Match order is the traversal's, not the request's; restore the admitted order so the leg's
    // output is deterministic across servers.
    const rank = new Map(request.recordIds.map((id, index) => [id, index]));
    matches.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }

  /** Remove every node this prefix owns — the complete teardown. */
  async dropPrefix(): Promise<void> {
    await this.client.run("MATCH (n) WHERE (n:OmegaRecord OR n:OmegaVector) AND n.prefix = $prefix DETACH DELETE n", {
      prefix: this.prefix
    });
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

/**
 * The identity assertion. `SHOW STORAGE INFO` is a Memgraph statement Neo4j does not have, which
 * matters more here than anywhere else in this program: Memgraph's Bolt handshake advertises
 * `Neo4j/v5.11.0 compatible graph database server - Memgraph`, so a probe that trusts the server
 * banner cannot tell the two apart. Resolves `true` only if the statement RUNS.
 */
export async function memgraphStorageInfo(client: BoltQueryClient): Promise<boolean> {
  try {
    const result = await client.run("SHOW STORAGE INFO");
    return result.values.length > 0;
  } catch {
    return false;
  }
}

// The transport and codec ship through this module's own re-exports, so the barrel line is ONE —
// the MongoDB and Cassandra precedent.
export { createBoltQueryClient, type BoltClientOptions, type BoltQueryClient, type BoltRunResult } from "./memory-memgraph-client.js";
export {
  BOLT_MAGIC,
  BOLT_REQUEST,
  BOLT_RESPONSE,
  BoltChunkReader,
  boltFailureMessage,
  boltVersionProposal,
  chunkBoltMessage,
  decodeBoltMessage,
  encodeBoltRequest,
  isBoltStructure,
  packstreamEncode,
  parseBoltVersion,
  type BoltMessage,
  type BoltStructure,
  type BoltValue
} from "./memory-bolt-packstream.js";

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
