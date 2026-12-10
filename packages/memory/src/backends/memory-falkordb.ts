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
 * FALKORDB AS A MEMORY BACKEND — the first GRAPH database in this program, and the one cognee's
 * community hybrid adapter reaches for. FalkorDB is a Redis MODULE: it speaks RESP on the Redis
 * port and takes Cypher through `GRAPH.QUERY`, so this driver adds **no new transport at all** —
 * it imports the RESP2 client `memory-redis.ts` already ships. Writing a second RESP client to
 * reach a second RESP server is how two clients drift; there is one, and this is its second
 * consumer.
 *
 * Same law, same bar, same rule as every sibling driver: **store strings, not structures.** The
 * record is one node property holding the exact `JSON.stringify(record)` bytes; exact float64
 * vectors are node properties holding JSON strings nothing can renumber. `search` loads every
 * record, admits, resolves the four legs and calls the identical `searchMemoryRecords` — the
 * backend serves candidates and vectors and NEVER ranks. FalkorDB's own `vecf32` type and vector
 * index are deliberately unused, for the reason every sibling states: a float32 ANN column is
 * freight the byte-identical law cannot read, and `retrievalMode` is the seam where an `"ann"`
 * mode would go, declared non-byte-identical.
 *
 * ## Why the values are base64url, and why that is a construction rather than a convention
 *
 * FalkorDB has no out-of-band parameter channel: `GRAPH.QUERY` takes ONE query string, and
 * parameters are a `CYPHER name=value ...` PREFIX **inside** it (verified live — there is no
 * second argument that carries them). So every value this driver sends is interpolated into
 * Cypher source, and a record's JSON is full of `"`, `\` and sometimes `'`. Escaping that is a
 * rule someone must keep getting right; instead every string crosses the wire as **base64url**,
 * whose alphabet (`A-Za-z0-9-_`) cannot contain a quote, a backslash or a newline, so the literal
 * cannot be broken out of at all. The Azure driver answered its OData-filter risk the same way and
 * for the same reason. Verified live that the round trip is byte-exact for the three strings this
 * program uses as its float/unicode canaries: `0.12345678901234568`, `1e-9`, and `é café`.
 *
 * ## Graph shape (one FalkorDB graph key per store — the isolation unit)
 *
 *  - `(:Record {rid, rec, seq})` — `rid` base64url record id, `rec` base64url of the exact record
 *    JSON, `seq` the insertion sequence as a native integer.
 *  - `(:Vector {space, vec})-[:VECTOR_OF]->(:Record)` — one vector node per embedder space, EDGED
 *    to its record. A row from another embedder is another node on the same edge, distinguished by
 *    `space`.
 *
 * That edge is the one place this driver is genuinely better than its relational siblings rather
 * than merely equivalent: `delete` is a single `DETACH DELETE` that removes the record and its
 * vectors **in every embedder space at once**. Cassandra needs a registry table and an enumeration
 * to do the same thing, because its composite partition key makes an unscoped delete impossible.
 * Here the graph already knows which vectors belong to the record.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record in the graph, exactly as every sibling does and for the same
 *    measured reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal
 *    routes through.
 *  - FalkorDB truncates a result set at its `RESULTSET_SIZE` config (10000 on the stock image).
 *    A truncation that reads as "the corpus is smaller than it is" would be invisible, so the
 *    limit is READ at `open` and a load that comes back exactly at it THROWS. Never a silent
 *    short read — the paging stance `memory-cassandra-frames.ts` takes, one backend over.
 *  - Insertion order is a `seq` this process assigns and re-learns at `open`, and the ORDER BY is
 *    the DATABASE's — single-writer, the Redis/Qdrant/Chroma stance.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 */

export interface FalkorDbStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to open a Redis-protocol (RESP) connection configured by `redis`. */
  readonly client?: RedisCommandClient;
  /**
   * Options for the default RESP connection. Ignored when `client` is supplied.
   *
   * @default {}
   */
  readonly redis?: RedisClientOptions;
  /**
   * The FalkorDB graph key, which isolates tenants: two tenants can share a server without sharing a graph. It
   * is sent as a command argument, never inside the query text, so any string is safe.
   *
   * @default "omega_memory"
   */
  readonly graphName?: string;
}

/** Ids per `IN` list — the same bound, same reason as the sibling drivers' WRITE_CHUNK. */
const CHUNK = 200;

/** Parameter names are Cypher IDENTIFIERS, not values: they are the one thing base64url cannot
 * carry. Every name in this module is a literal below, so the check is a guard against a future
 * edit rather than against user input. */
const PARAM_NAME = /^[a-z][a-z0-9_]*$/i;

type CypherParam = string | number | readonly string[];

/** base64url — the alphabet that cannot break out of a single-quoted Cypher literal. */
export function falkorEncode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}
/** Decode base64url bytes as UTF-8 using Buffer; does not strictly validate the encoded input. */
export function falkorDecode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

/** Build the `CYPHER name=value …` prefix FalkorDB parses parameters from. Strings and string
 * lists are base64url; numbers are checked finite and written as decimal (a number cannot carry a
 * quote, and `NaN`/`Infinity` are not Cypher literals at all). */
export function falkorQuery(query: string, params: Readonly<Record<string, CypherParam>> = {}): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(params)) {
    if (!PARAM_NAME.test(name)) {
      throw new Error(`falkordb: parameter name ${JSON.stringify(name)} is not an identifier — names are Cypher source, not values`);
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error(`falkordb: parameter ${name} is ${value}, which has no Cypher literal`);
      }
      parts.push(`${name}=${value}`);
      continue;
    }
    if (typeof value === "string") {
      parts.push(`${name}='${falkorEncode(value)}'`);
      continue;
    }
    parts.push(`${name}=[${value.map((item) => `'${falkorEncode(item)}'`).join(",")}]`);
  }
  return parts.length === 0 ? query : `CYPHER ${parts.join(" ")} ${query}`;
}

/** A `GRAPH.QUERY` reply is `[header, rows, stats]` for a RETURN query and `[stats]` for a
 * write-only one. Only the rows are ever read here. */
function replyRows(reply: RedisReply): RedisReply[][] {
  if (!Array.isArray(reply) || reply.length < 2) {
    return [];
  }
  const rows = reply[1];
  return Array.isArray(rows) ? rows.filter((row): row is RedisReply[] => Array.isArray(row)) : [];
}

/** Memory store using FalkorDB graph queries over a Redis command client for records and vectors. */
export class FalkorDbMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "falkordb";

  private readonly client: RedisCommandClient;
  private readonly graphName: string;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, learned at `open` and maintained by this process. See the module header. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;
  /** The server's own `RESULTSET_SIZE`, read at `open`; a load that lands exactly on it throws. */
  private resultSetLimit = 0;

  private constructor(client: RedisCommandClient, private readonly options: FalkorDbStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.graphName = ownField(options, "graphName") ?? "omega_memory";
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

  static async open(options: FalkorDbStoreOptions = {}): Promise<FalkorDbMemoryStore> {
    const client = ownField(options, "client") ?? createRedisRespClient(ownField(options, "redis") ?? {});
    try {
      const store = new FalkorDbMemoryStore(client, options);
      await store.learnResultSetLimit();
      // An index on the id makes every by-id statement a lookup rather than a label scan. FalkorDB
      // has no `IF NOT EXISTS` for indices and errors on a duplicate, so the second open swallows
      // exactly that error and nothing else.
      try {
        await store.query("CREATE INDEX FOR (r:Record) ON (r.rid)");
      } catch (error) {
        if (!/already indexed/i.test(error instanceof Error ? error.message : String(error))) {
          throw error;
        }
      }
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

  private async query(cypher: string, params: Readonly<Record<string, CypherParam>> = {}): Promise<RedisReply[][]> {
    return replyRows(await this.client.send("GRAPH.QUERY", this.graphName, falkorQuery(cypher, params)));
  }

  private async learnResultSetLimit(): Promise<void> {
    const reply = await this.client.send("GRAPH.CONFIG", "GET", "RESULTSET_SIZE");
    const value = Array.isArray(reply) ? reply[1] : undefined;
    // A negative limit means unbounded, which is FalkorDB's own encoding for "no truncation".
    this.resultSetLimit = typeof value === "number" && value > 0 ? value : 0;
  }

  /** Refuse a result that landed exactly on the server's truncation point. A short read that
   * reads as a smaller corpus is the one failure this driver must never return quietly. */
  private guardTruncation(rows: readonly unknown[], what: string): void {
    if (this.resultSetLimit > 0 && rows.length >= this.resultSetLimit) {
      throw new Error(
        `falkordb: ${what} returned ${rows.length} rows, the server's RESULTSET_SIZE (${this.resultSetLimit}) — the result may be TRUNCATED, and a silently short corpus is not a corpus. Raise it with GRAPH.CONFIG SET RESULTSET_SIZE.`
      );
    }
  }

  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  private async learnSequence(): Promise<void> {
    const rows = await this.query("MATCH (r:Record) RETURN r.rid, r.seq");
    this.guardTruncation(rows, "the sequence load");
    for (const [rid, seq] of rows) {
      if (typeof rid !== "string" || typeof seq !== "number" || !Number.isFinite(seq)) {
        continue;
      }
      this.seqById.set(falkorDecode(rid), seq);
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
   * record is ONE property holding the exact JSON string (base64url on the wire, decoded back to
   * the same bytes); it is never parsed and re-serialized between here and `loadAll`. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    // A replaced record keeps its seq; a new one is next — same rule as every sibling driver.
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.query("MERGE (r:Record {rid:$rid}) SET r.rec=$rec, r.seq=$seq", {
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
    const existing = await this.query("MATCH (r:Record {rid:$rid}) RETURN r.rid", { rid: id });
    // ONE statement cleans the record and its vectors in EVERY embedder space, because the edge
    // already says which vectors are the record's. A stale vector left in another space is what a
    // re-put of the same id under a different embedder would serve without re-embedding — the
    // exact class the F-stored-perturb falsifier exists to catch, closed here by the graph shape.
    await this.query("MATCH (r:Record {rid:$rid}) OPTIONAL MATCH (v:Vector)-[:VECTOR_OF]->(r) DETACH DELETE v, r", { rid: id });
    this.seqById.delete(id);
    return existing.length > 0;
  }

  /** The identical retrieval law, over records that happen to live in FalkorDB — the same body as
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
   * sorting last exactly as the siblings' `Number.MAX_SAFE_INTEGER` fallback does (Cypher orders
   * null last ascending; verified live). */
  private async loadAll(): Promise<MemoryRecord[]> {
    const rows = await this.query("MATCH (r:Record) RETURN r.rec ORDER BY r.seq");
    this.guardTruncation(rows, "the record load");
    const out: MemoryRecord[] = [];
    for (const [encoded] of rows) {
      if (typeof encoded !== "string") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(falkorDecode(encoded));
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
   * chunked, degraded-refusing. The space rule is carried by the `space` property on the vector
   * node; another embedder's vector is a DIFFERENT node on the same record's edge. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const knownRows = await this.query("MATCH (v:Vector {space:$space})-[:VECTOR_OF]->(r:Record) RETURN r.rid", { space: this.space() });
    this.guardTruncation(knownRows, "the indexed-vector load");
    const known = new Set<string>();
    for (const [rid] of knownRows) {
      if (typeof rid === "string") {
        known.add(falkorDecode(rid));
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
      await this.query(
        "MATCH (r:Record {rid:$rid}) MERGE (v:Vector {space:$space})-[:VECTOR_OF]->(r) SET v.vec=$vec",
        { rid: record.id, space: this.space(), vec: JSON.stringify(result.vector) }
      );
      count += 1;
    }
    return count;
  }

  /** Serve the embedding leg from FalkorDB. Declines (⇒ in-process fallback) without an embedder,
   * an admitted set, or a query vector. The admitted-id filter is pushed down as a Cypher `IN`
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
      const rows = await this.query(
        "MATCH (v:Vector {space:$space})-[:VECTOR_OF]->(r:Record) WHERE r.rid IN $ids RETURN r.rid, v.vec",
        { space: this.space(), ids }
      );
      this.guardTruncation(rows, "the vector load");
      for (const [rid, encoded] of rows) {
        if (typeof rid !== "string" || typeof encoded !== "string") {
          continue;
        }
        let vector: unknown;
        try {
          vector = JSON.parse(falkorDecode(encoded));
        } catch {
          continue;
        }
        if (Array.isArray(vector) && vector.every((component) => typeof component === "number")) {
          matches.push({ id: falkorDecode(rid), vector });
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

  /** Drop the whole graph key — the isolation unit, so this is the complete teardown. A graph that
   * was never created is not an error worth raising to a caller who asked for it gone. */
  async dropGraph(): Promise<void> {
    try {
      await this.client.send("GRAPH.DELETE", this.graphName);
    } catch (error) {
      if (!/empty key/i.test(error instanceof Error ? error.message : String(error))) {
        throw error;
      }
    }
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

/** Is the module that makes a Redis a FalkorDB actually loaded? The valkey lesson, one server
 * over: this daemon answers `PING` and reports `redis_version:8.6.3` in `INFO`, so an open port
 * and a Redis banner prove NOTHING about `GRAPH.QUERY` being there. The graph module does. */
export async function falkorGraphModulePresent(client: RedisCommandClient): Promise<boolean> {
  const reply = await client.send("MODULE", "LIST");
  for (const entry of Array.isArray(reply) ? reply : []) {
    if (!Array.isArray(entry)) {
      continue;
    }
    for (let i = 0; i + 1 < entry.length; i += 2) {
      if (entry[i] === "name" && entry[i + 1] === "graph") {
        return true;
      }
    }
  }
  return false;
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
