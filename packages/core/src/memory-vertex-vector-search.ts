import { createHash } from "node:crypto";

import {
  admittedMemoryRecords, memoryCallerMayDeleteId, memoryCallerList, memoryCallerQuery, memoryCallerRecord, memoryAdministratorRecord, memoryOperationActor, memoryVectorSearchRequest, resolveMemoryTenancy, type MemoryTenancy,
  createMemoryRecord, resolveMemoryStoreWriteGate,
  resolveMemoryRetrievalPlan,
  MemoryGistCache,
  searchAdmittedMemory,
  type MemoryConnectorDescriptor,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryStoreMutationOptions, type MemoryDeleteOptions, type MemoryListOptions
} from "@omega/memory/stores";
import { embedTextsBatched, memoryRecordEmbeddingText, type MemoryEmbedder } from "@omega/memory/machinery";
import { resolveStoreEmbedder } from "@omega/memory/machinery";
import { createMemoryGraphRecall, resolveMemoryGraphSearchOptions, type MemoryGraphRecall } from "@omega/memory/machinery";
import { resolveMemoryLexicalSearchOptions, type MemoryLexicalRecall } from "@omega/memory/machinery";
import { resolveStoreLexicalRecall } from "@omega/memory/machinery";
import { resolveStoreSelector, type MemorySelector } from "@omega/memory/machinery";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "@omega/memory/machinery";
import {
  createVertexVectorSearchFetchTransport,
  VertexVectorSearchRequestError,
  type VertexVectorSearchFetchTransportOptions,
  type VertexVectorSearchTransport
} from "./memory-vertex-vector-search-client.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "./types.js";

/**
 * THE FIRST SaaS MEMORY BACKEND: records and vectors in Google Vertex AI Vector Search, the managed
 * ANN service both mem0 (`vertex_ai_vector_search.py`) and LangChain ship connectors for.
 *
 * ## What the service is, and what this driver refuses to pretend
 *
 * Vector Search stores DATAPOINTS (id, float32 `featureVector`, categorical `restricts`, a
 * `embeddingMetadata` key-value map) behind two planes: writes to the regional control plane
 * against the INDEX; reads (`readIndexDatapoints`, `findNeighbors`) against the ENDPOINT a deployed
 * copy serves from. Four service facts shape everything here — the first three read out of the
 * published v1 discovery document rather than assumed, the fourth MEASURED live because the
 * document does not state it:
 *
 *  - **There is NO enumeration API.** Reads are by-id or by-neighbor; nothing lists a corpus. So the
 *    corpus roster lives in a MANIFEST datapoint (`[[id, seq], …]` as a JSON string), learned once at
 *    `open` and written through on every mutation. Two processes writing one prefix can tear that
 *    roster — single-writer is the supported deployment, exactly as `memory-qdrant.ts` states for its
 *    process-owned `seq`.
 *  - **`featureVector` is float32.** The same precision trap as pgvector's `vector` column and
 *    Qdrant's native vector, one cloud over. The exact float64 vector rides in `embeddingMetadata`
 *    as a JSON **string** (`exact`); the native vector exists solely to carry the ANN index for
 *    `"ann"` mode. Scores never read it.
 *  - **Records ride as JSON strings too** (`record` in `embeddingMetadata`) — a structured Struct
 *    payload is the jsonb key-reorder trap wearing protobuf clothes. A string round-trips or it does
 *    not; it cannot be "semantically equal".
 *  - **`readIndexDatapoints` is ALL-OR-NOTHING** (measured live 2026-08-08 on a deployed index): a
 *    batch holding ANY absent id answers 404 `"<id>[,<id>…] entity does not exist in the dataset"`
 *    naming the missing ids comma-separated, no partial result — the first edition of the fake
 *    assumed "absent ⇒ omitted" and the live smoke refuted it. This driver PROBES for absence (the
 *    fresh manifest at `open`, the not-yet-embedded vectors in `indexVectors`, admitted ids another
 *    embedder never stored), so `readDatapoints` drops exactly the ids the service named and
 *    retries; every OTHER 404 stays an error, so a wrong endpoint fails loud instead of reading
 *    forever-empty.
 *
 * Datapoint ids are sha256 hex of a prefix-qualified key: deterministic, collision-safe, and free of
 * any charset/length assumption about what the service accepts. Restricts carry the store's
 * namespace (`omega_ns` = the datapoint prefix) and kind, so many stores can share ONE deployed
 * index — an index is a resource that takes tens of minutes to deploy and bills per node-hour, so
 * "collection per store" is not a shape this backend can afford — and an `"ann"` query clamps to its
 * own namespace, kind=vector, embedder space, and the ADMITTED ids, all pushed down as restricts.
 *
 * ## The same law, the same bar
 *
 * `search` loads every record, admits, resolves the four legs and calls the identical
 * `searchMemoryRecords` — the backend serves candidates and vectors and NEVER ranks. Held to the
 * identical suite (`memory-store-conformance.ts`) as every sibling. Because the service is SaaS —
 * no daemon a runner can start — the kit runs against an injectable FAKE transport that implements
 * the discovery-document semantics (float32 truncation included), and the row is labelled
 * **KIT-PASS(FAKE)**, never conflated with a daemon-proven PASS. The live smoke
 * (`memory-vertex-vector-search.live.test.ts`) is the arm that can refute the fake's assumptions —
 * FIRST among them that `readIndexDatapoints` returns `embeddingMetadata` byte-identically — and it
 * skips visibly, by name, when credentials or a deployed index are absent.
 *
 * ## Honest limits, stated rather than discovered
 *
 *  - Streaming upserts are eventually consistent at the endpoint: a read racing a write can lag by
 *    seconds on the REAL service. The kit's byte-identity is therefore only claimed on the fake; the
 *    live smoke polls until visible and says so.
 *  - `delete` removes the record and the CURRENT embedder space's vector; vectors another embedder
 *    left behind are unreachable (their derived ids include the embedder id) but not reclaimed.
 *  - Manifest and metadata sizes are bounded by service limits this driver does not probe; the kit
 *    corpus cannot reach them. No operation log, no blocks, no snapshots: `MemoryStore` +
 *    `MemoryVectorSource`, deliberately NOT a `MemoryConnector`, for the reason `memory-pgvector.ts`
 *    states.
 */

export interface VertexVectorSearchStoreOptions extends MemoryStoreEmbeddingOptions {
  /** Full index resource name: `projects/{p}/locations/{l}/indexes/{id}`. Writes address this. */
  readonly indexName: string;
  /** Full endpoint resource name: `projects/{p}/locations/{l}/indexEndpoints/{id}`. Reads address this. */
  readonly endpointName: string;
  /** The deployed-index id serving reads on the endpoint. */
  readonly deployedIndexId: string;
  /** Base URL reads go to — `https://{publicEndpointDomainName}` for a public endpoint. */
  readonly queryBaseUrl: string;
  /** Base URL writes go to. Defaults to the regional control plane derived from {@link indexName}. */
  readonly controlBaseUrl?: string;
  /** The index's immutable vector width. Required: every datapoint must carry a well-formed vector. */
  readonly vectorDimensions: number;
  /**
   * The namespace this store uses within the shared index, so many stores can share one deployment.
   *
   * @default "omega_memory"
   */
  readonly datapointPrefix?: string;
  /** The transport. Omit to build a fetch transport from {@link vertex}. */
  readonly transport?: VertexVectorSearchTransport;
  /** Options for the default fetch transport. Ignored when {@link transport} is supplied. */
  readonly vertex?: VertexVectorSearchFetchTransportOptions;
  /**
   * How candidate vectors are fetched. `"exact"` reads the admitted records' vectors by id and scores
   * them locally, so results match the in-process store. `"ann"` asks the service for approximate
   * nearest neighbours among those records, which is faster on large indexes but can rank differently.
   *
   * @default "exact"
   */
  readonly retrievalMode?: "exact" | "ann";
  /**
   * How many neighbours each `"ann"` query asks the service for.
   *
   * @default 64
   */
  readonly annLimit?: number;
}

/** Datapoints per write/read request — conservative against unpublished per-request caps. */
const WRITE_CHUNK = 100;
const READ_CHUNK = 100;

/** Fold a prefix-qualified key into the datapoint id actually sent to the service. Deterministic,
 * collision-safe at sha256 strength, and never surfaced: metadata carries the real id. Exported so
 * the conformance runner's out-of-band perturbation arm can address a stored vector. */
export function vertexVectorSearchDatapointId(prefix: string, kind: "record" | "vector" | "manifest", key: string): string {
  return createHash("sha256").update(`${prefix}\u0000${kind}\u0000${key}`).digest("hex");
}

/** The datapoint id of a record's vector in ONE embedder's space — the separator stays private to
 * this module; tests and the kit runner address stored vectors through this. */
export function vertexVectorSearchVectorDatapointId(prefix: string, embedderId: string, recordId: string): string {
  return vertexVectorSearchDatapointId(prefix, "vector", `${embedderId}\u0000${recordId}`);
}

interface VertexDatapoint {
  readonly datapointId?: unknown;
  readonly featureVector?: unknown;
  readonly restricts?: unknown;
  readonly embeddingMetadata?: Record<string, unknown>;
}

export class VertexVectorSearchMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "vertex-vector-search";

  private readonly transport: VertexVectorSearchTransport;
  private readonly writeUrl: (verb: "upsertDatapoints" | "removeDatapoints") => string;
  private readonly readUrl: (verb: "readIndexDatapoints" | "findNeighbors") => string;
  private readonly deployedIndexId: string;
  private readonly prefix: string;
  private readonly dimensions: number;
  private readonly mode: "exact" | "ann";
  private readonly annLimit: number;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  /** id -> seq, THE roster (see module header): learned from the manifest at `open`, written
   * through on every mutation, because the service cannot enumerate. */
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;

  private constructor(transport: VertexVectorSearchTransport, private readonly options: VertexVectorSearchStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    const gate = Object.create(null) as PropertyDescriptor; // null prototype: a polluted Object.prototype.get cannot make this an accessor
    gate.value = resolveMemoryStoreWriteGate(options.writeGate) ?? false;
    Object.defineProperty(this, Symbol.for("omega.memory.store-write-gate"), gate);
    this.transport = transport;
    const control = (options.controlBaseUrl ?? deriveControlBaseUrl(options.indexName)).replace(/\/$/, "");
    const query = options.queryBaseUrl.replace(/\/$/, "");
    this.writeUrl = (verb) => `${control}/v1/${options.indexName}:${verb}`;
    this.readUrl = (verb) => `${query}/v1/${options.endpointName}:${verb}`;
    this.deployedIndexId = options.deployedIndexId;
    this.prefix = options.datapointPrefix ?? "omega_memory";
    this.dimensions = options.vectorDimensions;
    this.mode = options.retrievalMode ?? "exact";
    this.annLimit = options.annLimit ?? 64;
    // The same four resolvers, in the same order, as `InMemoryMemoryStore` and every sibling driver.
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

  /** Open a store on a deployed index and learn the roster from the manifest datapoint. */
  static async open(options: VertexVectorSearchStoreOptions): Promise<VertexVectorSearchMemoryStore> {
    const transport = options.transport ?? createVertexVectorSearchFetchTransport(options.vertex ?? {});
    const store = new VertexVectorSearchMemoryStore(transport, options);
    await store.learnManifest();
    return store;
  }

  private dpId(kind: "record" | "vector" | "manifest", key: string): string {
    return vertexVectorSearchDatapointId(this.prefix, kind, key);
  }

  private vectorKey(recordId: string): string {
    return `${this.embedder?.id ?? "unknown"}\u0000${recordId}`;
  }

  /** Every datapoint carries a well-formed vector of the index's width; for record and manifest
   * rows it is the constant e1 — never zeros, which cosine-configured indexes reject. */
  private freightVector(): number[] {
    const vector = new Array<number>(this.dimensions).fill(0);
    vector[0] = 1;
    return vector;
  }

  private restricts(kind: "record" | "vector" | "manifest", extra: { namespace: string; allowList: string[] }[] = []) {
    return [
      { namespace: "omega_ns", allowList: [this.prefix] },
      { namespace: "omega_kind", allowList: [kind] },
      ...extra
    ];
  }

  private async learnManifest(): Promise<void> {
    const rows = await this.readDatapoints([this.dpId("manifest", "")]);
    const raw = rows[0]?.embeddingMetadata?.manifest;
    if (typeof raw !== "string") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) {
      return;
    }
    for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number") {
        this.seqById.set(entry[0], entry[1]);
        this.nextSeq = Math.max(this.nextSeq, entry[1] + 1);
      }
    }
  }

  /** Write the roster through — one manifest datapoint whose metadata is a JSON STRING. */
  private async writeManifest(): Promise<void> {
    await this.upsert([
      {
        datapointId: this.dpId("manifest", ""),
        featureVector: this.freightVector(),
        restricts: this.restricts("manifest"),
        embeddingMetadata: { manifest: JSON.stringify([...this.seqById.entries()]) }
      }
    ]);
  }

  private async upsert(datapoints: Record<string, unknown>[]): Promise<void> {
    for (let start = 0; start < datapoints.length; start += WRITE_CHUNK) {
      await this.transport.request("POST", this.writeUrl("upsertDatapoints"), {
        datapoints: datapoints.slice(start, start + WRITE_CHUNK)
      });
    }
  }

  /** By-id read with "absent ⇒ omitted" semantics BUILT on the measured all-or-nothing wire (module
   * header, fourth fact): a 404 naming requested ids drops exactly those ids and retries — each
   * round removes at least one, bounded by the chunk — and any 404 naming anything else (wrong
   * endpoint, wrong deployed id, a renamed message) is rethrown. Absence is DATA on this driver's
   * probing paths; silence about everything else would be a store that reads empty instead of
   * failing. */
  private async readDatapoints(ids: readonly string[]): Promise<VertexDatapoint[]> {
    const out: VertexDatapoint[] = [];
    for (let start = 0; start < ids.length; start += READ_CHUNK) {
      const remaining = new Set(ids.slice(start, start + READ_CHUNK));
      while (remaining.size > 0) {
        try {
          const response = (await this.transport.request("POST", this.readUrl("readIndexDatapoints"), {
            deployedIndexId: this.deployedIndexId,
            ids: [...remaining]
          })) as { datapoints?: VertexDatapoint[] };
          out.push(...(response?.datapoints ?? []));
          break;
        } catch (error) {
          const missing = (missingDatapointIdsOf(error) ?? []).filter((id) => remaining.has(id));
          if (missing.length === 0) {
            throw error;
          }
          for (const id of missing) {
            remaining.delete(id);
          }
        }
      }
    }
    return out;
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" | "ann" } {
    return {
      retrievalMode: this.mode,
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

  /** Persist a record EXACTLY as given — the record is a JSON STRING in `embeddingMetadata`, and a
   * replaced record keeps its seq so replacement does not reorder the corpus. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const seq = this.seqById.get(record.id) ?? this.nextSeq++;
    this.seqById.set(record.id, seq);
    await this.upsert([
      {
        datapointId: this.dpId("record", record.id),
        featureVector: this.freightVector(),
        restricts: this.restricts("record"),
        embeddingMetadata: { record: JSON.stringify(record) }
      }
    ]);
    await this.writeManifest();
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
    const existed = this.seqById.delete(id);
    await this.transport.request("POST", this.writeUrl("removeDatapoints"), {
      datapointIds: [this.dpId("record", id), this.dpId("vector", this.vectorKey(id))]
    });
    if (existed) {
      await this.writeManifest();
    }
    return existed;
  }

  /** The identical retrieval law, over records that happen to live in Vertex AI Vector Search —
   * line for line the shape of `QdrantMemoryStore.search`, which is the whole claim of the seam. */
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
    const roster = [...this.seqById.entries()].sort((a, b) => a[1] - b[1]);
    const points = await this.readDatapoints(roster.map(([id]) => this.dpId("record", id)));
    const byDpId = new Map<string, VertexDatapoint>();
    for (const point of points) {
      if (typeof point.datapointId === "string") {
        byDpId.set(point.datapointId, point);
      }
    }
    const records: MemoryRecord[] = [];
    for (const [id] of roster) {
      const raw = byDpId.get(this.dpId("record", id))?.embeddingMetadata?.record;
      if (typeof raw !== "string") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        records.push(record as MemoryRecord);
      }
    }
    return records;
  }

  /** Embed every record that has no stored vector IN THIS EMBEDDER'S SPACE, and persist. The space
   * lives in the derived datapoint id, so another embedder's vector is simply never addressed. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const records = await this.loadAll();
    const stored = await this.readDatapoints(records.map((record) => this.dpId("vector", this.vectorKey(record.id))));
    const known = new Set(stored.map((point) => point.datapointId).filter((id): id is string => typeof id === "string"));
    const missing = records.filter((record) => !known.has(this.dpId("vector", this.vectorKey(record.id))));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    const points: Record<string, unknown>[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; persisting one would pin
      // a transient outage into every future cosine, durably.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      points.push({
        datapointId: this.dpId("vector", this.vectorKey(record.id)),
        // The native vector is float32 freight for the ANN index and is never scored; `exact` is
        // the score input, as a string so nothing can renumber it.
        featureVector: [...result.vector],
        restricts: this.restricts("vector", [
          { namespace: "omega_space", allowList: [this.embedder.id ?? "unknown"] },
          { namespace: "omega_id", allowList: [record.id] }
        ]),
        embeddingMetadata: { id: record.id, embedder_id: this.embedder.id ?? "unknown", exact: JSON.stringify(result.vector) }
      });
    }
    await this.upsert(points);
    return points.length;
  }

  /** Serve the embedding leg from the deployed index. Declines (⇒ in-process fallback) without an
   * embedder, an admitted set, or a query vector — every decline a fallback, none an error. */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const points =
      this.mode === "ann" ? await this.annCandidates(queryEmbedding, request) : await this.exactCandidates(request);
    const admitted = new Set(request.recordIds);
    const matches: { id: string; vector: number[] }[] = [];
    for (const point of points) {
      const metadata = point.embeddingMetadata ?? {};
      if (typeof metadata.id !== "string" || typeof metadata.exact !== "string" || !admitted.has(metadata.id)) {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(metadata.exact);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((v) => typeof v === "number")) {
        matches.push({ id: metadata.id, vector });
      }
    }
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }

  /** Exact mode: address the admitted set's vectors BY ID — no ANN in the loop, byte-identical. */
  private async exactCandidates(request: MemoryVectorSearchRequest): Promise<VertexDatapoint[]> {
    return this.readDatapoints(request.recordIds.map((id) => this.dpId("vector", this.vectorKey(id))));
  }

  /** `ann` mode: the service's neighbors, clamped by restricts to this namespace, kind=vector, this
   * embedder's space, and the ADMITTED ids — the filter pushed down rather than merely applied on
   * return. NOT byte-identical to the in-process arm, by construction, like every sibling's `ann`. */
  private async annCandidates(queryEmbedding: readonly number[], request: MemoryVectorSearchRequest): Promise<VertexDatapoint[]> {
    const response = (await this.transport.request("POST", this.readUrl("findNeighbors"), {
      deployedIndexId: this.deployedIndexId,
      returnFullDatapoint: true,
      queries: [
        {
          neighborCount: this.annLimit,
          datapoint: {
            datapointId: "query",
            featureVector: [...queryEmbedding],
            restricts: this.restricts("vector", [
              { namespace: "omega_space", allowList: [this.embedder?.id ?? "unknown"] },
              { namespace: "omega_id", allowList: [...request.recordIds] }
            ])
          }
        }
      ]
    })) as { nearestNeighbors?: { neighbors?: { datapoint?: VertexDatapoint }[] }[] };
    const neighbors = response?.nearestNeighbors?.[0]?.neighbors ?? [];
    return neighbors.map((neighbor) => neighbor.datapoint).filter((point): point is VertexDatapoint => point !== undefined);
  }

  async close(): Promise<void> {
    await this.transport.close?.();
  }
}

// The transport ships through this module's own re-export (the MongoDB stance), so the product
// barrel spends exactly ONE line on this backend.
export {
  createVertexVectorSearchFetchTransport,
  VertexVectorSearchRequestError,
  type VertexVectorSearchFetchTransportOptions,
  type VertexVectorSearchTransport
} from "./memory-vertex-vector-search-client.js";

/** The ONE 404 the driver may treat as data: the service naming the datapoint ids that do not
 * exist — `"<id>[,<id>…] entity does not exist in the dataset"`, COMMA-SEPARATED when several are
 * missing (both shapes measured live 2026-08-08: solo probes, then a three-missing batch in the
 * smoke). Returns the named ids; `undefined` for every other failure, which callers must rethrow.
 * An id that itself contains a comma would split wrong here and fail the caller's membership check
 * — fail loud — but this driver's ids are sha256 hex, which cannot. */
function missingDatapointIdsOf(error: unknown): string[] | undefined {
  if (!(error instanceof VertexVectorSearchRequestError) || error.status !== 404) {
    return undefined;
  }
  const message = (error.body as { error?: { message?: unknown } } | undefined)?.error?.message;
  if (typeof message !== "string") {
    return undefined;
  }
  return /^(.+) entity does not exist in the dataset$/.exec(message)?.[1]?.split(",");
}

/** `projects/{p}/locations/{l}/indexes/{id}` → the regional control plane that owns it. */
function deriveControlBaseUrl(indexName: string): string {
  const location = /\/locations\/([^/]+)\//.exec(indexName)?.[1];
  if (location === undefined) {
    throw new Error(`cannot derive a control-plane host from index name "${indexName}"; pass controlBaseUrl`);
  }
  return `https://${location}-aiplatform.googleapis.com`;
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./own-fields.js";
