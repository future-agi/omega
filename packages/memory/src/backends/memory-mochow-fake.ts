import { MOCHOW_MAX_STRING_BYTES, type MochowTransport } from "./memory-mochow.js";

/**
 * AN IN-PROCESS EMULATOR OF THE BAIDU VECTORDB (MOCHOW) DATA PLANE — the bed the conformance kit
 * runs the Mochow driver against, because Baidu VectorDB is a managed BCE service: there is no
 * daemon to `docker run`, so the sibling drivers' "kit against a real server" evidence class does
 * not exist here at $0.
 *
 * ## What a green kit run against THIS proves, and what it does not
 *
 * DRIVER LOGIC only. Every shape is transcribed from the published data-plane documentation
 * (https://cloud.baidu.com/doc/VDB/s/8lrsob128 for rows,
 * https://cloud.baidu.com/doc/VDB/s/flrsob0zr for tables,
 * https://cloud.baidu.com/doc/VDB/s/jlrsoaz81 for field types) and stays ASSUMED until
 * `memory-mochow.live.test.ts` buys it against a real instance. Hence `KIT-PASS(FAKE)`.
 *
 * ## The four row shapes, reproduced distinctly
 *
 * This is the fidelity that matters most for this backend, because the API returns records four
 * different ways and a client that assumes one breaks on the others:
 *
 *  - `?query`    -> a single `row` OBJECT (implemented here, though the driver does not use it, so
 *                   the difference is demonstrable rather than merely asserted)
 *  - `?batchQuery` -> FLAT `rows`
 *  - `?search`   -> `rows[].row`, with `distance` and `score` as SIBLINGS of `row`
 *  - `?select`   -> FLAT `rows`, plus `isTruncated` and `nextMarker`
 *
 * ## Other deliberate fidelities (each one exists to catch a real driver bug)
 *
 *  - **`STRING` is capped at 1,048,576 bytes**, the documented range; an oversized value throws.
 *  - **A `FLOAT_VECTOR` value must match the declared dimension**, as the service 400s.
 *  - **An undeclared field throws** unless the table was created with `enableDynamicField`, so a
 *    driver writing a field the table does not have dies here rather than in production.
 *  - **The filter grammar is NARROW on purpose**: only `field = 'token'` / `field != 'token'`
 *    joined by `AND`, with quote-free tokens. A filter outside that grammar is REFUSED, so tenancy
 *    cannot fake-pass through an expression this emulator silently ignored — the Azure AI Search
 *    fake's stance, transferred.
 *  - **`?select` walks in PRIMARY-KEY order with real marker pagination**, never insertion order,
 *    so a driver that trusts scan order instead of its `seq` field goes visibly red.
 */

export interface FakeMochowField {
  readonly fieldName: string;
  readonly fieldType: string;
  readonly primaryKey?: boolean;
  readonly dimension?: number;
}

export interface FakeMochowTableOptions {
  readonly fields: readonly FakeMochowField[];
  readonly enableDynamicField?: boolean;
}

export interface FakeMochowTransportOptions {
  readonly database: string;
  /** The tables that EXIST. The driver never creates one, so a table absent here fails `?desc`. */
  readonly tables: Readonly<Record<string, FakeMochowTableOptions>>;
}

export interface FakeMochowTransport extends MochowTransport {
  /** Every request, recorded for wiring assertions. */
  readonly calls: { method: string; path: string; body?: unknown }[];
  /** The LIVE row map for one table — the door the stored-vector falsifier perturbs through. */
  rows(table: string): Map<string, Record<string, unknown>>;
}

/** The documented example filter is `id != '00000' AND age < 35`; this emulator accepts only the
 * equality subset over quote-free tokens, and REFUSES everything else rather than ignoring it. */
function evaluateFilter(row: Record<string, unknown>, filter: unknown): boolean {
  if (filter === undefined || filter === null || filter === "") {
    return true;
  }
  if (typeof filter !== "string") {
    throw new Error("fake-mochow 400: a filter must be a string expression");
  }
  for (const clause of filter.split(/\s+AND\s+/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(=|!=)\s*'([^'\\]*)'\s*$/.exec(clause);
    if (match === null) {
      throw new Error(
        `fake-mochow 400: this emulator accepts only "field = 'token'" / "field != 'token'" joined by AND, with quote-free tokens; refused: ${clause}`
      );
    }
    const [, field, operator, value] = match as unknown as [string, string, string, string];
    const actual = row[field];
    if (operator === "=" ? actual !== value : actual === value) {
      return false;
    }
  }
  return true;
}

function euclidean(a: readonly number[], b: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    total += delta * delta;
  }
  return Math.sqrt(total);
}

/** Build a fresh, EMPTY emulated database. Each conformance `create` gets its own — a fake that
 * reuses yesterday's tables would be measuring yesterday's corpus. */
export function createFakeMochowTransport(options: FakeMochowTransportOptions): FakeMochowTransport {
  const tables = new Map<string, { schema: FakeMochowTableOptions; rows: Map<string, Record<string, unknown>> }>();
  for (const [name, schema] of Object.entries(options.tables)) {
    tables.set(name, { schema, rows: new Map() });
  }
  const calls: { method: string; path: string; body?: unknown }[] = [];

  const tableOf = (body: unknown): { schema: FakeMochowTableOptions; rows: Map<string, Record<string, unknown>> } => {
    const request = (body ?? {}) as { database?: unknown; table?: unknown };
    if (ownField(request, "database") !== options.database) {
      throw new Error(`fake-mochow 400: no database named ${String(ownField(request, "database"))}`);
    }
    const found = tables.get(String(request.table));
    if (found === undefined) {
      throw new Error(`fake-mochow 400: no table named ${String(request.table)} — this driver never creates one`);
    }
    return found;
  };

  const admit = (schema: FakeMochowTableOptions, row: Record<string, unknown>): Record<string, unknown> => {
    const declared = new Map(schema.fields.map((field) => [field.fieldName, field]));
    for (const [name, value] of Object.entries(row)) {
      const field = declared.get(name);
      if (field === undefined) {
        if (schema.enableDynamicField !== true) {
          throw new Error(`fake-mochow 400: field ${name} is not declared on this table and enableDynamicField is false`);
        }
        continue;
      }
      if (field.fieldType === "STRING" || field.fieldType === "TEXT") {
        if (typeof value !== "string") {
          throw new Error(`fake-mochow 400: field ${name} is ${field.fieldType} but received ${typeof value}`);
        }
        if (field.fieldType === "STRING" && Buffer.byteLength(value, "utf8") > MOCHOW_MAX_STRING_BYTES) {
          throw new Error(
            `fake-mochow 400: field ${name} is ${Buffer.byteLength(value, "utf8")} bytes, which exceeds the documented STRING range of [0, ${MOCHOW_MAX_STRING_BYTES}]`
          );
        }
      }
      if (field.fieldType === "FLOAT_VECTOR") {
        if (!Array.isArray(value) || (field.dimension !== undefined && value.length !== field.dimension)) {
          throw new Error(
            `fake-mochow 400: field ${name} is FLOAT_VECTOR of dimension ${String(field.dimension)} but received a value of length ${Array.isArray(value) ? value.length : "none"}`
          );
        }
      }
    }
    const primary = schema.fields.find((field) => field.primaryKey === true);
    if (primary === undefined || typeof row[primary.fieldName] !== "string") {
      throw new Error("fake-mochow 400: every row needs its primary key");
    }
    return { ...row };
  };

  return {
    calls,
    rows(table: string): Map<string, Record<string, unknown>> {
      const found = tables.get(table);
      if (found === undefined) {
        throw new Error(`fake-mochow: no such table ${table}`);
      }
      return found.rows;
    },
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      const request = (body ?? {}) as Record<string, unknown>;
      const ok = { code: 0, msg: "Success" };

      if (method === "POST" && path === "/v1/table?desc") {
        const table = tableOf(body);
        return { ...ok, table: { database: options.database, table: String(request.table), schema: { fields: table.schema.fields.map((field) => ({ ...field })) } } };
      }

      if (method === "POST" && (path === "/v1/row?upsert" || path === "/v1/row?insert")) {
        const table = tableOf(body);
        const rows = request.rows;
        if (!Array.isArray(rows)) {
          throw new Error("fake-mochow 400: rows is required");
        }
        const primary = table.schema.fields.find((field) => field.primaryKey === true)!.fieldName;
        for (const row of rows as Record<string, unknown>[]) {
          const admitted = admit(table.schema, row);
          table.rows.set(String(admitted[primary]), admitted);
        }
        return { ...ok, affectedCount: rows.length };
      }

      if (method === "POST" && path === "/v1/row?select") {
        const table = tableOf(body);
        const primary = table.schema.fields.find((field) => field.primaryKey === true)!.fieldName;
        const limit = typeof request.limit === "number" ? request.limit : 10;
        // PRIMARY-KEY order, never insertion order — the service's order is its own.
        const keys = [...table.rows.keys()].sort();
        const marker = request.marker as Record<string, unknown> | undefined;
        const after = marker === undefined ? undefined : String(marker[primary]);
        const start = after === undefined ? 0 : keys.findIndex((key) => key > after);
        const window = start < 0 ? [] : keys.slice(start, start + limit);
        const isTruncated = start >= 0 && start + limit < keys.length;
        const last = window[window.length - 1];
        return {
          ...ok,
          // FLAT rows — the `?select` shape.
          rows: window.map((key) => ({ ...table.rows.get(key)! })).filter((row) => evaluateFilter(row, request.filter)),
          isTruncated,
          ...(isTruncated && last !== undefined ? { nextMarker: { [primary]: last } } : {})
        };
      }

      if (method === "POST" && path === "/v1/row?query") {
        const table = tableOf(body);
        const primary = table.schema.fields.find((field) => field.primaryKey === true)!.fieldName;
        const key = (request.primaryKey as Record<string, unknown> | undefined)?.[primary];
        const found = table.rows.get(String(key));
        // A single `row` OBJECT — the shape that differs from every other read here.
        return found === undefined ? { ...ok } : { ...ok, row: { ...found } };
      }

      if (method === "POST" && path === "/v1/row?batchQuery") {
        const table = tableOf(body);
        const primary = table.schema.fields.find((field) => field.primaryKey === true)!.fieldName;
        const keys = request.keys;
        if (!Array.isArray(keys)) {
          throw new Error("fake-mochow 400: keys is required for batchQuery");
        }
        const out: Record<string, unknown>[] = [];
        for (const entry of keys as { primaryKey?: Record<string, unknown> }[]) {
          const found = table.rows.get(String(entry.primaryKey?.[primary]));
          if (found !== undefined) {
            out.push({ ...found });
          }
        }
        // FLAT rows — the `?batchQuery` shape.
        return { ...ok, rows: out };
      }

      if (method === "POST" && path === "/v1/row?search") {
        const table = tableOf(body);
        const anns = request.anns as { vectorField?: unknown; vectorFloats?: unknown; params?: { limit?: unknown }; filter?: unknown } | undefined;
        if (anns === undefined || typeof anns.vectorField !== "string" || !Array.isArray(anns.vectorFloats)) {
          throw new Error("fake-mochow 400: anns needs vectorField and vectorFloats");
        }
        const field = table.schema.fields.find((entry) => entry.fieldName === anns.vectorField);
        if (field === undefined || field.fieldType !== "FLOAT_VECTOR") {
          throw new Error(`fake-mochow 400: ${String(anns.vectorField)} is not a FLOAT_VECTOR field on this table`);
        }
        if (field.dimension !== undefined && (anns.vectorFloats as number[]).length !== field.dimension) {
          throw new Error(`fake-mochow 400: query vector dimension does not match the field dimension ${field.dimension}`);
        }
        const limit = typeof anns.params?.limit === "number" ? anns.params.limit : 10;
        const scored = [...table.rows.values()]
          .filter((row) => evaluateFilter(row, anns.filter))
          .map((row) => ({ row, distance: euclidean(anns.vectorFloats as number[], (row[anns.vectorField as string] as number[]) ?? []) }))
          .sort((a, b) => a.distance - b.distance)
          .slice(0, limit);
        // NESTED under `row`, with `distance`/`score` as siblings — the `?search` shape, and the
        // one a client that learned `?batchQuery` first will get wrong.
        return { ...ok, rows: scored.map((entry) => ({ row: { ...entry.row }, distance: entry.distance, score: 1 / (1 + entry.distance) })) };
      }

      if (method === "POST" && path === "/v1/row?delete") {
        const table = tableOf(body);
        const primary = table.schema.fields.find((field) => field.primaryKey === true)!.fieldName;
        const key = (request.primaryKey as Record<string, unknown> | undefined)?.[primary];
        if (key !== undefined) {
          table.rows.delete(String(key));
        }
        return { ...ok };
      }

      throw new Error(`fake-mochow 404: unhandled route ${method} ${path}`);
    }
  };
}
import { ownField } from "../internal/own-fields.js";
