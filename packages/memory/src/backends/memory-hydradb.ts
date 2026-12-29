import { createHash } from "node:crypto";

import { queryTenantBuckets, recordTenantBucket } from "./memory-tenant-buckets.js";
import {
  admittedMemoryRecords,
  memoryCallerMayDeleteId,
  memoryCallerList,
  memoryCallerQuery,
  memoryCallerRecord,
  memoryAdministratorRecord,
  memoryOperationActor,
  memoryVectorSearchRequest,
  resolveMemoryTenancy,
  type MemoryTenancy,
  createMemoryRecord,
  resolveMemoryRetrievalPlan,
  MemoryGistCache,
  searchAdmittedMemory,
  type MemoryConnectorDescriptor,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryStoreMutationOptions,
  type MemoryDeleteOptions,
  type MemoryListOptions,
} from "../stores/memory.js";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
import { embedTextsBatched, memoryRecordEmbeddingText, type MemoryEmbedder } from "../embedding.js";
import { resolveStoreEmbedder } from "../memory-embedding-default.js";
import {
  createMemoryGraphRecall,
  resolveMemoryGraphSearchOptions,
  type MemoryGraphRecall,
} from "../memory-graph-recall.js";
import {
  resolveMemoryLexicalSearchOptions,
  type MemoryLexicalRecall,
} from "../memory-lexical-recall.js";
import { resolveStoreLexicalRecall } from "../memory-lexical-default.js";
import { resolveStoreSelector } from "../memory-selection-default.js";
import type { MemorySelector } from "../memory-selection.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource,
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * HYDRADB AS A MEMORY BACKEND — the same graph shape as Memgraph and Neo4j, reached over
 * HydraDB's HTTP query API rather than Bolt. HydraDB speaks Bolt 5.x; the Memgraph client in
 * this package implements Bolt 4.x only, so this driver uses `POST /v1/graphs/{graph_id}/query`
 * over the global `fetch` and adds no dependency.
 *
 * Same law as every sibling: **store strings, not structures.** The record is one node property
 * holding the exact `JSON.stringify(record)` bytes. Ranking stays in process.
 *
 * HydraDB node `id` is a caller-supplied non-negative integer and is the upsert key. Omega
 * record ids are strings, so this driver hashes `"rec\\0" + prefix + "\\0" + rid` (and the
 * matching vector key) to a 63-bit integer, then keeps only the low 53 bits so the value is a
 * JavaScript safe integer. The string `rid` stays a property; reads return that string.
 *
 * Writes use HydraDB's UNWIND vertex upsert (`MERGE` on `id`, then `SET` one label). Deletes
 * cannot use `OPTIONAL MATCH`. `open` creates no indexes: HydraDB has none.
 */

/** One Cypher statement in, its decoded rows out. Injectable for tests. */
export interface HydraDbQueryClient {
  run(statement: string, parameters?: Readonly<Record<string, unknown>>): Promise<HydraDbRows>;
  close?(): Promise<void>;
}

/** Column names and decoded row values. */
export interface HydraDbRows {
  readonly fields: readonly string[];
  readonly values: readonly (readonly unknown[])[];
}

/** A HydraDB HTTP query that failed, carrying the server's message when it sent one. */
export class HydraDbQueryError extends Error {
  override readonly name = "HydraDbQueryError";
}

/** Options for the default HTTP transport of `HydraDbMemoryStore`. */
export interface HydraDbFetchClientOptions {
  /**
   * Base URL of the HTTP query API.
   *
   * @default "http://127.0.0.1:8443"
   */
  readonly url?: string;
  /** Bearer token. Falls back to `HYDRADB_TOKEN`. */
  readonly token?: string;
  /**
   * Graph id in the request path.
   *
   * @default "default"
   */
  readonly graphId?: string;
  /**
   * Cell id sent in every request body. HydraDB requires it.
   *
   * @default "cell-0"
   */
  readonly cellId?: string;
  /** Sent as `X-Graph-Namespace` only when set. */
  readonly namespace?: string;
  /** `fetch` implementation. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** HydraDB HTTP transport, node partition prefix, and shared embedding/retrieval configuration. */
export interface HydraDbStoreOptions extends MemoryStoreEmbeddingOptions {
  /** The transport. Omit it to call the HTTP query API from the fields below. */
  readonly client?: HydraDbQueryClient;
  /** Base URL of the HTTP query API. Ignored when `client` is supplied. */
  readonly url?: string;
  /** Bearer token. Ignored when `client` is supplied. */
  readonly token?: string;
  /** Graph id. Ignored when `client` is supplied. */
  readonly graphId?: string;
  /** Cell id. Ignored when `client` is supplied. */
  readonly cellId?: string;
  /** Graph namespace header. Ignored when `client` is supplied. */
  readonly namespace?: string;
  /**
   * Tenancy prefix, stored as a node property so two tenants can share a graph without seeing
   * each other's records. Always sent as a query parameter, never written into the query text.
   *
   * @default "omega_memory"
   */
  readonly keyPrefix?: string;
  /** `fetch` implementation for the default HTTP transport. Ignored when `client` is supplied. */
  readonly fetch?: typeof fetch;
}

const CHUNK = 200;
const UNWIND_BATCH = 1024;
const ID_MASK_63 = 0x7fffffffffffffffn;
const ID_MASK_53 = 0x1fffffffffffffn;
const DEFAULT_URL = "http://127.0.0.1:8443";
const DEFAULT_GRAPH = "default";
const DEFAULT_CELL = "cell-0";
const DEFAULT_TOKEN = "local-development-token-32-bytes";

const RECORD_UPSERT =
  "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:OmegaRecord, n.prefix = row.prefix, n.rid = row.rid, n.rec = row.rec, n.seq = row.seq, n.bucket = row.bucket";
const VECTOR_UPSERT =
  "UNWIND $rows AS row MERGE (v {id: row.id}) SET v:OmegaVector, v.prefix = row.prefix, v.space = row.space, v.vec = row.vec";
// MATCH ... MERGE of a relationship is rejected by HydraDB's mutation engine
// ("write query is not executable"). MERGE of the labelled path matches on id and is idempotent.
const VECTOR_LINK = "MERGE (v:OmegaVector {id: $vid})-[:VECTOR_OF]->(r:OmegaRecord {id: $rid})";

/**
 * Deterministic HydraDB node id for a record. SHA-256 of `"rec\\0" + prefix + "\\0" + rid`,
 * first 8 bytes, masked to 63 bits, then to 53 bits so the value is a JavaScript safe integer.
 */
export function hydraDbRecordNodeId(prefix: string, rid: string): number {
  return hashedNodeId(`rec\0${prefix}\0${rid}`);
}

/**
 * Deterministic HydraDB node id for a vector in one embedder space.
 */
export function hydraDbVectorNodeId(prefix: string, space: string, rid: string): number {
  return hashedNodeId(`vec\0${prefix}\0${space}\0${rid}`);
}

function hashedNodeId(key: string): number {
  const digest = createHash("sha256").update(key, "utf8").digest();
  const sixtyThree = digest.readBigUInt64BE(0) & ID_MASK_63;
  return Number(sixtyThree & ID_MASK_53);
}

function envValue(name: string): string | undefined {
  const value = process.env[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Decode one typed HydraDB HTTP cell. A null cell is `{type:"null"}` with no `value` key. */
export function decodeHydraDbCell(cell: unknown): unknown {
  if (cell === null || typeof cell !== "object") {
    return cell;
  }
  const typed = cell as { type?: unknown; value?: unknown };
  if (typed.type === "null") {
    return null;
  }
  if (typed.type === "vertex_id" || typed.type === "integer" || typed.type === "float") {
    return typeof typed.value === "number" ? typed.value : Number(typed.value);
  }
  if (typed.type === "boolean" || typed.type === "string" || typed.type === "date") {
    return typed.value;
  }
  if (typed.type === "list" && Array.isArray(typed.value)) {
    return typed.value.map((entry) => decodeHydraDbCell(entry));
  }
  if ("value" in typed) {
    return typed.value;
  }
  return cell;
}

function serverMessage(payload: unknown, fallback: string): string {
  if (payload !== null && typeof payload === "object") {
    const error = (payload as { error?: unknown }).error;
    if (error !== null && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message.length > 0) {
        return message;
      }
    }
    if (typeof (payload as { message?: unknown }).message === "string") {
      return (payload as { message: string }).message;
    }
  }
  return fallback;
}

/**
 * Creates a HydraDB HTTP query client. Each `run` is one auto-commit statement.
 */
export function createHydraDbQueryClient(
  options: HydraDbFetchClientOptions = {},
): HydraDbQueryClient {
  const base = (ownField(options, "url") ?? envValue("HYDRADB_URL") ?? DEFAULT_URL).replace(
    /\/$/,
    "",
  );
  const token = ownField(options, "token") ?? envValue("HYDRADB_TOKEN") ?? DEFAULT_TOKEN;
  const graphId = ownField(options, "graphId") ?? envValue("HYDRADB_GRAPH") ?? DEFAULT_GRAPH;
  const cellId = ownField(options, "cellId") ?? DEFAULT_CELL;
  const namespace = ownField(options, "namespace");
  const doFetch = sameHostFetch(ownField(options, "fetch") ?? fetch);
  const path = `/v1/graphs/${pathSegment(graphId, "hydradb: the graph id")}/query`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json",
  };
  if (namespace !== undefined && namespace.length > 0) {
    headers["x-graph-namespace"] = namespace;
  }
  return {
    async run(
      statement: string,
      parameters: Readonly<Record<string, unknown>> = {},
    ): Promise<HydraDbRows> {
      let response: Response;
      try {
        response = await doFetch(`${base}${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ cell_id: cellId, query: statement, parameters }),
        });
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new HydraDbQueryError(`hydradb POST ${path} failed: ${detail}`);
      }
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : {};
      } catch {
        throw new HydraDbQueryError(
          `hydradb POST ${path} -> unparseable body: ${text.slice(0, 200)}`,
        );
      }
      if (!response.ok) {
        throw new HydraDbQueryError(
          `hydradb POST ${path} -> ${response.status}: ${serverMessage(parsed, text.slice(0, 300))}`,
        );
      }
      if (parsed !== null && typeof parsed === "object" && "error" in parsed) {
        throw new HydraDbQueryError(
          `hydradb POST ${path}: ${serverMessage(parsed, text.slice(0, 300))}`,
        );
      }
      const body = parsed as { columns?: unknown; rows?: unknown };
      if (!Array.isArray(body.rows)) {
        throw new HydraDbQueryError(
          `hydradb POST ${path}: response has no rows: ${text.slice(0, 200)}`,
        );
      }
      const fields = Array.isArray(body.columns)
        ? body.columns.map((column) => String(column))
        : [];
      const values = body.rows.map((row) =>
        Array.isArray(row) ? row.map((cell) => decodeHydraDbCell(cell)) : [],
      );
      return { fields, values };
    },
  };
}

/** True when HydraDB's query port answers `GET /healthz` with `{"status":"ok"}`. */
export async function hydraDbHealthz(url: string, doFetch: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await doFetch(`${url.replace(/\/$/, "")}/healthz`);
    if (!response.ok) {
      return false;
    }
    const body = (await response.json()) as { status?: unknown };
    return ownField(body, "status") === "ok";
  } catch {
    return false;
  }
}

function parseRecord(raw: unknown): MemoryRecord | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const record = parsed as Partial<MemoryRecord>;
  if (
    typeof record.id !== "string" ||
    typeof record.content !== "string" ||
    typeof ownField(record, "scope") !== "string"
  ) {
    return undefined;
  }
  return record as MemoryRecord;
}

function seqValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Records with no seq sort last, matching Memgraph's ORDER BY r.seq fallback. */
function sortBySeq(rows: readonly (readonly unknown[])[]): MemoryRecord[] {
  const ranked = rows.map((row, index) => ({
    record: parseRecord(row[0]),
    seq: seqValue(row[1]),
    index,
  }));
  ranked.sort((left, right) => {
    const leftSeq = left.seq ?? Number.MAX_SAFE_INTEGER;
    const rightSeq = right.seq ?? Number.MAX_SAFE_INTEGER;
    return leftSeq - rightSeq || left.index - right.index;
  });
  const out: MemoryRecord[] = [];
  for (const entry of ranked) {
    if (entry.record !== undefined) {
      out.push(entry.record);
    }
  }
  return out;
}

async function unwindRows(
  client: HydraDbQueryClient,
  statement: string,
  rows: readonly Record<string, unknown>[],
): Promise<void> {
  for (let start = 0; start < rows.length; start += UNWIND_BATCH) {
    await client.run(statement, { rows: rows.slice(start, start + UNWIND_BATCH) });
  }
}

/** HydraDB-backed memory and vector storage using shared memory admission and ranking. */
export class HydraDbMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "hydradb";

  private readonly client: HydraDbQueryClient;
  private readonly prefix: string;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector;
  private readonly selectionOff: boolean;
  readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(
    client: HydraDbQueryClient,
    private readonly options: HydraDbStoreOptions,
    readonly tenancy: MemoryTenancy = resolveMemoryTenancy(ownField(options, "tenancy")),
  ) {
    declareMemoryStoreWriteGate(this, ownField(options, "writeGate"));
    this.client = client;
    this.prefix = ownField(options, "keyPrefix") ?? "omega_memory";
    const embedder = resolveStoreEmbedder(ownField(options, "embedder"));
    if (embedder !== undefined) {
      this.embedder = embedder;
    }
    const embeddingWeight = ownField(options, "embeddingWeight");
    if (embeddingWeight !== undefined) {
      this.embeddingWeight = embeddingWeight;
    }
    const graph = ownField(options, "graph");
    if (graph !== undefined && graph !== false) {
      this.graphRecall = createMemoryGraphRecall(graph === true ? {} : graph);
    }
    const lexicalRecall = resolveStoreLexicalRecall(ownField(options, "lexical"));
    if (lexicalRecall !== undefined) {
      this.lexicalRecall = lexicalRecall;
    }
    const selectorOption = ownField(options, "selector");
    const selector = resolveStoreSelector(selectorOption);
    this.selectionOff = selectorOption === null;
    if (selector !== undefined) {
      this.selector = selector;
    }
  }

  static async open(options: HydraDbStoreOptions = {}): Promise<HydraDbMemoryStore> {
    const fetchOptions: {
      url?: string;
      token?: string;
      graphId?: string;
      cellId?: string;
      namespace?: string;
      fetch?: typeof fetch;
    } = Object.create(null);
    const url = ownField(options, "url");
    const token = ownField(options, "token");
    const graphId = ownField(options, "graphId");
    const cellId = ownField(options, "cellId");
    const namespace = ownField(options, "namespace");
    const fetchImpl = ownField(options, "fetch");
    if (url !== undefined) fetchOptions.url = url;
    if (token !== undefined) fetchOptions.token = token;
    if (graphId !== undefined) fetchOptions.graphId = graphId;
    if (cellId !== undefined) fetchOptions.cellId = cellId;
    if (namespace !== undefined) fetchOptions.namespace = namespace;
    if (fetchImpl !== undefined) fetchOptions.fetch = fetchImpl;
    const client = ownField(options, "client") ?? createHydraDbQueryClient(fetchOptions);
    const store = new HydraDbMemoryStore(client, options);
    await store.learnSequence();
    await store.backfillTenantBuckets();
    return store;
  }

  private recordId(rid: string): number {
    return hydraDbRecordNodeId(this.prefix, rid);
  }

  private vectorId(rid: string): number {
    return hydraDbVectorNodeId(this.prefix, this.space(), rid);
  }

  private async backfillTenantBuckets(): Promise<void> {
    if (this.seqById.size === 0) return;
    const result = await this.client.run(
      "MATCH (r:OmegaRecord) WHERE r.prefix = $prefix AND r.bucket IS NULL RETURN r.rid AS rid, r.rec AS rec",
      { prefix: this.prefix },
    );
    for (const [rid, raw] of result.values) {
      if (typeof rid !== "string" || typeof raw !== "string") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id !== "string" || typeof ownField(record, "scope") !== "string") continue;
      const bucket = recordTenantBucket(record as MemoryRecord);
      await this.client.run(
        "MATCH (r:OmegaRecord {id: $id}) WHERE r.prefix = $prefix SET r.bucket = $bucket",
        { prefix: this.prefix, id: this.recordId(rid), bucket },
      );
    }
  }

  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  private async learnSequence(): Promise<void> {
    const result = await this.client.run(
      "MATCH (r:OmegaRecord) WHERE r.prefix = $prefix RETURN r.rid AS rid, r.seq AS seq",
      { prefix: this.prefix },
    );
    for (const [rid, seq] of result.values) {
      if (typeof rid !== "string" || typeof seq !== "number" || !Number.isFinite(seq)) {
        continue;
      }
      this.seqById.set(rid, seq);
      this.nextSeq = Math.max(this.nextSeq, seq + 1);
    }
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & {
    readonly retrievalMode: "exact";
  } {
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
        transactions: false,
      },
    };
  }

  async put(
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    _opts?: MemoryStoreMutationOptions,
  ): Promise<MemoryRecord> {
    memoryOperationActor(_opts == null ? undefined : ownField(_opts, "actor"), "put");
    return this.putExact(
      createMemoryRecord(memoryCallerRecord(record, this.tenancy), this.options),
    );
  }

  /** Persist a record EXACTLY as given. The record is ONE property holding the exact JSON string. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> {
    const record = memoryAdministratorRecord(given, "putExact", this.options);
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.client.run(RECORD_UPSERT, {
      rows: [
        {
          id: this.recordId(record.id),
          prefix: this.prefix,
          rid: record.id,
          rec: JSON.stringify(record),
          seq,
          bucket: recordTenantBucket(record),
        },
      ],
    });
    return record;
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    return memoryCallerList(
      options,
      async () =>
        (await this.loadAll()).filter((record) => scope === undefined || record.scope === scope),
      this.tenancy,
      scope,
    );
  }

  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, opts, () => this.loadAll(), this.tenancy))) {
      return false;
    }
    const nodeId = this.recordId(id);
    const existing = await this.client.run(
      "MATCH (r:OmegaRecord {id: $id}) WHERE r.prefix = $prefix RETURN r.rid AS rid",
      { prefix: this.prefix, id: nodeId },
    );
    await this.client.run(
      "MATCH (v:OmegaVector)-[:VECTOR_OF]->(r:OmegaRecord {id: $id}) WHERE r.prefix = $prefix DETACH DELETE v",
      { prefix: this.prefix, id: nodeId },
    );
    await this.client.run(
      "MATCH (r:OmegaRecord {id: $id}) WHERE r.prefix = $prefix DETACH DELETE r",
      { prefix: this.prefix, id: nodeId },
    );
    this.seqById.delete(id);
    return existing.values.length > 0;
  }

  // Same selection seam as every sibling driver: async search(given: MemoryQuery, selection?: ...
  async search(
    given: MemoryQuery,
    selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number },
  ): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy),
      records = await this.loadAdmissible(query);
    const admitted = admittedMemoryRecords(records, query);
    const embedding = await resolveMemoryVectorSearchOptions(
      this,
      query,
      admitted,
      this.embeddingWeight,
    );
    const plan = resolveMemoryRetrievalPlan(query);
    const graph = await resolveMemoryGraphSearchOptions(
      this.graphRecall,
      query,
      records,
      admitted,
      {
        ...(plan?.graphDepth !== undefined ? { depth: plan.graphDepth } : {}),
        ...(plan?.graphWeight !== undefined ? { weight: plan.graphWeight } : {}),
      },
    );
    const lexical = resolveMemoryLexicalSearchOptions(this.lexicalRecall, query, records, admitted);
    return searchAdmittedMemory(records, admitted, query, {
      embedding,
      graph,
      lexical,
      embedder: this.embedder,
      gistCache: this.gistCache,
      selector: this.selectionOff ? undefined : this.selector,
      selection: this.selectionOff ? undefined : selection,
      reload: () => this.loadAdmissible(query),
    });
  }

  private async loadAdmissible(query: MemoryQuery): Promise<MemoryRecord[]> {
    admittedMemoryRecords([], query);
    const buckets = queryTenantBuckets(query);
    if (buckets.length === 0) return [];
    const result =
      buckets.length === 1
        ? await this.client.run(
            "MATCH (r:OmegaRecord) WHERE r.bucket = $bucket AND r.prefix = $prefix RETURN r.rec AS rec, r.seq AS seq",
            { prefix: this.prefix, bucket: buckets[0]! },
          )
        : await this.client.run(
            "MATCH (r:OmegaRecord) WHERE r.bucket IN $buckets AND r.prefix = $prefix RETURN r.rec AS rec, r.seq AS seq",
            { prefix: this.prefix, buckets },
          );
    return sortBySeq(result.values);
  }

  private async loadAll(): Promise<MemoryRecord[]> {
    const result = await this.client.run(
      "MATCH (r:OmegaRecord) WHERE r.prefix = $prefix RETURN r.rec AS rec, r.seq AS seq",
      { prefix: this.prefix },
    );
    return sortBySeq(result.values);
  }

  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const knownResult = await this.client.run(
      "MATCH (v:OmegaVector)-[:VECTOR_OF]->(r:OmegaRecord) WHERE v.prefix = $prefix AND v.space = $space RETURN r.rid AS rid",
      { prefix: this.prefix, space: this.space() },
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
      "document",
    );
    const pending: { record: MemoryRecord; vec: string }[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      pending.push({ record, vec: JSON.stringify(result.vector) });
    }
    await unwindRows(
      this.client,
      VECTOR_UPSERT,
      pending.map(({ record, vec }) => ({
        id: this.vectorId(record.id),
        prefix: this.prefix,
        space: this.space(),
        vec,
      })),
    );
    for (const { record } of pending) {
      await this.client.run(VECTOR_LINK, {
        vid: this.vectorId(record.id),
        rid: this.recordId(record.id),
      });
    }
    return pending.length;
  }

  async vectorSearch(
    given: MemoryVectorSearchRequest,
  ): Promise<MemoryVectorSearchResponse | undefined> {
    const request = memoryVectorSearchRequest(given);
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
        "MATCH (v:OmegaVector)-[:VECTOR_OF]->(r:OmegaRecord) WHERE v.prefix = $prefix AND v.space = $space AND r.rid IN $ids RETURN r.rid AS rid, v.vec AS vec",
        { prefix: this.prefix, space: this.space(), ids },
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
    const rank = new Map(request.recordIds.map((id, index) => [id, index]));
    matches.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {}),
    };
  }

  async dropPrefix(): Promise<void> {
    await this.client.run("MATCH (n:OmegaVector) WHERE n.prefix = $prefix DETACH DELETE n", {
      prefix: this.prefix,
    });
    await this.client.run("MATCH (n:OmegaRecord) WHERE n.prefix = $prefix DETACH DELETE n", {
      prefix: this.prefix,
    });
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}

import { ownField } from "../internal/own-fields.js";
import { pathSegment } from "./path-segment.js";
import { sameHostFetch } from "../same-host-fetch.js";
