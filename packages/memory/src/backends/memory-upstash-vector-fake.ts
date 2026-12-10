import type { UpstashVectorHttpClient } from "./memory-upstash-vector.js";

/**
 * AN IN-MEMORY UPSTASH VECTOR INDEX for the conformance kit and the driver's unit tests —
 * deliberately NOT re-exported from the barrel (the Pinecone stance: a fake in the product barrel
 * is a footgun). `run-kit.mjs` imports it from dist directly.
 *
 * It enforces the semantics the published REST reference states (read 2026-08-08,
 * upstash.com/docs/vector/api/endpoints): ONE fixed dimension checked on EVERY dense upsert (422
 * otherwise — the error a driver that forgets the placeholder meets on its first record row),
 * namespaces as path suffixes, `/range` cursor pagination from `"0"` to `""` with a page size the
 * SERVICE chooses regardless of the requested limit, `DELETE /delete/{ns}` answering the service's
 * own `deleted` count, and — deliberately — range order REVERSED from insertion order, because the
 * real index's order is its own and a driver that leans on it must fail here, not in production.
 *
 * What a green kit run against this fake means, and what it does not: KIT-PASS(FAKE) — the DRIVER
 * meets the full bar against these transcribed shapes; the shapes themselves stay ASSUMED until
 * `memory-upstash-vector.live.test.ts` has been green against a real index (it skips visibly
 * without credentials). Never conflated with a daemon-proven PASS.
 */

export interface FakeUpstashVectorRow {
  vector: number[];
  metadata?: Record<string, unknown>;
}

export interface FakeUpstashVectorIndex {
  /** The transport to hand the driver. */
  readonly client: UpstashVectorHttpClient;
  /** Direct access to a namespace's live rows — the out-of-band door `perturbStoredVector` needs. */
  namespace(name: string): Map<string, FakeUpstashVectorRow>;
  readonly namespaces: Map<string, Map<string, FakeUpstashVectorRow>>;
}

export interface FakeUpstashVectorIndexOptions {
  /** The index's fixed dimension — the width enforced on every dense upsert. */
  readonly dimension: number;
  /** Rows per range page, chosen by the "service" no matter what limit the caller asks. Small by
   * default so the driver's cursor loop is exercised by any realistic corpus. */
  readonly pageSize?: number;
}

export function createFakeUpstashVectorIndex(options: FakeUpstashVectorIndexOptions): FakeUpstashVectorIndex {
  const dimension = options.dimension;
  const pageSize = options.pageSize ?? 3;
  const namespaces = new Map<string, Map<string, FakeUpstashVectorRow>>();

  const namespace = (name: string): Map<string, FakeUpstashVectorRow> => {
    let ns = namespaces.get(name);
    if (ns === undefined) {
      ns = new Map();
      namespaces.set(name, ns);
    }
    return ns;
  };

  const handle = (method: string, path: string, body?: unknown): unknown => {
    const match = path.match(/^\/([^/]+)(?:\/(.*))?$/);
    const endpoint = match?.[1] ?? "";
    const ns = match?.[2] ?? "";
    if (endpoint === "info" && method === "GET") {
      const counts: Record<string, unknown> = {};
      for (const [name, rows] of namespaces) {
        counts[name] = { vectorCount: rows.size, pendingVectorCount: 0 };
      }
      return { result: { vectorCount: 0, pendingVectorCount: 0, dimension, similarityFunction: "COSINE", namespaces: counts } };
    }
    if (endpoint === "upsert" && method === "POST") {
      for (const point of (Array.isArray(body) ? body : [body]) as { id: unknown; vector?: unknown; metadata?: unknown }[]) {
        if (!Array.isArray(point.vector) || point.vector.length !== dimension) {
          throw new Error(
            `upstash-vector POST /upsert/${ns} -> 422: Invalid vector dimension: ${Array.isArray(point.vector) ? point.vector.length : "none"}, expected: ${dimension}`
          );
        }
        namespace(ns).set(String(point.id), {
          vector: [...(point.vector as number[])],
          ...(point.metadata !== undefined ? { metadata: JSON.parse(JSON.stringify(point.metadata)) as Record<string, unknown> } : {})
        });
      }
      return { result: "Success" };
    }
    if (endpoint === "range" && method === "POST") {
      const { cursor, limit } = body as { cursor: string; limit: number };
      // Reversed on purpose: the real index's range order is its own, i.e. noise a driver must not
      // read as insertion order. seq in metadata is the only order that survives this fake.
      const all = [...namespace(ns).entries()].reverse();
      const start = cursor === "" || cursor === "0" ? 0 : Number(cursor);
      const page = all.slice(start, start + Math.min(limit, pageSize));
      const nextIndex = start + page.length;
      return {
        result: {
          nextCursor: nextIndex >= all.length ? "" : String(nextIndex),
          vectors: page.map(([id, row]) => ({ id, ...(row.metadata !== undefined ? { metadata: row.metadata } : {}) }))
        }
      };
    }
    if (endpoint === "delete" && method === "DELETE") {
      let deleted = 0;
      for (const id of (body as { ids: string[] }).ids) {
        if (namespace(ns).delete(id)) {
          deleted += 1;
        }
      }
      return { result: { deleted } };
    }
    throw new Error(`FakeUpstashVectorIndex: unhandled ${method} ${path}`);
  };

  return {
    client: { request: async (method, path, body) => handle(method, path, body) },
    namespace,
    namespaces
  };
}
