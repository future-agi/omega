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
import { createMySqlClient, type MySqlClientOptions, type MySqlQueryClient } from "./memory-mysql-client.js";
import { hexLiteral } from "./memory-mysql-protocol.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

// The transport's shapes are part of this backend's public surface, re-exported so the barrel carries
// the backend as ONE line.
export {
  createMySqlClient,
  type MySqlClientOptions,
  type MySqlQueryClient
} from "./memory-mysql-client.js";
export {
  MySqlPacketParser,
  encodeMySqlPacket,
  hexLiteral,
  nativePasswordScramble,
  cachingSha2Scramble,
  type MySqlAuthPath,
  type MySqlResult
} from "./memory-mysql-protocol.js";

/**
 * THE MySQL MEMORY BACKEND: records and vectors in MySQL, reached over the hand-rolled protocol-41
 * client (`memory-mysql-client.ts`) — mem0's `mysql`/`azure_mysql` engines' server, at this program's
 * conformance bar, with **no new dependency**: `mysql2` is exactly the tree the product boundary
 * refuses to hand every consumer of this package, and MySQL has no HTTP data plane to reach instead.
 *
 * Same law, same bar, same rule as the pgvector/Qdrant/Chroma/Redis/Mongo drivers: **store strings,
 * not structures.** A record is ONE exact `JSON.stringify(record)` in a `LONGTEXT` column; exact
 * float64 vectors are JSON strings in their own table. `search` loads every record, admits, resolves
 * the four legs and calls the identical `searchMemoryRecords` — the backend serves candidates and
 * vectors and NEVER ranks.
 *
 * ## Values never travel as SQL string literals
 *
 * Every value written goes out as an `X'..'` hex literal and every value read comes back through
 * `HEX(col)` (see `memory-mysql-protocol.ts`). Two things fall out of that, both measured against a
 * live 8.4.11 rather than reasoned about: the injection surface of quoting is gone by construction,
 * and a record's bytes are never interpreted by a charset on either leg — so a column collation, a
 * connection charset or a server upgrade cannot renumber a stored record. The probe set that broke
 * other drivers (`0.12345678901234568`, `1e-9`, `é`, an emoji outside the BMP, `'; DROP TABLE`,
 * embedded newlines, the empty string) round-trips byte-identical, 9/9.
 *
 * ## Table shape (all under one injectable prefix, default `omega_memory`)
 *
 *  - `{prefix}_records` — `id VARCHAR(191) PRIMARY KEY`, `record LONGTEXT`, `seq BIGINT AUTO_INCREMENT`.
 *  - `{prefix}_vectors` — `(space, rid)` primary key, `vec LONGTEXT`. ONE table for every embedder
 *    space, so a single `rid`-filtered delete cleans a record out of every space at once — the Mongo
 *    driver's property, for the same reason.
 *
 * `VARCHAR(191)` is not arbitrary: it is the largest `utf8mb4` column that fits the 767-byte index
 * prefix older MySQL/MariaDB deployments still impose, and a record id is far shorter.
 *
 * **Insertion order is the DATABASE's, not this process's.** `seq` is `AUTO_INCREMENT`, so a reopened
 * store gets the scorer's tie-break order right having learned nothing, and a second writer cannot
 * mint a colliding order — the property `SqliteVectorMemoryStore` was praised for and the property
 * the Redis/Qdrant/Chroma/Mongo drivers explicitly do NOT have (they learn a `seq` at `open` and
 * maintain it in memory, single-writer). `ON DUPLICATE KEY UPDATE` never touches `seq`, so replacing a
 * record keeps its original position.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - `search` loads every record, exactly as the other six drivers do and for the same measured
 *    reason: a scope-filtered load deletes the intermediate nodes multi-hop traversal routes through.
 *  - Retrieval is exact-only. MySQL 9's `VECTOR` type and `DISTANCE()` would be an `ann` mode; it does
 *    not exist here, and `describe()` says `retrievalMode: "exact"` in the type rather than in prose.
 *  - `MemoryStore` + `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason
 *    `memory-pgvector.ts` states.
 *  - **`azure_mysql` is this driver with `tls: true`.** Azure Database for MySQL is MySQL speaking the
 *    same protocol over a required TLS transport; mem0 ships it as a separate engine, this ships it as
 *    a configuration row. The TLS path is proven against a live server (§ the results page), not
 *    declared — but Azure's own hosted service was NOT reached, and that limit is stated there.
 */

export interface MySqlStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to open a MySQL connection configured by `mysql`. */
  readonly client?: MySqlQueryClient;
  /**
   * Options for the default client. Ignored when {@link client} is supplied.
   *
   * @default {}
   */
  readonly mysql?: MySqlClientOptions;
  /**
   * Table-name prefix: the store uses `<prefix>_records` and `<prefix>_vectors`, so two tenants can share a
   * database without sharing tables. It is written into SQL, so it must match `[A-Za-z0-9_]{1,48}`, or `open`
   * throws.
   *
   * @default "omega_memory"
   */
  readonly tablePrefix?: string;
}

/** Rows per multi-row statement / ids per `IN` list. The same bound and the same reason as the other
 * drivers' WRITE_CHUNK: the hex rule doubles every value, so the statement budget is spent twice as
 * fast as a text driver would spend it. */
const WRITE_CHUNK = 200;

/** A table prefix reaches the statement as an IDENTIFIER, where the hex-literal rule cannot protect
 * it — so it is constrained instead. Identifiers are never caller content in practice (the kit mints
 * `kit_mysql_<pid>_<ms>_<n>`), and a prefix that could carry a backtick would be the one injection
 * surface this driver has. */
function assertSafeIdentifier(value: string, what: string): string {
  if (!/^[A-Za-z0-9_]{1,48}$/.test(value)) {
    throw new Error(`mysql: ${what} must match /^[A-Za-z0-9_]{1,48}$/ (got ${JSON.stringify(value)})`);
  }
  return value;
}

function hexColumn(value: Buffer | undefined): string | undefined {
  return value === undefined ? undefined : Buffer.from(value.toString("utf8"), "hex").toString("utf8");
}

/** MySQL-backed record/vector tables using shared memory admission and ranking. */
export class MySqlMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "mysql";

  private readonly client: MySqlQueryClient;
  private readonly prefix: string;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();

  private constructor(client: MySqlQueryClient, private readonly options: MySqlStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.client = client;
    this.prefix = assertSafeIdentifier(ownField(options, "tablePrefix") ?? "omega_memory", "tablePrefix");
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

  static async open(options: MySqlStoreOptions = {}): Promise<MySqlMemoryStore> {
    const client = ownField(options, "client") ?? createMySqlClient(ownField(options, "mysql") ?? {});
    const store = new MySqlMemoryStore(client, options);
    await store.createSchema();
    return store;
  }

  /** Which auth path the transport actually took. A measurement prints this rather than assuming a
   * plugin from the server version. */
  get authPath(): string | undefined {
    return this.client.authPath;
  }

  private recordsTable(): string {
    return `${this.prefix}_records`;
  }
  private vectorsTable(): string {
    return `${this.prefix}_vectors`;
  }
  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  private async createSchema(): Promise<void> {
    await this.client.query(
      `CREATE TABLE IF NOT EXISTS \`${this.recordsTable()}\` (` +
        "`id` VARCHAR(191) NOT NULL PRIMARY KEY, " +
        "`record` LONGTEXT NOT NULL, " +
        "`seq` BIGINT NOT NULL AUTO_INCREMENT UNIQUE" +
        ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"
    );
    await this.client.query(
      `CREATE TABLE IF NOT EXISTS \`${this.vectorsTable()}\` (` +
        "`space` VARCHAR(191) NOT NULL, " +
        "`rid` VARCHAR(191) NOT NULL, " +
        "`vec` LONGTEXT NOT NULL, " +
        "PRIMARY KEY (`space`, `rid`)" +
        ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"
    );
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return {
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

  /** Persist a record EXACTLY as given — the migration/replication half of the contract. The record is
   * ONE hex-encoded string; it is never parsed and re-serialized between here and `loadAll`.
   *
   * `ON DUPLICATE KEY UPDATE` (rather than the 8.0.19+ row-alias form) is deliberate: it is the one
   * upsert spelling MySQL 5.7, MySQL 8.x, Azure Database for MySQL and MariaDB all accept. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    await this.client.query(
      `INSERT INTO \`${this.recordsTable()}\` (\`id\`, \`record\`) VALUES (${hexLiteral(record.id)}, ${hexLiteral(
        JSON.stringify(record)
      )}) ON DUPLICATE KEY UPDATE \`record\` = VALUES(\`record\`)`
    );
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
    const deleted = await this.client.query(`DELETE FROM \`${this.recordsTable()}\` WHERE \`id\` = ${hexLiteral(id)}`);
    // ONE rid-filtered delete cleans the id out of EVERY embedder space. Leaving another space's row
    // behind is the stale-vector class `F-stored-perturb` exists to catch.
    await this.client.query(`DELETE FROM \`${this.vectorsTable()}\` WHERE \`rid\` = ${hexLiteral(id)}`);
    return deleted.affectedRows > 0;
  }

  /** The identical retrieval law, over records that happen to live in MySQL — the same body as the
   * pgvector, Qdrant, Chroma, Redis and Mongo drivers, which is the seam's whole claim. */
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

  /** Every record, in the DATABASE's insertion order. `ORDER BY seq` is the scorer's tie-break order
   * and it survives a reopen because `seq` is the server's `AUTO_INCREMENT`, not this process's. */
  private async loadAll(): Promise<MemoryRecord[]> {
    const result = await this.client.query(`SELECT HEX(\`record\`) FROM \`${this.recordsTable()}\` ORDER BY \`seq\``);
    const records: MemoryRecord[] = [];
    for (const row of result.rows) {
      const text = hexColumn(row[0]);
      if (text === undefined) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id !== "string" || typeof record.content !== "string" || typeof ownField(record, "scope") !== "string") {
        continue;
      }
      records.push(record as MemoryRecord);
    }
    return records;
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist — explicit,
   * chunked, degraded-refusing. The space rule is carried by the `space` COLUMN: an upsert keyed on
   * `(space, rid)` can never overwrite another embedder's row. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const known = await this.client.query(
      `SELECT HEX(\`rid\`) FROM \`${this.vectorsTable()}\` WHERE \`space\` = ${hexLiteral(this.space())}`
    );
    const seen = new Set<string>();
    for (const row of known.rows) {
      const rid = hexColumn(row[0]);
      if (rid !== undefined) {
        seen.add(rid);
      }
    }
    const missing = records.filter((record) => !seen.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    const values: string[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      values.push(`(${hexLiteral(this.space())}, ${hexLiteral(record.id)}, ${hexLiteral(JSON.stringify(result.vector))})`);
    }
    for (let start = 0; start < values.length; start += WRITE_CHUNK) {
      const chunk = values.slice(start, start + WRITE_CHUNK);
      if (chunk.length > 0) {
        await this.client.query(
          `INSERT INTO \`${this.vectorsTable()}\` (\`space\`, \`rid\`, \`vec\`) VALUES ${chunk.join(
            ", "
          )} ON DUPLICATE KEY UPDATE \`vec\` = VALUES(\`vec\`)`
        );
      }
    }
    return values.length;
  }

  /** Serve the embedding leg from MySQL. Declines (⇒ in-process fallback) without an embedder, an
   * admitted set, or a query vector. The admitted-id filter is pushed down as an `IN` list in the
   * embedder's own space; only admitted ids are ever asked for. */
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
      const ids = request.recordIds.slice(start, start + WRITE_CHUNK).map((id) => hexLiteral(id));
      const rows = await this.client.query(
        `SELECT HEX(\`rid\`), HEX(\`vec\`) FROM \`${this.vectorsTable()}\` WHERE \`space\` = ${hexLiteral(
          this.space()
        )} AND \`rid\` IN (${ids.join(", ")})`
      );
      for (const row of rows.rows) {
        const rid = hexColumn(row[0]);
        const vec = hexColumn(row[1]);
        if (rid !== undefined && vec !== undefined) {
          byId.set(rid, vec);
        }
      }
    }
    // Matches follow the REQUEST's id order, not the table's — deterministic by construction.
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
