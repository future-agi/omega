import type { TurbopufferTransport } from "./memory-turbopuffer.js";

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

export interface FakeTurbopufferRow {
  id: string;
  [attribute: string]: unknown;
}

export interface FakeTurbopufferTransport extends TurbopufferTransport {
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
export function createFakeTurbopufferTransport(): FakeTurbopufferTransport {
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
