import { createHash } from "node:crypto";
import { cosineSimilarity } from "@omega/memory/machinery";
import { createId } from "./id.js";
import { compileFilterPredicate, toPgVectorWhere, whereExpression, type FilterExpr, type PgVectorWhere } from "./metadata-filters.js";
import { ownJsonCopy } from "./own-fields.js";
import type { PostgresThreadStoreClient } from "./postgres-thread-store.js";
import type { Doc, MmrSearchOptions, VectorStore, VectorStoreFilter } from "./vector-store.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import { isWorkflowStateValue } from "./workflow-validation.js";

type Embedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
type Distance = "cosine" | "l2" | "inner";
type Operation = "initialize" | "add" | "delete" | "search";
type ErrorCode = "database_error" | "corrupt_row" | "embedding_error";
type Candidate = { doc: Doc; score: number; vector: number[] };
const metric = {
  cosine: { operator: "<=>", index: "vector_cosine_ops" },
  l2: { operator: "<->", index: "vector_l2_ops" },
  inner: { operator: "<#>", index: "vector_ip_ops" }
} as const;

/** Configuration for one collection in a pgvector table. */
export interface PgVectorStoreOptions {
  /** Caller-owned client with an own query method. For HNSW, dedicate one connection to this store
   * (e.g. a checked-out pool client, not pool.query): an exact retry spans a transaction. */
  client: PostgresThreadStoreClient;
  /** Batch embedder with an own embedBatch method and positive integral dimensions. */
  embedder: Embedder;
  /** Existing PostgreSQL schema; defaults to public. */
  schema?: string;
  /** Table in that schema; defaults to omega_vectors. */
  table?: string;
  /** Collection key, bound on every read and write; defaults to default. */
  collection?: string;
  /** Lazily create the table and requested index; defaults to true. The vector extension must already exist. */
  createTable?: boolean;
  /** Defaults to `none`: exact search, no index creation, even on an existing indexed table.
   * `hnsw` opts into best-effort approximate ranking, with an exact retry for a short page.
   * Vectors wider than 2000 dimensions always use exact search. */
  index?: "hnsw" | "none";
  /** Distance operator and matching index class. Defaults to cosine; public scores are always cosine similarities. */
  distance?: Distance;
}

/** Payload-free failure with no original exception, query parameters, document or query text. */
export class PgVectorStoreError extends Error {
  /** Operation that failed. */
  readonly operation: Operation;
  /** Stable reason for failure. */
  readonly code: ErrorCode;
  /** Valid five-character SQLSTATE, if available. */
  readonly sqlState?: string;

  /** Construct a redacted failure; invalid SQLSTATE strings are not retained. */
  constructor(operation: Operation, code: ErrorCode, sqlState?: string) {
    super(`Vector store ${operation} failed.`);
    this.name = "PgVectorStoreError";
    this.operation = operation;
    this.code = code;
    if (typeof sqlState === "string" && sqlState.length === 5 && /^[A-Z0-9]+$/.exec(sqlState)?.[0] === sqlState) this.sqlState = sqlState;
  }
}

function record(x: unknown): x is Record<string, unknown> { return x !== null && typeof x === "object" && !Array.isArray(x); }
function own<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}
function dense<T>(array: readonly T[]): T[] {
  if (!Array.isArray(array)) throw new TypeError("Expected an array");
  return Array.from({ length: array.length }, (_, i) => {
    if (!Object.hasOwn(array, i)) throw new TypeError("Expected a dense array");
    return array[i] as T;
  });
}
function count(n: unknown): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new TypeError("Expected a nonnegative safe integer");
  return n;
}
function id(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new TypeError("Expected a nonempty id");
  return value;
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || /^[A-Za-z_][A-Za-z_0-9]{0,62}$/.exec(value)?.[0] !== value) throw new TypeError("Invalid PostgreSQL identifier");
  return `"${value}"`;
}
// Scale first so valid tiny or very large numbers survive normalization to pgvector float32.
function unit(raw: unknown, dims: number): number[] {
  if (!Array.isArray(raw) || raw.length !== dims) throw new TypeError("Embedding dimensions do not match");
  let scale = 0;
  const v = dense<unknown>(raw).map(x => {
    if (typeof x !== "number" || !Number.isFinite(x)) throw new TypeError("Embedding coordinates must be finite");
    scale = Math.max(scale, Math.abs(x)); return x;
  });
  if (!scale) return v;
  const scaled = v.map(x => x / scale), norm = Math.sqrt(scaled.reduce((s, x) => s + x * x, 0));
  return scaled.map(x => x / norm);
}
function literal(v: number[]): string { return `[${v.join(",")}]`; }
function metadata(raw: unknown): Record<string, unknown> {
  if (!record(raw)) throw new TypeError("Expected a metadata object");
  try {
    const copy = structuredClone(raw);
    if (isWorkflowStateValue(copy)) return copy;
  } catch { /* Do not expose caller data in the error. */ }
  throw new TypeError("Metadata must be a JSON object");
}
function filterOf(filter: VectorStoreFilter | undefined): {
  predicate?: (doc: Doc) => boolean; json?: string; impossible?: boolean; expression?: FilterExpr;
} {
  if (filter === undefined) return {};
  if (typeof filter === "function") return { predicate: filter };
  if (!record(filter)) throw new TypeError("Expected a metadata record or predicate");
  const expression = whereExpression(filter);
  if (expression !== undefined) return { predicate: compileFilterPredicate(expression), expression };
  const fields: Record<string, unknown> = Object.create(null);
  const equality: Record<string, unknown> = filter;
  for (const k of Object.keys(equality)) {
    const v = own(equality, k);
    // Detached JSON metadata can never strictly equal an object reference or a non-JSON primitive.
    if (!(v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)))) return { impossible: true };
    fields[k] = v;
  }
  return { json: jsonbText(fields) };
}

/**
 * Durable vector search in an existing pgvector-enabled database. Store unit vectors (or zero);
 * all metrics then give equivalent cosine relevance, including orthogonal scores for zero vectors.
 * Metadata must round-trip as a JSON object. Ties use id rather than insertion order. Predicate
 * filters can use one HNSW page; if it does not yield enough matches, they walk exact distance/id
 * pages to exhaustion or the requested count. A `{ where }` expression is translated to parameterised
 * SQL over the jsonb column and every hit is rechecked with the same expression in process. Pages are separate reads, not a snapshot. The caller owns
 * connections, migrations, extension and schema provisioning.
 */
export class PgVectorStore implements VectorStore {
  private readonly exec: PostgresThreadStoreClient["query"];
  private readonly embed: Embedder["embedBatch"];
  private readonly dims: number;
  private readonly relation: string;
  private readonly index: string | undefined;
  private readonly distance: Distance;
  private readonly collection: string;
  private readonly create: boolean;
  private initializing?: Promise<void> | undefined;
  private sessionTail: Promise<void> = Promise.resolve();
  private unusable = false;

  /** Capture the client and embedder methods and validate all SQL identifiers before issuing SQL. */
  constructor(options: PgVectorStoreOptions) {
    const client = own(options, "client"), embedder = own(options, "embedder");
    if (!client || !embedder) throw new TypeError("Expected client and embedder");
    const query = own(client, "query"), embed = own(embedder, "embedBatch");
    if (typeof query !== "function" || typeof embed !== "function") throw new TypeError("Expected own query and embedBatch methods");
    this.exec = (text, values) => Reflect.apply(query, client, [text, values]);
    this.embed = (texts, kind) => Reflect.apply(embed, embedder, [texts, kind]);
    this.dims = count(own(embedder, "dimensions"));
    if (!this.dims) throw new TypeError("Embedding dimensions must be positive");
    const table = identifier(own(options, "table") ?? "omega_vectors");
    this.relation = `${identifier(own(options, "schema") ?? "public")}.${table}`;
    this.distance = own(options, "distance") ?? "cosine";
    if (!Object.hasOwn(metric, this.distance)) throw new TypeError("Unsupported distance");
    this.collection = id(own(options, "collection") ?? "default");
    this.create = own(options, "createTable") ?? true;
    if (typeof this.create !== "boolean") throw new TypeError("createTable must be boolean");
    const index = own(options, "index");
    if (index !== undefined && index !== "none" && index !== "hnsw") throw new TypeError("Unsupported vector index");
    if (index === "hnsw" && this.dims <= 2000) {
      this.index = `"omega_vec_${createHash("sha256").update(`${table}:${this.distance}`).digest("hex").slice(0, 40)}"`;
    }
  }

  // An unrelated read or write must not enter another call's fallback transaction. Only the
  // opt-in mode needs a pinned session; exact-only clients may dispatch independent queries.
  private onSession<T>(run: () => Promise<T>): Promise<T> {
    if (this.index === undefined) return run();
    const result = this.sessionTail.then(run);
    this.sessionTail = result.then(() => undefined, () => undefined);
    return result;
  }
  private sql(operation: Operation, text: string, values?: unknown[]) {
    return this.onSession(() => this.query(operation, text, values));
  }
  private exactRetry(text: string, values: unknown[]) {
    return this.onSession(async () => {
      await this.query("search", "BEGIN");
      try {
        await this.query("search", "SET LOCAL enable_indexscan = off");
        await this.query("search", "SET LOCAL enable_bitmapscan = off");
        const result = await this.query("search", text, values);
        await this.query("search", "COMMIT");
        return result;
      } catch (error) {
        try { await this.query("search", "ROLLBACK"); } catch { this.unusable = true; }
        throw error;
      }
    });
  }
  private async query(operation: Operation, text: string, values?: unknown[]) {
    if (this.unusable) throw new PgVectorStoreError(operation, "database_error");
    try { return await this.exec(text, values); }
    catch (error) {
      let state: unknown;
      try { if (record(error)) state = Object.getOwnPropertyDescriptor(error, "code")?.value; } catch { /* Opaque error. */ }
      throw new PgVectorStoreError(operation, "database_error", typeof state === "string" ? state : undefined);
    }
  }
  private async ready() {
    if (!this.create) return;
    this.initializing ??= (async () => {
      await this.sql("initialize", `CREATE TABLE IF NOT EXISTS ${this.relation} ("id" text NOT NULL, "collection" text NOT NULL, "content" text NOT NULL, "metadata" jsonb NOT NULL, "embedding" vector(${this.dims}) NOT NULL, PRIMARY KEY ("collection", "id"))`);
      if (this.index !== undefined) await this.sql("initialize", `CREATE INDEX IF NOT EXISTS ${this.index} ON ${this.relation} USING hnsw ("embedding" ${metric[this.distance].index})`);
    })().catch((error: unknown) => { this.initializing = undefined; throw error; });
    await this.initializing;
  }
  private async vectors(texts: string[], kind: "document" | "query") {
    let raw: number[][];
    try { raw = await this.embed(texts, kind); }
    catch { throw new PgVectorStoreError(kind === "document" ? "add" : "search", "embedding_error"); }
    if (!Array.isArray(raw) || raw.length !== texts.length) throw new TypeError("Wrong embedding batch size");
    return dense(raw).map(x => unit(x, this.dims));
  }

  /** Atomically upsert a batch; explicit ids take precedence, last duplicate wins, returned ids retain input order. */
  async addDocuments(docs: Doc[], options: { ids?: string[] } = {}): Promise<string[]> {
    const inputs = dense(docs), supplied = own(options, "ids");
    const ids = supplied === undefined ? undefined : dense(supplied).map(id);
    if (ids && ids.length !== inputs.length) throw new TypeError("ids must match document count");
    const snapshots = inputs.map((doc, i) => {
      const content = own(doc, "pageContent");
      if (typeof content !== "string") throw new TypeError("Expected document text");
      const key = ids ? ids[i]! : own(doc, "id");
      return { key: key === undefined ? createId("doc") : id(key), content, json: jsonbText(ownJsonCopy(metadata(own(doc, "metadata")))) };
    });
    if (!snapshots.length) return [];
    const vectors = await this.vectors(snapshots.map(d => d.content), "document");
    const unique = new Map(snapshots.map((d, i) => [d.key, i]));
    const values: unknown[] = [this.collection];
    const tuples = Array.from(unique.values(), i => {
      const d = snapshots[i]!, n = values.length;
      values.push(d.key, columnText(d.content), d.json, literal(vectors[i]!));
      return `($1, $${n+1}, $${n+2}, $${n+3}::jsonb, $${n+4}::vector)`;
    });
    await this.ready();
    await this.sql("add", `INSERT INTO ${this.relation} ("collection", "id", "content", "metadata", "embedding") VALUES ${tuples.join(", ")} ON CONFLICT ("collection", "id") DO UPDATE SET "content" = EXCLUDED."content", "metadata" = EXCLUDED."metadata", "embedding" = EXCLUDED."embedding"`, values);
    return snapshots.map(d => d.key);
  }

  /** Delete known ids only in this collection; an empty request does not initialize the store. */
  async delete(ids: string[]): Promise<void> {
    const keys = dense(ids).map(id);
    if (!keys.length) return;
    await this.ready();
    await this.sql("delete", `DELETE FROM ${this.relation} WHERE "collection" = $1 AND "id" = ANY($2::text[])`, [this.collection, keys]);
  }

  /** Return up to k documents (default four), breaking equal scores by id. */
  async similaritySearch(query: string, k = 4, filter?: VectorStoreFilter): Promise<Doc[]> {
    return (await this.similaritySearchWithScore(query, k, filter)).map(([doc]) => doc);
  }
  /** Return detached documents with cosine similarity in [-1, 1], or zero for either zero vector. */
  async similaritySearchWithScore(query: string, k = 4, filter?: VectorStoreFilter): Promise<[Doc, number][]> {
    return (await this.rank(query, count(k), filter, false)).map(({ doc, score }) => [doc, score]);
  }
  /** Fetch at most fetchK candidates (default 20); start with the most relevant, then balance relevance and diversity. */
  async maxMarginalRelevanceSearch(query: string, options: MmrSearchOptions): Promise<Doc[]> {
    const k = count(own(options, "k")), fetchK = count(own(options, "fetchK") ?? 20), lambda = own(options, "lambda") ?? 0.5;
    if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) throw new TypeError("lambda must be in [0,1]");
    const pool = await this.rank(query, k ? fetchK : 0, own(options, "filter"), true);
    if (!pool.length) return [];
    const selected = [pool.shift()!], penalty = pool.map(() => -Infinity);
    while (selected.length < k && pool.length) {
      let best = 0, max = -Infinity;
      const latest = selected[selected.length - 1]!.vector;
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i]!;
        penalty[i] = Math.max(penalty[i]!, cosineSimilarity(latest, c.vector));
        const value = lambda * c.score - (1 - lambda) * penalty[i]!;
        if (value > max || (value === max && Buffer.compare(Buffer.from(c.doc.id!), Buffer.from(pool[best]!.doc.id!)) < 0)) { best = i; max = value; }
      }
      selected.push(pool.splice(best, 1)[0]!); penalty.splice(best, 1);
    }
    return selected.map(c => c.doc);
  }

  private async rank(query: string, limit: number, filter: VectorStoreFilter | undefined, embeddings: boolean): Promise<Candidate[]> {
    if (typeof query !== "string") throw new TypeError("Expected query text");
    const { predicate, json, impossible, expression } = filterOf(filter);
    if (!limit || impossible) return [];
    const [q] = await this.vectors([query], "query"), zero = q!.every(x => x === 0);
    const params: unknown[] = [this.collection, literal(q!)];
    let where = json === undefined ? "" : ` AND "metadata" @> $${params.push(json)}::jsonb`;
    if (expression !== undefined) {
      // Pushed down for ranking; every hit is still rechecked with the predicate below.
      const pushed: PgVectorWhere = toPgVectorWhere(expression, "metadata", params.length + 1);
      params.push(...pushed.params);
      where = ` AND (${pushed.sql})`;
    }
    const pageSize = predicate ? Math.min(1024, 4 * limit) : limit;
    const take = `$${params.push(pageSize)}`, skip = `$${params.length + 1}`;
    const scoped = `FROM ${this.relation} WHERE "collection" = $1${where}`;
    // Omitting CREATE INDEX is not enough: another collection may already have built HNSW
    // on this table. In exact mode rank a materialized set, not the indexed base relation.
    const exactSource = `WITH eligible AS MATERIALIZED (SELECT "id", "content", "metadata", "embedding" ${scoped}) `;
    let ann = this.index !== undefined && !zero;
    const firstPageDecisions = ann && predicate ? new Map<string, boolean>() : undefined;
    await this.ready();
    const accepted: Candidate[] = [];
    for (let offset = 0; ;) {
      const window = `LIMIT ${take}${offset ? ` OFFSET ${skip}` : ""}`;
      const end = offset ? `(${take}::bigint + ${skip}::bigint)` : take;
      const text = (ann ? "" : exactSource) + this.rankedPage(ann ? scoped : "FROM eligible WHERE true", embeddings, zero, window, end);
      const values = offset ? [...params, offset] : params;
      let page = this.decodePage(await this.sql("search", text, values), embeddings);
      if (ann && page.length < pageSize) {
        page = this.decodePage(await this.exactRetry(text, values), embeddings);
        ann = false;
      }
      for (const candidate of page) {
        const key = candidate.doc.id!;
        const keep = !predicate || (firstPageDecisions?.get(key) ?? predicate(structuredClone(candidate.doc)));
        if (ann) firstPageDecisions?.set(key, keep);
        if (keep) accepted.push(candidate);
        if (accepted.length === limit) return accepted;
      }
      if (!predicate || page.length < pageSize) return accepted;
      if (ann) {
        // ANN and exact pages need not share a prefix. Restart exact ranking rather than
        // skipping unseen rows; reuse decisions only for the bounded first page's ids.
        ann = false;
        accepted.length = 0;
      } else offset += pageSize;
    }
  }

  private rankedPage(from: string, embeddings: boolean, zero: boolean, window: string, end: string): string {
    const fields = '"id", "content", "metadata"';
    const columns = fields + (embeddings ? ', "embedding"::text AS "embedding"' : "");
    const tie = '"id" COLLATE "C" ASC';
    const raw = `"embedding" ${metric[this.distance].operator} $2::vector`;
    if (zero || this.distance === "inner") {
      // Dotting with a zero query gives zero for every document, including stored zeros.
      const distance = zero ? '"embedding" <#> $2::vector' : raw;
      return `SELECT ${columns}, -(${distance}) AS "score" ${from} ORDER BY ${zero ? "" : `${raw} ASC, `}${tie} ${window}`;
    }
    // A zero has cosine relevance 0, but its raw cosine distance is NaN and raw L2 distance
    // to a unit vector is 1 (not sqrt(2)). Merge two bounded, tie-stable prefixes BEFORE paging.
    const isZero = '("embedding" <#> "embedding")';
    const normal = `SELECT ${columns}, ${raw} AS "distance" ${from} AND ${isZero} <> 0 ORDER BY ${raw} ASC, ${tie} LIMIT ${end}`;
    const orthogonal = this.distance === "cosine" ? "1::float8" : "sqrt(2::float8)";
    const zeros = `SELECT ${columns}, ${orthogonal} AS "distance" ${from} AND ${isZero} = 0 ORDER BY ${tie} LIMIT ${end}`;
    const score = this.distance === "cosine" ? '1 - "distance"' : `CASE WHEN "distance" = ${orthogonal} THEN 0 ELSE 1 - "distance" * "distance" / 2 END`;
    return `SELECT ${fields}${embeddings ? ', "embedding"' : ""}, ${score} AS "score" FROM ((${normal}) UNION ALL (${zeros})) AS ranked ORDER BY "distance" ASC, ${tie} ${window}`;
  }

  private decodePage(result: { rows: Record<string, unknown>[] }, embeddings: boolean): Candidate[] {
    try {
      const rows = own(result, "rows");
      if (!Array.isArray(rows)) throw new Error();
      return dense(rows).map(row => {
        const key = id(own(row, "id")), content = own(row, "content"), meta = own(row, "metadata"), score = own(row, "score");
        if (typeof content !== "string" || typeof score !== "number" || !Number.isFinite(score)) throw new Error();
        const doc = { id: key, pageContent: content, metadata: metadata(typeof meta === "string" ? JSON.parse(meta) : meta) };
        const embedding = embeddings ? own(row, "embedding") : undefined;
        return { doc, score: Math.min(1, Math.max(-1, score)) || 0, vector: embeddings ? unit(typeof embedding === "string" ? JSON.parse(embedding) : embedding, this.dims) : [] };
      });
    } catch { throw new PgVectorStoreError("search", "corrupt_row"); }
  }
}
import { columnText, jsonbText } from "./jsonb-text.js";
