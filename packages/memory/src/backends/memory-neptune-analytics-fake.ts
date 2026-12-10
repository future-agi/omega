import { NEPTUNE_ANALYTICS_STATEMENTS, type NeptuneAnalyticsTransport } from "./memory-neptune-analytics.js";

/**
 * AN IN-PROCESS EMULATOR OF THE NEPTUNE ANALYTICS DATA PLANE — the bed the conformance kit runs the
 * Neptune Analytics driver against, because Neptune Analytics is SaaS-only: there is no daemon to
 * `docker run`, so the sibling drivers' "kit against a real server" evidence class does not exist
 * here at $0.
 *
 * ## This is NOT a Cypher engine, on purpose
 *
 * It implements EXACTLY the ten constant statements in `NEPTUNE_ANALYTICS_STATEMENTS` and throws on
 * anything else — the same discipline as `memory-neptune-fake.ts`, and for the same reason: a
 * half-emulated query language is a fake that flatters. The statements are imported from the driver
 * rather than retyped, so the two cannot fall out of sync.
 *
 * ## What a green kit run against THIS proves, and what it does not
 *
 * DRIVER LOGIC only. The `{"results": [...]}` envelope, the JSON `ExecuteQuery` body with
 * `language: "OPEN_CYPHER"`, and the semantics of `neptune.algo.vectors.upsert` /
 * `neptune.algo.vectors.topK.byEmbedding` are transcribed from the published documentation and stay
 * ASSUMED until `memory-neptune-analytics.live.test.ts` buys them against a real graph. Hence
 * `KIT-PASS(FAKE)`.
 *
 * ## Deliberate fidelities (each one exists to catch a real driver bug)
 *
 *  - **One vector index per graph, at a FIXED dimension.** `upsert` with a mismatched width throws,
 *    as the documentation says it does, so a driver that wrote another embedder space's vectors
 *    into the native index dies here.
 *  - **One embedding per NODE.** Upserting replaces; there is no per-space native storage, which is
 *    exactly why the driver keeps multi-space truth in the `exact` string properties.
 *  - **`topK.byEmbedding` ranks by SQUARED EUCLIDEAN distance** and searches the WHOLE graph — it
 *    is not partition-aware and no `vertexFilter` is emitted, so a driver that failed to re-check
 *    `partition`/`embedderId` on the results would leak across either boundary and the tenancy
 *    sweep would see it.
 *  - `MATCH` returns rows in the graph's own order — here, id order — NEVER insertion order.
 */

interface RecordNode {
  readonly partition: string;
  readonly id: string;
  seq: number;
  scope: string;
  record: string;
}

interface VectorNode {
  readonly partition: string;
  readonly embedderId: string;
  readonly id: string;
  exact: string;
  /** The graph's single native embedding for this node, when one has been upserted. */
  embedding?: number[];
}

export interface FakeNeptuneAnalyticsOptions {
  /** The graph's vector-index dimension, fixed at graph creation (documented range 1..65,535).
   * Omit to emulate a graph created WITHOUT a vector index, where any upsert throws. */
  readonly vectorDimension?: number;
}

export interface FakeNeptuneAnalyticsTransport extends NeptuneAnalyticsTransport {
  /** Every statement, recorded for wiring assertions. */
  readonly calls: { query: string; parameters?: Record<string, unknown> }[];
  /** The LIVE node maps — the door the stored-vector falsifier perturbs through, out of band. */
  readonly records: Map<string, RecordNode>;
  readonly vectors: Map<string, VectorNode>;
}

/** Composite map keys, EXPORTED so a test never hand-concatenates one, and built with
 * `JSON.stringify`, which is injective and printable. */
export const fakeAnalyticsRecordKey = (partition: string, id: string): string => JSON.stringify(ownJsonCopy([partition, id]));
export const fakeAnalyticsVectorKey = (partition: string, embedderId: string, id: string): string =>
  JSON.stringify(ownJsonCopy([partition, embedderId, id]));

function requireString(parameters: Record<string, unknown>, name: string): string {
  const value = parameters[name];
  if (typeof value !== "string") {
    throw new Error(`fake-neptune-analytics 400: parameter $${name} must be a string`);
  }
  return value;
}

/** Squared Euclidean — the metric `topK.byEmbedding` documents. The driver never reads the score,
 * only the node set, but emulating the wrong metric would hide a driver that did. */
function squaredEuclidean(a: readonly number[], b: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    total += delta * delta;
  }
  return total;
}

/** Build a fresh, EMPTY emulated graph. Each conformance `create` gets its own. */
export function createFakeNeptuneAnalyticsTransport(options: FakeNeptuneAnalyticsOptions = {}): FakeNeptuneAnalyticsTransport {
  const records = new Map<string, RecordNode>();
  const vectors = new Map<string, VectorNode>();
  const calls: { query: string; parameters?: Record<string, unknown> }[] = [];

  return {
    calls,
    records,
    vectors,
    async executeQuery(query: string, parameters?: Record<string, unknown>): Promise<{ results: unknown[] }> {
      calls.push({ query, ...(parameters !== undefined ? { parameters } : {}) });
      const args = parameters ?? {};

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.ping) {
        return { results: [{ ok: 1 }] };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.upsertRecord) {
        const partition = requireString(args, "partition");
        const id = requireString(args, "id");
        const key = fakeAnalyticsRecordKey(partition, id);
        const existing = records.get(key);
        // `coalesce(n.seq, $seq)`: an existing node keeps its seq, so replacement cannot reorder.
        const seq = existing?.seq ?? Number(args.seq);
        records.set(key, { partition, id, seq, scope: requireString(args, "scope"), record: requireString(args, "record") });
        return { results: [{ seq }] };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.loadRecords) {
        const partition = requireString(args, "partition");
        return {
          results: [...records.values()]
            .filter((node) => node.partition === partition)
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((node) => ({ id: node.id, seq: node.seq, record: node.record }))
        };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.deleteRecord) {
        records.delete(fakeAnalyticsRecordKey(requireString(args, "partition"), requireString(args, "id")));
        return { results: [] };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.upsertVectors) {
        const partition = requireString(args, "partition");
        const embedderId = requireString(args, "embedderId");
        const rows = args.rows;
        if (!Array.isArray(rows)) {
          throw new Error("fake-neptune-analytics 400: parameter $rows must be a list for UNWIND");
        }
        for (const row of rows as { id?: unknown; exact?: unknown }[]) {
          if (typeof row.id !== "string" || typeof row.exact !== "string") {
            throw new Error("fake-neptune-analytics 400: each UNWIND row needs a string id and a string exact");
          }
          const key = fakeAnalyticsVectorKey(partition, embedderId, row.id);
          const existing = vectors.get(key);
          vectors.set(key, { partition, embedderId, id: row.id, exact: row.exact, ...(existing?.embedding !== undefined ? { embedding: existing.embedding } : {}) });
        }
        return { results: [] };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.upsertNativeVectors) {
        const partition = requireString(args, "partition");
        const embedderId = requireString(args, "embedderId");
        const rows = args.rows;
        if (!Array.isArray(rows)) {
          throw new Error("fake-neptune-analytics 400: parameter $rows must be a list for UNWIND");
        }
        let upserted = 0;
        for (const row of rows as { id?: unknown; embedding?: unknown }[]) {
          if (typeof row.id !== "string" || !Array.isArray(row.embedding)) {
            throw new Error("fake-neptune-analytics 400: each UNWIND row needs a string id and a numeric embedding");
          }
          // The graph carries ONE index at ONE fixed dimension, chosen at graph creation.
          if (options.vectorDimension === undefined) {
            throw new Error("fake-neptune-analytics 400: this graph was created without a vector search index, so neptune.algo.vectors.upsert cannot be called");
          }
          if (row.embedding.length !== options.vectorDimension) {
            throw new Error(
              `fake-neptune-analytics 400: embedding dimension ${row.embedding.length} does not match the graph's fixed dimension ${options.vectorDimension}`
            );
          }
          // A MATCH that finds nothing upserts nothing — the driver's idempotent MATCH-then-upsert.
          const node = vectors.get(fakeAnalyticsVectorKey(partition, embedderId, row.id));
          if (node !== undefined) {
            node.embedding = [...(row.embedding as number[])];
            upserted += 1;
          }
        }
        return { results: [{ upserted }] };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.knownVectors) {
        const partition = requireString(args, "partition");
        const embedderId = requireString(args, "embedderId");
        return {
          results: [...vectors.values()]
            .filter((node) => node.partition === partition && node.embedderId === embedderId)
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((node) => ({ id: node.id }))
        };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.fetchVectors) {
        const partition = requireString(args, "partition");
        const embedderId = requireString(args, "embedderId");
        const ids = args.ids;
        if (!Array.isArray(ids)) {
          throw new Error("fake-neptune-analytics 400: parameter $ids must be a list for `IN`");
        }
        const wanted = new Set(ids.map((id) => String(id)));
        return {
          results: [...vectors.values()]
            .filter((node) => node.partition === partition && node.embedderId === embedderId && wanted.has(node.id))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((node) => ({ id: node.id, exact: node.exact }))
        };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding) {
        const embedding = args.embedding;
        if (!Array.isArray(embedding)) {
          throw new Error("fake-neptune-analytics 400: $embedding must be a list");
        }
        if (options.vectorDimension === undefined) {
          throw new Error("fake-neptune-analytics 400: this graph was created without a vector search index");
        }
        if (embedding.length !== options.vectorDimension) {
          throw new Error(
            `fake-neptune-analytics 400: query embedding dimension ${embedding.length} does not match the graph's fixed dimension ${options.vectorDimension}`
          );
        }
        const topK = typeof args.topK === "number" ? args.topK : 10;
        // The WHOLE graph, not one partition: the procedure is not partition-aware and this driver
        // emits no vertexFilter, so a driver that trusted these rows would cross both boundaries.
        return {
          results: [...vectors.values()]
            .filter((node) => node.embedding !== undefined)
            .map((node) => ({ node, score: squaredEuclidean(embedding as number[], node.embedding!) }))
            .sort((a, b) => a.score - b.score)
            .slice(0, topK)
            .map((entry) => ({
              partition: entry.node.partition,
              embedderId: entry.node.embedderId,
              id: entry.node.id,
              exact: entry.node.exact
            }))
        };
      }

      if (query === NEPTUNE_ANALYTICS_STATEMENTS.deleteVector) {
        vectors.delete(
          fakeAnalyticsVectorKey(requireString(args, "partition"), requireString(args, "embedderId"), requireString(args, "id"))
        );
        return { results: [] };
      }

      throw new Error(
        `fake-neptune-analytics 400: this emulator implements only the statements in NEPTUNE_ANALYTICS_STATEMENTS; received: ${query}`
      );
    }
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownJsonCopy } from "../internal/own-fields.js";
