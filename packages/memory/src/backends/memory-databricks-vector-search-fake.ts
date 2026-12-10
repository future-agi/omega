import type { DatabricksVectorSearchTransport } from "./memory-databricks-vector-search.js";

/**
 * AN IN-PROCESS EMULATOR OF THE DATABRICKS VECTOR SEARCH DATA PLANE — the bed the conformance kit
 * runs the Databricks driver against, because Vector Search is SaaS-only: there is no daemon to
 * `docker run`, so the sibling drivers' "kit against a real server" evidence class does not exist
 * here at $0.
 *
 * ## What a green kit run against THIS proves, and what it does not
 *
 * DRIVER LOGIC only. Every shape is transcribed from Databricks' published OpenAPI reference
 * (https://docs.databricks.com/api/workspace/vectorsearchindexes) and stays ASSUMED until
 * `memory-databricks-vector-search.live.test.ts` buys it against a real workspace. Hence
 * `KIT-PASS(FAKE)`.
 *
 * ## Deliberate fidelities (each one exists to catch a real driver bug)
 *
 *  - **`inputs_json` must be a STRING** that parses to an array of row objects. An array sent
 *    directly is rejected, so a driver that skipped the serialization dies here.
 *  - **`delete-data` is a DELETE with repeated `primary_keys` query parameters.** A POST with a
 *    body is refused. (The repeated-parameter serialization is the OpenAPI default rather than a
 *    prose statement in the reference, which is why the driver flags it and the live smoke names
 *    it as unproven.)
 *  - **`scan` emits protobuf-style `Value` unions** — `string_value`, `number_value`, `bool_value`
 *    and `list_value` — never bare JSON, so a driver that read `field.value` directly reads
 *    objects where it expected strings. It pages by the EXCLUSIVE `last_primary_key`, in
 *    primary-key order, never insertion order.
 *  - **`query` returns a manifest plus positional `data_array` rows, with a `score` column
 *    APPENDED beyond the requested columns.** The manifest lists it, and it is deliberately placed
 *    last: a driver that read columns by position rather than by manifest name would still pass
 *    while the score sat at the end and break the moment it did not, so the emulator makes the
 *    name-lookup path the only one that works by also SHUFFLING the manifest order relative to the
 *    request.
 *  - A row missing the index's declared embedding column, or carrying one of the wrong width, is
 *    rejected as the service documents.
 */

export interface FakeDatabricksIndexOptions {
  readonly primaryKey?: string;
  readonly embeddingColumn: string;
  readonly embeddingDimension: number;
  readonly indexType?: "DIRECT_ACCESS" | "DELTA_SYNC";
}

export interface FakeDatabricksTransportOptions {
  /** The indexes that EXIST, keyed by full three-part name. The driver never creates one. */
  readonly indexes: Readonly<Record<string, FakeDatabricksIndexOptions>>;
}

export interface FakeDatabricksTransport extends DatabricksVectorSearchTransport {
  /** Every request, recorded for wiring assertions. */
  readonly calls: { method: string; path: string; body?: unknown }[];
  /** The LIVE row map for one index — the door the stored-vector falsifier perturbs through. */
  rows(indexName: string): Map<string, Record<string, unknown>>;
}

/** Encode one plain JSON value as the protobuf-style `Value` union `scan` returns. */
function encodeValue(value: unknown): unknown {
  if (typeof value === "string") return { string_value: value };
  if (typeof value === "number") return { number_value: value };
  if (typeof value === "boolean") return { bool_value: value };
  if (value === null || value === undefined) return { null_value: null };
  if (Array.isArray(value)) return { list_value: { values: value.map((entry) => encodeValue(entry)) } };
  return { struct_value: { fields: Object.entries(value as Record<string, unknown>).map(([key, entry]) => ({ key, value: encodeValue(entry) })) } };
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

/** Build a fresh, EMPTY emulated workspace. Each conformance `create` gets its own. */
export function createFakeDatabricksTransport(options: FakeDatabricksTransportOptions): FakeDatabricksTransport {
  const indexes = new Map<string, { options: FakeDatabricksIndexOptions; rows: Map<string, Record<string, unknown>> }>();
  for (const [name, index] of Object.entries(options.indexes)) {
    indexes.set(name, { options: index, rows: new Map() });
  }
  const calls: { method: string; path: string; body?: unknown }[] = [];

  const indexFromPath = (path: string, suffix: string): { name: string; entry: { options: FakeDatabricksIndexOptions; rows: Map<string, Record<string, unknown>> } } => {
    const match = new RegExp(`^/api/2\\.0/vector-search/indexes/([^/?]+)${suffix}`).exec(path);
    if (match === null) {
      throw new Error(`fake-databricks 404: unhandled path ${path}`);
    }
    const name = decodeURIComponent(match[1]!);
    const entry = indexes.get(name);
    if (entry === undefined) {
      throw new Error(`fake-databricks 404: no index named ${name} — this driver never creates one`);
    }
    return { name, entry };
  };

  return {
    calls,
    rows(indexName: string): Map<string, Record<string, unknown>> {
      const found = indexes.get(indexName);
      if (found === undefined) {
        throw new Error(`fake-databricks: no such index ${indexName}`);
      }
      return found.rows;
    },
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });

      if (method === "GET" && /^\/api\/2\.0\/vector-search\/indexes\/[^/?]+$/.test(path)) {
        const { name, entry } = indexFromPath(path, "$");
        return {
          name,
          endpoint_name: "omega-endpoint",
          primary_key: entry.options.primaryKey ?? "id",
          index_type: entry.options.indexType ?? "DIRECT_ACCESS",
          direct_access_index_spec: {
            embedding_vector_columns: [{ name: entry.options.embeddingColumn, embedding_dimension: entry.options.embeddingDimension }]
          },
          status: { ready: true, indexed_row_count: entry.rows.size }
        };
      }

      if (method === "POST" && path.endsWith("/upsert-data")) {
        const { entry } = indexFromPath(path, "/upsert-data$");
        const inputs = (body as { inputs_json?: unknown } | undefined)?.inputs_json;
        // A JSON STRING, not an array — the documented type of this field.
        if (typeof inputs !== "string") {
          throw new Error("fake-databricks 400: inputs_json must be a JSON string, not an array");
        }
        let rows: unknown;
        try {
          rows = JSON.parse(inputs);
        } catch {
          throw new Error("fake-databricks 400: inputs_json is not parseable JSON");
        }
        if (!Array.isArray(rows)) {
          throw new Error("fake-databricks 400: inputs_json must parse to an array of rows");
        }
        const primary = entry.options.primaryKey ?? "id";
        let succeeded = 0;
        for (const row of rows as Record<string, unknown>[]) {
          if (typeof row[primary] !== "string") {
            throw new Error(`fake-databricks 400: every row needs a string ${primary}`);
          }
          const vector = row[entry.options.embeddingColumn];
          if (!Array.isArray(vector) || vector.length !== entry.options.embeddingDimension) {
            throw new Error(
              `fake-databricks 400: column ${entry.options.embeddingColumn} must be an array of length ${entry.options.embeddingDimension}`
            );
          }
          entry.rows.set(String(row[primary]), { ...row });
          succeeded += 1;
        }
        return { status: "SUCCESS", result: { success_row_count: succeeded, failed_primary_keys: [] } };
      }

      if (path.includes("/delete-data")) {
        if (method !== "DELETE") {
          throw new Error(`fake-databricks 405: delete-data is a DELETE with repeated primary_keys query parameters, received ${method}`);
        }
        const { entry } = indexFromPath(path, "/delete-data");
        const query = path.split("?", 2)[1] ?? "";
        const keys = new URLSearchParams(query).getAll("primary_keys");
        if (keys.length === 0) {
          throw new Error("fake-databricks 400: primary_keys is a required query parameter");
        }
        let deleted = 0;
        for (const key of keys) {
          if (entry.rows.delete(key)) {
            deleted += 1;
          }
        }
        return { status: "SUCCESS", result: { success_row_count: deleted, failed_primary_keys: [] } };
      }

      if (method === "POST" && path.endsWith("/scan")) {
        const { entry } = indexFromPath(path, "/scan$");
        const request = (body ?? {}) as { num_results?: unknown; last_primary_key?: unknown };
        const limit = typeof request.num_results === "number" ? request.num_results : 10;
        // Primary-key order with an EXCLUSIVE cursor, as documented — never insertion order.
        const keys = [...entry.rows.keys()].sort();
        const after = typeof request.last_primary_key === "string" ? request.last_primary_key : undefined;
        const start = after === undefined ? 0 : keys.findIndex((key) => key > after);
        const window = start < 0 ? [] : keys.slice(start, start + limit);
        return {
          data: window.map((key) => ({
            fields: Object.entries(entry.rows.get(key)!).map(([field, value]) => ({ key: field, value: encodeValue(value) }))
          })),
          ...(window.length > 0 ? { last_primary_key: window[window.length - 1] } : {})
        };
      }

      if (method === "POST" && path.endsWith("/query")) {
        const { entry } = indexFromPath(path, "/query$");
        const request = (body ?? {}) as { columns?: unknown; query_vector?: unknown; num_results?: unknown };
        if (!Array.isArray(request.columns)) {
          throw new Error("fake-databricks 400: columns is the required body field on query");
        }
        if (!Array.isArray(request.query_vector) || request.query_vector.length !== entry.options.embeddingDimension) {
          throw new Error(`fake-databricks 400: query_vector must be an array of length ${entry.options.embeddingDimension}`);
        }
        const limit = typeof request.num_results === "number" ? request.num_results : 10;
        const ranked = [...entry.rows.values()]
          .map((row) => ({ row, score: cosine(request.query_vector as number[], (row[entry.options.embeddingColumn] as number[]) ?? []) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
        // The manifest is deliberately NOT in the requested order, and `score` is appended: a
        // driver that read `data_array` positionally against its own `columns` list gets garbage,
        // which is the bug this emulator exists to make loud.
        const names = [...(request.columns as string[])].reverse();
        const columns = [...names.map((name) => ({ name, type_text: "string" })), { name: "score", type_text: "double" }];
        return {
          manifest: { column_count: columns.length, columns },
          result: {
            row_count: ranked.length,
            data_array: ranked.map((entryRow) => [...names.map((name) => entryRow.row[name] ?? null), entryRow.score])
          }
        };
      }

      throw new Error(`fake-databricks 404: unhandled route ${method} ${path}`);
    }
  };
}
