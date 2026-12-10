import type { PineconeTransport } from "./memory-pinecone.js";

/**
 * AN IN-PROCESS EMULATOR OF THE PINECONE DATA PLANE — the bed the conformance kit runs the
 * pinecone driver against, because Pinecone is SaaS-only: there is no daemon to `docker run`, so
 * the sibling drivers' "kit against a real server" evidence class does not exist here at $0.
 *
 * ## What a green kit run against THIS proves, and what it does not
 *
 * It proves DRIVER LOGIC: that the driver, given a transport honouring the request/response shapes
 * asserted below, is byte-identical to the reference law, fails its falsifiers, and holds tenancy.
 * It does NOT prove the shapes themselves — every shape here is transcribed from Pinecone's
 * published REST reference (API version 2025-01) and stays ASSUMED until the live smoke
 * (`memory-pinecone.live.test.ts`) buys it against the real service. That is why the verdict is
 * labelled `KIT-PASS(FAKE)`, never conflated with a daemon-proven PASS. The selector incident is
 * the standing reason this file cannot be the end of the story: every test green, the mechanism
 * inert — only a live call catches a fake that flatters.
 *
 * ## Deliberate fidelities (each one exists to catch a real driver bug)
 *
 *  - **Dimension is enforced**: an upsert whose `values` length differs from the index dimension
 *    throws, as the service 400s. A driver that forgets the placeholder-width rule dies here.
 *  - **Metadata is enforced**: > 40,960 bytes of JSON throws, as does a value that is not a
 *    string/number/boolean/string-list — the service's documented metadata contract.
 *  - **`list` returns ids in LEXICOGRAPHIC order with real pagination**, never insertion order —
 *    so a driver that trusts list order instead of its `seq` field goes visibly red.
 *  - **`fetch`/`delete`/`query` are namespace-scoped**; namespaces auto-create on upsert.
 *  - **`query` ranks by cosine** and evaluates `$eq` / `$in` / `$and` filters — the subset the
 *    driver emits.
 *
 * ## Deliberate divergence, stated
 *
 * The emulator is IMMEDIATELY consistent. The real serverless service is EVENTUALLY consistent —
 * an upsert need not be visible to the next list/query. The kit's byte-identity claim therefore
 * covers the driver's logic, not the service's consistency model; the live smoke polls for
 * visibility and says so.
 */

interface StoredVector {
  readonly id: string;
  readonly values: number[];
  readonly metadata?: Record<string, unknown>;
}

export interface FakePineconeTransportOptions {
  /** The emulated index's dimension — fixed at creation, as on the control plane. */
  readonly dimension: number;
  /** The maximum metadata bytes per vector; defaults to the service's documented 40,960. */
  readonly metadataByteLimit?: number;
}

export interface FakePineconeTransport extends PineconeTransport {
  /** Every request, recorded for wiring assertions. */
  readonly calls: { method: string; path: string; body?: unknown }[];
}

function metadataValueOk(value: unknown): boolean {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return true;
  }
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function matchesFilter(metadata: Record<string, unknown>, filter: unknown): boolean {
  if (filter === undefined || filter === null) {
    return true;
  }
  const clause = filter as Record<string, unknown>;
  for (const [key, condition] of Object.entries(clause)) {
    if (key === "$and") {
      if (!Array.isArray(condition) || !condition.every((sub) => matchesFilter(metadata, sub))) {
        return false;
      }
      continue;
    }
    if (key === "$or") {
      if (!Array.isArray(condition) || !condition.some((sub) => matchesFilter(metadata, sub))) {
        return false;
      }
      continue;
    }
    const operators = condition as Record<string, unknown>;
    if (operators !== null && typeof operators === "object" && !Array.isArray(operators)) {
      for (const [op, operand] of Object.entries(operators)) {
        const actual = metadata[key];
        if (op === "$eq" && actual !== operand) return false;
        if (op === "$ne" && actual === operand) return false;
        if (op === "$in" && (!Array.isArray(operand) || !operand.includes(actual))) return false;
        if (op === "$nin" && Array.isArray(operand) && operand.includes(actual)) return false;
      }
      continue;
    }
    // Bare `{ key: value }` is the service's implicit `$eq`.
    if (metadata[key] !== condition) {
      return false;
    }
  }
  return true;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    na += (a[i] ?? 0) ** 2;
    nb += (b[i] ?? 0) ** 2;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Build a fresh, EMPTY emulated index. Each conformance `create` gets its own — a fake that
 * reuses yesterday's namespaces would be measuring yesterday's corpus. */
export function createFakePineconeTransport(options: FakePineconeTransportOptions): FakePineconeTransport {
  const dimension = options.dimension;
  const metadataLimit = options.metadataByteLimit ?? 40_960;
  const namespaces = new Map<string, Map<string, StoredVector>>();
  const calls: { method: string; path: string; body?: unknown }[] = [];

  const namespaceOf = (name: string): Map<string, StoredVector> => {
    let ns = namespaces.get(name);
    if (ns === undefined) {
      ns = new Map();
      namespaces.set(name, ns);
    }
    return ns;
  };

  return {
    calls,
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      const [route, queryString] = path.split("?", 2);
      const params = new URLSearchParams(queryString ?? "");

      if (method === "POST" && route === "/describe_index_stats") {
        const stats: Record<string, { vectorCount: number }> = {};
        for (const [name, ns] of namespaces) {
          stats[name] = { vectorCount: ns.size };
        }
        return { namespaces: stats, dimension, indexFullness: 0, totalVectorCount: [...namespaces.values()].reduce((n, ns) => n + ns.size, 0) };
      }

      if (method === "POST" && route === "/vectors/upsert") {
        const { namespace, vectors } = ownCopy(body as object) as { namespace?: string; vectors?: StoredVector[] };
        const ns = namespaceOf(namespace ?? "");
        for (const vector of vectors ?? []) {
          if (typeof vector.id !== "string" || vector.id.length === 0 || vector.id.length > 512) {
            throw new Error("fake-pinecone 400: vector id must be a string of 1..512 characters");
          }
          if (!Array.isArray(vector.values) || vector.values.length !== dimension) {
            throw new Error(
              `fake-pinecone 400: vector dimension ${Array.isArray(vector.values) ? vector.values.length : "none"} does not match the index dimension ${dimension}`
            );
          }
          if (vector.values.every((v) => v === 0)) {
            throw new Error("fake-pinecone 400: dense vectors must contain at least one non-zero value");
          }
          if (vector.metadata !== undefined) {
            if (Object.values(vector.metadata).some((value) => !metadataValueOk(value))) {
              throw new Error("fake-pinecone 400: metadata values must be string, number, boolean, or list of strings");
            }
            const bytes = Buffer.byteLength(JSON.stringify(vector.metadata), "utf8");
            if (bytes > metadataLimit) {
              throw new Error(`fake-pinecone 400: metadata size is ${bytes} bytes, which exceeds the limit of ${metadataLimit} bytes per vector`);
            }
          }
          ns.set(vector.id, { id: vector.id, values: [...vector.values], ...(vector.metadata !== undefined ? { metadata: { ...vector.metadata } } : {}) });
        }
        return { upsertedCount: (vectors ?? []).length };
      }

      if (method === "GET" && route === "/vectors/list") {
        const ns = namespaces.get(params.get("namespace") ?? "") ?? new Map<string, StoredVector>();
        const prefix = params.get("prefix") ?? "";
        const limit = Math.min(Number(params.get("limit") ?? "100"), 100);
        // Lexicographic, NEVER insertion order — the service's order is its own, and a driver that
        // relies on it must be caught by the kit, not by production.
        const ids = [...ns.keys()].filter((id) => id.startsWith(prefix)).sort();
        const start = Number(params.get("paginationToken") ?? "0");
        const page = ids.slice(start, start + limit);
        const next = start + limit < ids.length ? String(start + limit) : undefined;
        return {
          vectors: page.map((id) => ({ id })),
          ...(next !== undefined ? { pagination: { next } } : {}),
          namespace: params.get("namespace") ?? "",
          usage: { readUnits: 1 }
        };
      }

      if (method === "GET" && route === "/vectors/fetch") {
        const ns = namespaces.get(params.get("namespace") ?? "") ?? new Map<string, StoredVector>();
        const vectors: Record<string, StoredVector> = {};
        for (const id of params.getAll("ids")) {
          const found = ns.get(id);
          if (found !== undefined) {
            vectors[id] = { id: found.id, values: [...found.values], ...(found.metadata !== undefined ? { metadata: { ...found.metadata } } : {}) };
          }
        }
        return { vectors, namespace: params.get("namespace") ?? "", usage: { readUnits: 1 } };
      }

      if (method === "POST" && route === "/vectors/delete") {
        const { namespace, ids, deleteAll } = ownCopy(body as object) as { namespace?: string; ids?: string[]; deleteAll?: boolean };
        if (deleteAll === true) {
          namespaces.delete(namespace ?? "");
          return {};
        }
        const ns = namespaces.get(namespace ?? "");
        for (const id of ids ?? []) {
          ns?.delete(id);
        }
        return {};
      }

      if (method === "POST" && route === "/query") {
        const { namespace, vector, topK, filter, includeMetadata } = ownCopy(body as object) as {
          namespace?: string;
          vector?: number[];
          topK?: number;
          filter?: unknown;
          includeMetadata?: boolean;
        };
        if (!Array.isArray(vector) || vector.length !== dimension) {
          throw new Error(`fake-pinecone 400: query vector dimension does not match the index dimension ${dimension}`);
        }
        const ns = namespaces.get(namespace ?? "") ?? new Map<string, StoredVector>();
        const matches = [...ns.values()]
          .filter((stored) => matchesFilter(stored.metadata ?? {}, filter))
          .map((stored) => ({
            id: stored.id,
            score: cosine(vector, stored.values),
            ...(includeMetadata === true && stored.metadata !== undefined ? { metadata: { ...stored.metadata } } : {})
          }))
          .sort((a, b) => b.score - a.score)
          .slice(0, Math.min(topK ?? 10, 10_000));
        return { matches, namespace: namespace ?? "", usage: { readUnits: 1 } };
      }

      throw new Error(`fake-pinecone 404: unhandled route ${method} ${route}`);
    }
  };
}
import { ownCopy } from "../internal/own-fields.js"; // a request body's own fields only (P-POLL PP-50)
