import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PineconeMemoryStore, SqliteVectorMemoryStore, TurbopufferMemoryStore, UpstashVectorMemoryStore, type PineconeTransport, type TurbopufferTransport, type UpstashVectorHttpClient } from "@omega/memory/backends";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import type { MemoryEmbedder } from "@omega/memory/machinery";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";
import type {
  MemoryBackendForVectorStore,
  MemoryBackendVectorStoreIncomplete,
  MemoryBackendVectorStoreOptions
} from "./memory-backend-vector-store.js";

/** A null-prototype own-field copy for the inlined fakes (stands in for @omega/memory's internal ownCopy on plain test bodies). */
function ownCopyForFake<T extends object>(value: T | null | undefined): T {
  return Object.assign(Object.create(null) as T, value);
}

// Inlined from packages/memory/src/backends/memory-pinecone-fake.ts (test-only; the fake is not in @omega/memory's public entry points).
const { createFakePineconeTransport } = (() => {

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

interface FakePineconeTransportOptions {
  /** The emulated index's dimension — fixed at creation, as on the control plane. */
  readonly dimension: number;
  /** The maximum metadata bytes per vector; defaults to the service's documented 40,960. */
  readonly metadataByteLimit?: number;
}

interface FakePineconeTransport extends PineconeTransport {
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
function createFakePineconeTransport(options: FakePineconeTransportOptions): FakePineconeTransport {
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
        const { namespace, vectors } = ownCopyForFake(body as object) as { namespace?: string; vectors?: StoredVector[] };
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
        const { namespace, ids, deleteAll } = ownCopyForFake(body as object) as { namespace?: string; ids?: string[]; deleteAll?: boolean };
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
        const { namespace, vector, topK, filter, includeMetadata } = ownCopyForFake(body as object) as {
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

return { createFakePineconeTransport };
})();

// Inlined from packages/memory/src/backends/memory-turbopuffer-fake.ts (test-only; the fake is not in @omega/memory's public entry points).
const { createFakeTurbopufferTransport } = (() => {

/**
 * AN IN-PROCESS EMULATOR OF THE TURBOPUFFER HTTP API — the bed the conformance kit runs the
 * turbopuffer driver against, because turbopuffer is SaaS-only: there is no daemon to `docker run`,
 * so the sibling drivers' "kit against a real server" evidence class does not exist here at $0.
 *
 * ## What a green kit run against THIS proves, and what it does not
 *
 * It proves DRIVER LOGIC: that the driver, given a transport honouring the request/response shapes
 * asserted below, is byte-identical to the reference law, fails its falsifiers, and holds tenancy.
 * It does NOT prove the shapes themselves — every shape here is transcribed from turbopuffer's
 * published documentation and OpenAPI spec (https://turbopuffer.com/docs/write,
 * https://turbopuffer.com/docs/query, https://turbopuffer.com/docs/schema,
 * https://github.com/turbopuffer/turbopuffer-openapi) and stays ASSUMED until the live smoke
 * (`memory-turbopuffer.live.test.ts`) buys it against the real service. That is why the verdict is
 * labelled `KIT-PASS(FAKE)`, never conflated with a daemon-proven PASS.
 *
 * ## Deliberate fidelities (each one exists to catch a real driver bug)
 *
 *  - **Ids are capped at 64 BYTES**, as documented. A driver that copied Pinecone's
 *    `"{digest}:{recordId}"` vector id would die here rather than in production.
 *  - **`distance_metric` is required on every write**, as documented — including a write that
 *    carries no vector at all.
 *  - **A query returns `id` ONLY unless `include_attributes` is set.** A driver that forgets it
 *    reads no records and goes visibly red.
 *  - **`rank_by` is required**, `top_k` is capped at the documented 10,000, and `$dist` appears
 *    ONLY for a vector ranking — a driver that scores from `$dist` in exact mode finds nothing.
 *  - **Attribute names must not start with `$` and are capped at 128 characters**; namespace names
 *    must match the documented `[A-Za-z0-9-_.]{1,128}`.
 *  - Namespaces auto-create on first write, as documented; a query against an absent namespace
 *    returns no rows rather than throwing, which is what makes `open` on an empty store work.
 *
 * ## Deliberate divergence, stated
 *
 * The emulator is IMMEDIATELY consistent. The real service documents read-after-write as
 * best-effort (over 99.8% of queries consistent; up to ~100 ms of staleness during scaling, and up
 * to an hour for a namespace with more than 128 MiB of outstanding writes). The kit's byte-identity
 * claim therefore covers the driver's logic, not the service's consistency model.
 */

interface FakeTurbopufferRow {
  id: string;
  [attribute: string]: unknown;
}

interface FakeTurbopufferTransport extends TurbopufferTransport {
  /** Every request, recorded for wiring assertions. */
  readonly calls: { method: string; path: string; body?: unknown }[];
  /** The LIVE row map for one namespace — the door the stored-vector falsifier perturbs through,
   * out of band, so a green base arm is provably reading what the backend stores. */
  rows(namespace: string): Map<string, FakeTurbopufferRow>;
}

const MAX_ID_BYTES = 64;
const MAX_TOP_K = 10_000;
const NAMESPACE_PATTERN = /^[A-Za-z0-9\-_.]{1,128}$/;

function leafMatches(row: FakeTurbopufferRow, attribute: string, operator: string, operand: unknown): boolean {
  const actual = attribute === "id" ? row.id : row[attribute];
  switch (operator) {
    case "Eq":
      return actual === operand;
    case "NotEq":
      return actual !== operand;
    case "In":
      return Array.isArray(operand) && operand.includes(actual);
    case "NotIn":
      return Array.isArray(operand) && !operand.includes(actual);
    case "Gt":
      return typeof actual === "string" && typeof operand === "string" ? actual > operand : Number(actual) > Number(operand);
    case "Gte":
      return typeof actual === "string" && typeof operand === "string" ? actual >= operand : Number(actual) >= Number(operand);
    case "Lt":
      return typeof actual === "string" && typeof operand === "string" ? actual < operand : Number(actual) < Number(operand);
    case "Lte":
      return typeof actual === "string" && typeof operand === "string" ? actual <= operand : Number(actual) <= Number(operand);
    default:
      throw new Error(`fake-turbopuffer 400: unsupported filter operator ${operator}`);
  }
}

/** The documented filter grammar: a leaf is `[attribute, Operator, value]`, and `And`/`Or`/`Not`
 * take a list of sub-filters. */
function matchesFilter(row: FakeTurbopufferRow, filter: unknown): boolean {
  if (filter === undefined || filter === null) {
    return true;
  }
  if (!Array.isArray(filter) || filter.length < 2) {
    throw new Error("fake-turbopuffer 400: a filter must be [attribute, Operator, value] or [And|Or|Not, [...]]");
  }
  const [head, rest] = filter as [unknown, unknown];
  if (head === "And" || head === "Or" || head === "Not") {
    if (!Array.isArray(rest)) {
      throw new Error(`fake-turbopuffer 400: ${head} takes a list of sub-filters`);
    }
    if (head === "And") return rest.every((sub) => matchesFilter(row, sub));
    if (head === "Or") return rest.some((sub) => matchesFilter(row, sub));
    return !rest.some((sub) => matchesFilter(row, sub));
  }
  return leafMatches(row, String(head), String(rest), (filter as unknown[])[2]);
}

function cosineDistance(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    na += (a[i] ?? 0) ** 2;
    nb += (b[i] ?? 0) ** 2;
  }
  return na === 0 || nb === 0 ? 1 : 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Build a fresh, EMPTY emulated organization. Each conformance `create` gets its own — a fake that
 * reuses yesterday's namespaces would be measuring yesterday's corpus. */
function createFakeTurbopufferTransport(): FakeTurbopufferTransport {
  const namespaces = new Map<string, Map<string, FakeTurbopufferRow>>();
  const calls: { method: string; path: string; body?: unknown }[] = [];

  const namespaceOf = (name: string): Map<string, FakeTurbopufferRow> => {
    if (!NAMESPACE_PATTERN.test(name)) {
      throw new Error(`fake-turbopuffer 400: namespace ${JSON.stringify(name)} does not match [A-Za-z0-9-_.]{1,128}`);
    }
    let ns = namespaces.get(name);
    if (ns === undefined) {
      ns = new Map();
      namespaces.set(name, ns);
    }
    return ns;
  };

  const admitRow = (ns: Map<string, FakeTurbopufferRow>, row: Record<string, unknown>, patch: boolean): void => {
    const id = row.id;
    if (typeof id !== "string" && typeof id !== "number") {
      throw new Error("fake-turbopuffer 400: every row needs an id (uint64, uuid, or string)");
    }
    const key = String(id);
    if (Buffer.byteLength(key, "utf8") > MAX_ID_BYTES) {
      throw new Error(`fake-turbopuffer 400: id is ${Buffer.byteLength(key, "utf8")} bytes, which exceeds the ${MAX_ID_BYTES}-byte limit`);
    }
    for (const attribute of Object.keys(row)) {
      if (attribute.startsWith("$")) {
        throw new Error(`fake-turbopuffer 400: attribute ${attribute} must not start with $`);
      }
      if (attribute.length > 128) {
        throw new Error(`fake-turbopuffer 400: attribute name ${attribute} exceeds 128 characters`);
      }
    }
    const existing = patch ? ns.get(key) : undefined;
    ns.set(key, { ...(existing ?? {}), ...row, id: key });
  };

  return {
    calls,
    rows(namespace: string): Map<string, FakeTurbopufferRow> {
      return namespaceOf(namespace);
    },
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });

      if (method === "GET" && path === "/v1/namespaces") {
        return { namespaces: [...namespaces.keys()].sort().map((id) => ({ id })) };
      }

      const write = /^\/v2\/namespaces\/([^/?]+)$/.exec(path);
      if (method === "POST" && write !== null) {
        const request = (body ?? {}) as Record<string, unknown>;
        // Documented as required on a write, and sent even by a vectorless write — a driver that
        // omits it works here only if the fake lets it, so the fake does not.
        if (request.distance_metric !== "cosine_distance" && request.distance_metric !== "euclidean_squared" && request.copy_from_namespace === undefined) {
          throw new Error("fake-turbopuffer 400: distance_metric is required on a write (cosine_distance | euclidean_squared)");
        }
        const ns = namespaceOf(write[1]!);
        let upserted = 0;
        let patched = 0;
        let deleted = 0;
        for (const row of (request.upsert_rows as Record<string, unknown>[] | undefined) ?? []) {
          admitRow(ns, row, false);
          upserted += 1;
        }
        for (const row of (request.patch_rows as Record<string, unknown>[] | undefined) ?? []) {
          admitRow(ns, row, true);
          patched += 1;
        }
        const columns = request.upsert_columns as Record<string, unknown[]> | undefined;
        if (columns !== undefined) {
          const ids = columns.id ?? [];
          for (let i = 0; i < ids.length; i += 1) {
            const row: Record<string, unknown> = {};
            for (const [attribute, values] of Object.entries(columns)) {
              row[attribute] = values[i];
            }
            admitRow(ns, row, false);
            upserted += 1;
          }
        }
        for (const id of (request.deletes as unknown[] | undefined) ?? []) {
          if (ns.delete(String(id))) {
            deleted += 1;
          }
        }
        return {
          rows_affected: upserted + patched + deleted,
          rows_upserted: upserted,
          rows_patched: patched,
          rows_deleted: deleted,
          billing: { billable_logical_bytes_written: 0 }
        };
      }

      const query = /^\/v2\/namespaces\/([^/?]+)\/query$/.exec(path);
      if (method === "POST" && query !== null) {
        const request = (body ?? {}) as Record<string, unknown>;
        const rankBy = request.rank_by;
        if (!Array.isArray(rankBy)) {
          throw new Error("fake-turbopuffer 400: rank_by is required");
        }
        const topK = typeof request.top_k === "number" ? request.top_k : 10;
        if (topK > MAX_TOP_K) {
          throw new Error(`fake-turbopuffer 400: top_k ${topK} exceeds the documented maximum of ${MAX_TOP_K}`);
        }
        const ns = namespaces.get(query[1]!) ?? new Map<string, FakeTurbopufferRow>();
        const matched = [...ns.values()].filter((row) => matchesFilter(row, request.filters));
        const include = request.include_attributes;
        const project = (row: FakeTurbopufferRow, distance?: number): Record<string, unknown> => {
          // The documented default is `id` only. A driver that forgets `include_attributes` must
          // read nothing, so this projection is where that bug becomes visible.
          const base: Record<string, unknown> = { id: row.id };
          if (distance !== undefined) {
            base.$dist = distance;
          }
          if (include === true) {
            for (const [attribute, value] of Object.entries(row)) {
              if (attribute !== "id") {
                base[attribute] = value;
              }
            }
          } else if (Array.isArray(include)) {
            for (const attribute of include) {
              if (typeof attribute === "string" && attribute in row) {
                base[attribute] = row[attribute];
              }
            }
          }
          return base;
        };

        const [field, mode, operand] = rankBy as [unknown, unknown, unknown];
        if (mode === "ANN" || mode === "kNN") {
          const vector = operand as number[];
          const scored = matched
            .map((row) => ({ row, distance: cosineDistance(vector, (row[String(field)] as number[] | undefined) ?? []) }))
            .sort((a, b) => a.distance - b.distance)
            .slice(0, topK);
          return { rows: scored.map((entry) => project(entry.row, entry.distance)), billing: { billable_logical_bytes_queried: 0 } };
        }
        if (mode === "asc" || mode === "desc") {
          const key = String(field);
          const ordered = [...matched].sort((a, b) => {
            const left = key === "id" ? a.id : String(a[key] ?? "");
            const right = key === "id" ? b.id : String(b[key] ?? "");
            return left < right ? -1 : left > right ? 1 : 0;
          });
          if (mode === "desc") {
            ordered.reverse();
          }
          // No `$dist` for a plain ordering, exactly as documented.
          return { rows: ordered.slice(0, topK).map((row) => project(row)), billing: { billable_logical_bytes_queried: 0 } };
        }
        throw new Error(`fake-turbopuffer 400: unsupported rank_by mode ${String(mode)}`);
      }

      const drop = /^\/v2\/namespaces\/([^/?]+)$/.exec(path);
      if (method === "DELETE" && drop !== null) {
        namespaces.delete(drop[1]!);
        return { status: "OK" };
      }

      throw new Error(`fake-turbopuffer 404: unhandled route ${method} ${path}`);
    }
  };
}

return { createFakeTurbopufferTransport };
})();

// Inlined from packages/memory/src/backends/memory-upstash-vector-fake.ts (test-only; the fake is not in @omega/memory's public entry points).
const { createFakeUpstashVectorIndex } = (() => {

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

interface FakeUpstashVectorRow {
  vector: number[];
  metadata?: Record<string, unknown>;
}

interface FakeUpstashVectorIndex {
  /** The transport to hand the driver. */
  readonly client: UpstashVectorHttpClient;
  /** Direct access to a namespace's live rows — the out-of-band door `perturbStoredVector` needs. */
  namespace(name: string): Map<string, FakeUpstashVectorRow>;
  readonly namespaces: Map<string, Map<string, FakeUpstashVectorRow>>;
}

interface FakeUpstashVectorIndexOptions {
  /** The index's fixed dimension — the width enforced on every dense upsert. */
  readonly dimension: number;
  /** Rows per range page, chosen by the "service" no matter what limit the caller asks. Small by
   * default so the driver's cursor loop is exercised by any realistic corpus. */
  readonly pageSize?: number;
}

function createFakeUpstashVectorIndex(options: FakeUpstashVectorIndexOptions): FakeUpstashVectorIndex {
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

return { createFakeUpstashVectorIndex };
})();

// The adapter module is loaded per test, so before it exists every test below fails by its own name.
async function adapter(options: MemoryBackendVectorStoreOptions) {
  const { createMemoryBackendVectorStore } = await import("./memory-backend-vector-store.js");
  return createMemoryBackendVectorStore(options);
}

/* ------------------------------------------------------------------ fixtures */

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

// Concept embedder: synonyms share a dimension, so cosine carries meaning and no score ties by accident.
const CONCEPTS: readonly (readonly string[])[] = [
  ["expense", "expenses", "spend", "spending", "budget", "invoice", "invoices", "money", "paid"],
  ["deploy", "deploys", "release", "ship", "production"],
  ["cake", "bake", "oven", "recipe", "flour"],
  ["approve", "approval", "approves", "sign", "second"],
  ["travel", "flight", "hotel", "trip"]
];
const DIMENSIONS = CONCEPTS.length;

function embed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const token of text.toLowerCase().split(/[^a-z0-9]+/g)) {
    CONCEPTS.forEach((words, dimension) => {
      if (words.includes(token)) vector[dimension]! += 1;
    });
  }
  return vector;
}

const embedder: MemoryEmbedder = { id: "test.concepts", embed };
const batchEmbedder = { dimensions: DIMENSIONS, embedBatch: async (texts: readonly string[]) => texts.map(embed) };

const HANDBOOK: Doc[] = [
  { id: "expenses", pageContent: "Expenses over 500 need approval before money is paid", metadata: { team: "finance", rank: 1 } },
  { id: "invoices", pageContent: "Invoices are paid within 30 days from the budget", metadata: { team: "finance", rank: 2 } },
  { id: "deploys", pageContent: "Deploys to production need a second approval", metadata: { team: "platform", rank: 3 } },
  { id: "release", pageContent: "Ship a release on Tuesday", metadata: { team: "platform", rank: 4 } },
  { id: "cake", pageContent: "Bake the cake in a hot oven with flour", metadata: { team: "kitchen", rank: 5 } },
  { id: "trip", pageContent: "Book the flight and hotel for the trip, then sign the travel budget", metadata: { team: "travel", rank: 6 } }
];

type Backend = { name: string; open: (namespacePrefix?: string) => Promise<MemoryBackendForVectorStore> };

const BACKENDS: Backend[] = [
  {
    name: "sqlite-vector",
    open: async () => {
      const directory = mkdtempSync(join(tmpdir(), "omega-doc-vectors-"));
      directories.push(directory);
      return SqliteVectorMemoryStore.open(join(directory, "docs.db"), { embedder });
    }
  },
  {
    name: "pinecone (fake)",
    open: async () => PineconeMemoryStore.open({ client: createFakePineconeTransport({ dimension: DIMENSIONS }), embedder })
  },
  {
    name: "turbopuffer (fake)",
    open: async () => TurbopufferMemoryStore.open({ client: createFakeTurbopufferTransport(), embedder })
  },
  {
    name: "upstash vector (fake)",
    open: async () => UpstashVectorMemoryStore.open({ client: createFakeUpstashVectorIndex({ dimension: DIMENSIONS }).client, embedder })
  }
];

const ids = (docs: Doc[]) => docs.map((doc) => doc.id);

async function reference(docs: Doc[] = HANDBOOK) {
  const store = new InMemoryVectorStore({ embedder: batchEmbedder });
  await store.addDocuments(docs);
  return store;
}

/* ------------------------------------------------------------------ contract */

describe.each(BACKENDS)("memory backend as a document VectorStore: $name", ({ open }) => {
  it("adds documents, returns their ids in input order and ranks like InMemoryVectorStore", async () => {
    const store = await adapter({ store: await open() });
    expect(await store.addDocuments(HANDBOOK)).toEqual(ids(HANDBOOK));
    const expected = await reference();
    for (const question of ["Who approves spending?", "When do we ship to production?", "What do I bake?"]) {
      const got = await store.similaritySearchWithScore(question, 3);
      const want = await expected.similaritySearchWithScore(question, 3);
      expect(got.map(([doc]) => doc.id)).toEqual(want.map(([doc]) => doc.id));
      got.forEach(([, score], index) => expect(score).toBeCloseTo(want[index]![1], 12));
    }
  });

  it("k defaults to four, k = 0 returns nothing, and a negative k is refused", async () => {
    const store = await adapter({ store: await open() });
    await store.addDocuments(HANDBOOK);
    expect(await store.similaritySearch("budget approval")).toHaveLength(4);
    expect(await store.similaritySearch("budget approval", 0)).toEqual([]);
    expect(await store.similaritySearchWithScore("budget approval", 0)).toEqual([]);
    await expect(store.similaritySearch("budget approval", -1)).rejects.toThrow(TypeError);
    expect(await store.similaritySearch("budget approval", 50)).toHaveLength(HANDBOOK.length);
  });

  it("scores are cosine similarities in [-1, 1], zero for a document with no shared concept", async () => {
    const store = await adapter({ store: await open() });
    await store.addDocuments(HANDBOOK);
    const scored = await store.similaritySearchWithScore("expenses", 6);
    for (const [, score] of scored) expect(score).toBeGreaterThanOrEqual(-1), expect(score).toBeLessThanOrEqual(1);
    expect(scored[0]).toEqual([HANDBOOK[1], 1]); // "invoices" speaks only of money
    expect(scored[1]![1]).toBeGreaterThan(0), expect(scored[1]![1]).toBeLessThan(1);
    expect(scored.find(([doc]) => doc.id === "cake")![1]).toBe(0);
  });

  it("an existing id is replaced: new content is searched, not the old vector", async () => {
    const store = await adapter({ store: await open() });
    await store.addDocuments(HANDBOOK);
    await store.addDocuments([{ id: "cake", pageContent: "Deploys ship to production", metadata: { team: "platform", replaced: true } }]);
    const all = await store.similaritySearch("anything", 50);
    expect(all.filter((doc) => doc.id === "cake")).toHaveLength(1);
    const top = await store.similaritySearchWithScore("production deploys", 1, { replaced: true });
    expect(top[0]![0]).toEqual({ id: "cake", pageContent: "Deploys ship to production", metadata: { team: "platform", replaced: true } });
    expect(top[0]![1]).toBeCloseTo(1, 12);
    expect(await store.similaritySearch("bake a cake in the oven", 1, { team: "kitchen" })).toEqual([]);
    // Explicit ids win over document ids; duplicates in one batch keep the last document.
    expect(await store.addDocuments([{ id: "a", pageContent: "hotel", metadata: {} }, { pageContent: "flight", metadata: { n: 2 } }], { ids: ["x", "x"] })).toEqual(["x", "x"]);
    const x = (await store.similaritySearch("flight", 50)).filter((doc) => doc.id === "x");
    expect(x).toEqual([{ id: "x", pageContent: "flight", metadata: { n: 2 } }]);
  });

  it("delete removes documents, ignores unknown ids and validates every id first", async () => {
    const store = await adapter({ store: await open() });
    await store.addDocuments(HANDBOOK);
    await store.delete(["expenses", "never-added"]);
    expect(ids(await store.similaritySearch("expenses", 50))).not.toContain("expenses");
    expect(await store.similaritySearch("expenses", 50)).toHaveLength(HANDBOOK.length - 1);
    await expect(store.delete(["invoices", 7 as unknown as string])).rejects.toThrow(TypeError);
    expect(ids(await store.similaritySearch("invoices", 50))).toContain("invoices");
  });

  it("metadata round-trips losslessly, with structured-clone types", async () => {
    const store = await adapter({ store: await open() });
    const metadata = {
      count: 3, ratio: 0.25, flag: false, none: null, missing: undefined, negativeZero: -0, notANumber: Number.NaN,
      big: 12345678901234567890n, when: new Date("2025-01-02T03:04:05.000Z"), pattern: /a+b/gi,
      tags: new Set(["x", "y"]), lookup: new Map<unknown, unknown>([["k", { deep: [1, "two", { three: 3 }] }]]),
      bytes: new Uint8Array([1, 2, 255]), nested: { list: [1, [2, [3]]], text: "naïve ✓" }
    };
    await store.addDocuments([{ id: "typed", pageContent: "budget", metadata }]);
    const [doc] = await store.similaritySearch("budget", 1);
    expect(doc!.metadata).toStrictEqual(metadata);
    expect(Object.is(doc!.metadata.negativeZero, -0)).toBe(true);
    expect(Object.hasOwn(doc!.metadata, "missing")).toBe(true);
    // Results are detached copies.
    (doc!.metadata.nested as { text: string }).text = "changed";
    expect(((await store.similaritySearch("budget", 1))[0]!.metadata.nested as { text: string }).text).toBe("naïve ✓");
    await expect(store.addDocuments([{ id: "fn", pageContent: "x", metadata: { fn: () => 1 } }])).rejects.toThrow(TypeError);
  });

  it("filters never underfill: an object filter or a predicate returns every matching document up to k", async () => {
    const store = await adapter({ store: await open() });
    const filler: Doc[] = Array.from({ length: 12 }, (_, index) => ({ id: `spend-${index}`, pageContent: `spend budget money ${"invoice ".repeat(index % 3)}`, metadata: { team: "finance" } }));
    await store.addDocuments([...filler, ...HANDBOOK]);
    // The two kitchen/travel documents rank far below the twelve finance ones for this query.
    expect(ids(await store.similaritySearch("spend budget money", 2, { team: "kitchen" }))).toEqual(["cake"]);
    expect(new Set(ids(await store.similaritySearch("spend budget money", 4, (doc) => doc.metadata.team !== "finance"))))
      .toEqual(new Set(["deploys", "release", "cake", "trip"]));
    expect(await store.similaritySearch("spend budget money", 3, { team: "nobody" })).toEqual([]);
    const report = await store.searchWithReport("spend budget money", { k: 4, filter: { team: "kitchen" } });
    expect(report.results).toHaveLength(1);
    expect(report.incomplete).toBeUndefined();
    expect(report.unscored).toBe(0);
  });

  it("MMR uses the stored vectors and matches InMemoryVectorStore", async () => {
    const store = await adapter({ store: await open() });
    const docs: Doc[] = [
      ...HANDBOOK,
      { id: "expenses-2", pageContent: "Expenses over 500 need approval before money is paid out", metadata: { team: "finance" } },
      { id: "approval-only", pageContent: "Approve and sign", metadata: { team: "legal" } }
    ];
    await store.addDocuments(docs);
    const expected = await reference(docs);
    for (const lambda of [0, 0.3, 1]) {
      const options = { k: 3, fetchK: 6, lambda };
      expect(ids(await store.maxMarginalRelevanceSearch("expense approval", options)))
        .toEqual(ids(await expected.maxMarginalRelevanceSearch("expense approval", options)));
    }
    expect(await store.maxMarginalRelevanceSearch("expense approval", { k: 0 })).toEqual([]);
    expect(ids(await store.maxMarginalRelevanceSearch("expense approval", { k: 2, filter: { team: "finance" } })))
      .toEqual(ids(await expected.maxMarginalRelevanceSearch("expense approval", { k: 2, filter: { team: "finance" } })));
  });

  it("namespaces are isolated over one store", async () => {
    const backend = await open();
    const left = await adapter({ store: backend, namespace: "left" });
    const right = await adapter({ store: backend, namespace: "right" });
    await left.addDocuments([{ id: "same", pageContent: "budget", metadata: { side: "left" } }, { id: "only-left", pageContent: "hotel", metadata: {} }]);
    await right.addDocuments([{ id: "same", pageContent: "budget", metadata: { side: "right" } }]);
    expect(await left.similaritySearch("budget", 10)).toEqual([
      { id: "same", pageContent: "budget", metadata: { side: "left" } },
      { id: "only-left", pageContent: "hotel", metadata: {} }
    ]);
    expect(await right.similaritySearch("budget", 10)).toEqual([{ id: "same", pageContent: "budget", metadata: { side: "right" } }]);
    await right.delete(["same", "only-left"]);
    expect(await right.similaritySearch("budget", 10)).toEqual([]);
    expect(ids(await left.similaritySearch("budget", 10))).toEqual(["same", "only-left"]);
  });
});

/* ------------------------------------------------------------------ paging, cap and declines */

describe("memory backend VectorStore: approximate backends page, and an underfill is reported", () => {
  const ann = () => PineconeMemoryStore.open({
    client: createFakePineconeTransport({ dimension: DIMENSIONS }), embedder, retrievalMode: "ann", annLimit: 2
  });

  it("pages past a small ANN window until k documents are found", async () => {
    const reports: MemoryBackendVectorStoreIncomplete[] = [];
    const store = await adapter({ store: await ann(), onIncomplete: (report) => reports.push(report) });
    await store.addDocuments(HANDBOOK);
    const expected = await reference();
    expect(ids(await store.similaritySearch("budget approval", 5))).toEqual(ids(await expected.similaritySearch("budget approval", 5)));
    expect(ids(await store.similaritySearch("budget approval", 2, (doc) => doc.metadata.team !== "finance")))
      .toEqual(ids(await expected.similaritySearch("budget approval", 2, (doc) => doc.metadata.team !== "finance")));
    expect(reports).toEqual([]);
  });

  it("stops at maxSearchPages and reports page_cap instead of underfilling silently", async () => {
    const reports: MemoryBackendVectorStoreIncomplete[] = [];
    const store = await adapter({ store: await ann(), maxSearchPages: 1, onIncomplete: (report) => reports.push(report) });
    await store.addDocuments(HANDBOOK);
    const report = await store.searchWithReport("budget approval", { k: 4 });
    expect(report.results).toHaveLength(2);
    expect(report.incomplete).toEqual({ reason: "page_cap", wanted: 4, found: 2, matched: HANDBOOK.length, pages: 1 });
    expect(report.unscored).toBe(HANDBOOK.length - 2);
    expect(await store.similaritySearch("budget approval", 4)).toHaveLength(2);
    expect(reports.map((entry) => entry.reason)).toEqual(["page_cap", "page_cap"]);
  });

  it("a backend that declines the query reports declined", async () => {
    const reports: MemoryBackendVectorStoreIncomplete[] = [];
    const backend = await PineconeMemoryStore.open({ client: createFakePineconeTransport({ dimension: DIMENSIONS }), embedder: null });
    const store = await adapter({ store: backend, onIncomplete: (report) => reports.push(report) });
    await store.addDocuments(HANDBOOK.slice(0, 2));
    const report = await store.searchWithReport("budget", { k: 2 });
    expect(report.results).toEqual([]);
    expect(report.incomplete).toMatchObject({ reason: "declined", wanted: 2, found: 0, matched: 2 });
    expect(reports.map((entry) => entry.reason)).toEqual(["declined"]);
  });

  it("documents without a stored vector are reported as unindexed", async () => {
    const backend = await PineconeMemoryStore.open({ client: createFakePineconeTransport({ dimension: DIMENSIONS }), embedder });
    // indexVectors never embeds here, so the backend holds the record but no vector for it.
    const store = await adapter({ store: Object.assign(backend, { indexVectors: async () => 0 }) });
    await store.addDocuments(HANDBOOK.slice(0, 1));
    const report = await store.searchWithReport("budget", { k: 3 });
    expect(report.results).toEqual([]);
    expect(report.incomplete).toMatchObject({ reason: "unindexed", wanted: 1, found: 0, matched: 1 });
  });

  it("refuses a store that does not serve vector search", async () => {
    await expect(adapter({ store: new InMemoryMemoryStore() as unknown as MemoryBackendForVectorStore })).rejects.toThrow(/vector search/);
  });
});

/* ------------------------------------------------------------------ review repairs */

describe("memory backend VectorStore: tenants, replacement and truncating backends", () => {
  const pinecone = () => PineconeMemoryStore.open({ client: createFakePineconeTransport({ dimension: DIMENSIONS }), embedder });

  it("two tenants on one namespace keep their own document under the same id", async () => {
    const backend = await pinecone();
    const first = await adapter({ store: backend, tenant: { scope: "workspace", workspaceId: "w1" } });
    const second = await adapter({ store: backend, tenant: { scope: "workspace", workspaceId: "w2" } });
    await first.addDocuments([{ id: "policy", pageContent: "Bake the cake", metadata: { owner: "w1" } }]);
    await second.addDocuments([{ id: "policy", pageContent: "Deploys ship to production", metadata: { owner: "w2" } }]);
    expect(await first.similaritySearchWithScore("cake oven", 1)).toEqual([[{ id: "policy", pageContent: "Bake the cake", metadata: { owner: "w1" } }, 1]]);
    const [[doc, score]] = await second.similaritySearchWithScore("production deploys", 1) as [[Doc, number]];
    expect(doc).toEqual({ id: "policy", pageContent: "Deploys ship to production", metadata: { owner: "w2" } });
    expect(score).toBeCloseTo(1, 12);
  });

  it("a write replaces a record the adapter could not decode, and its old vector with it", async () => {
    const backend = await pinecone();
    const store = await adapter({ store: backend });
    await store.addDocuments([{ id: "x", pageContent: "Bake the cake", metadata: {} }]);
    const [record] = await backend.list();
    // Corrupt the payload so a later read skips the record, while its vector stays stored.
    await backend.putExact({ ...record!, metadata: { omegaVectorStoreDoc: { v: 99 } } });
    await store.addDocuments([{ id: "x", pageContent: "Deploys ship to production", metadata: {} }]);
    const [[doc, score]] = await store.similaritySearchWithScore("production deploys", 1) as [[Doc, number]];
    expect(doc.pageContent).toBe("Deploys ship to production");
    expect(score).toBeCloseTo(1, 12);
  });

  it("an exact backend that truncates its answer unranked is paged until every match is scored", async () => {
    const backend = await pinecone();
    // Answers only the two smallest ids it is asked for, in id order: a capped, unranked exact scan.
    const truncating = Object.assign(Object.create(backend) as MemoryBackendForVectorStore, {
      vectorSearch: (request: Parameters<MemoryBackendForVectorStore["vectorSearch"]>[0]) =>
        backend.vectorSearch({ ...request, recordIds: [...request.recordIds].sort().slice(0, 2) })
    });
    const store = await adapter({ store: truncating, maxSearchPages: 10 });
    await store.addDocuments(HANDBOOK);
    const expected = await reference();
    for (const question of ["Bake a cake", "flight hotel trip", "deploy release"]) {
      expect(ids(await store.similaritySearch(question, 1))).toEqual(ids(await expected.similaritySearch(question, 1)));
    }
  });

  it("a decline on a later page is reported as declined", async () => {
    const backend = await pinecone();
    let calls = 0;
    const flaky = Object.assign(Object.create(backend) as MemoryBackendForVectorStore, {
      vectorSearch: async (request: Parameters<MemoryBackendForVectorStore["vectorSearch"]>[0]) =>
        (calls += 1) === 1 ? backend.vectorSearch({ ...request, recordIds: request.recordIds.slice(0, 1) }) : undefined
    });
    const store = await adapter({ store: flaky });
    await store.addDocuments(HANDBOOK.slice(0, 3));
    const report = await store.searchWithReport("budget", { k: 3 });
    expect(report.results).toHaveLength(1);
    expect(report.incomplete).toMatchObject({ reason: "declined", wanted: 3, found: 1, pages: 2 });
  });
});

describe.each(BACKENDS)("memory backend VectorStore: owned buffers and distinct ids: $name", ({ open }) => {
  it("a short typed array or DataView comes back on its own exact-size buffer, as InMemoryVectorStore returns it", async () => {
    const metadata = () => ({ emb: new Float32Array([1, 2]), view: new DataView(new Uint8Array([9, 8, 7]).buffer) });
    const store = await adapter({ store: await open() });
    // Another tenant's short write lands in the same process-wide buffer pool first.
    await (await adapter({ store: await open(), tenant: { userId: "other" } })).addDocuments([{ id: "k", pageContent: "budget", metadata: { key: "sk-other-tenant-key" } }]);
    await store.addDocuments([{ id: "a", pageContent: "budget", metadata: metadata() }]);
    const [doc] = await store.similaritySearch("budget", 1);
    const [expected] = await (await reference([{ id: "a", pageContent: "budget", metadata: metadata() }])).similaritySearch("budget", 1);
    for (const key of ["emb", "view"] as const) {
      const got = doc!.metadata[key] as ArrayBufferView, want = expected!.metadata[key] as ArrayBufferView;
      expect([got.byteOffset, got.byteLength, got.buffer.byteLength]).toEqual([want.byteOffset, want.byteLength, want.buffer.byteLength]);
    }
    expect([...(doc!.metadata.emb as Float32Array)]).toEqual([1, 2]);
    expect(new TextDecoder().decode(new Uint8Array((doc!.metadata.emb as Float32Array).buffer))).not.toContain("sk-other-tenant-key");
  });

  it("refuses an id with a lone surrogate on add, so it never replaces a document under another id", async () => {
    const store = await adapter({ store: await open() });
    await store.addDocuments([{ id: "a�", pageContent: "budget", metadata: { which: "replacement" } }]);
    for (const id of ["a\uD800", "a\uDBFF", "\uDC00a"]) {
      await expect(store.addDocuments([{ id, pageContent: "budget", metadata: { which: "lone" } }])).rejects.toThrow(TypeError);
    }
    expect((await store.similaritySearch("budget", 5)).map((doc) => [doc.id, doc.metadata.which])).toEqual([["a�", "replacement"]]);
  });

  it("refuses an id with a lone surrogate on delete, so it never removes a document under another id", async () => {
    const store = await adapter({ store: await open() });
    await store.addDocuments([{ id: "a�", pageContent: "budget", metadata: {} }]);
    await expect(store.delete(["a\uDBFF"])).rejects.toThrow(TypeError);
    expect(ids(await store.similaritySearch("budget", 5))).toEqual(["a�"]);
    await store.addDocuments([{ id: "pair😀", pageContent: "budget", metadata: {} }]);
    expect(ids(await store.similaritySearch("budget", 5)).sort()).toEqual(["a�", "pair😀"].sort());
  });
});
