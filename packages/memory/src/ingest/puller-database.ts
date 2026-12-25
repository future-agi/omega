/**
 * The DATABASE puller: the only part of the relational path that talks to anything.
 *
 * Deliberately separate from `connector-database.ts`. That file is the rendering LAW — result set to
 * segments — and it is pure, so it can be tested against a literal array of rows with no database
 * anywhere near the test. This file is the I/O, and it is the only place a query is executed. The
 * split is the same one `source-pull.ts` argues for at the seam level, applied one layer down: when
 * a rendering bug and a connectivity bug live in one function, every test of either needs a
 * database, and the rendering law ends up under-tested because setting one up is expensive.
 *
 * ## One query is one document
 *
 * Each {@link MemoryDatabaseQuerySpec} becomes a document keyed by its `name`, so a re-sync REPLACES
 * that table's memory rather than appending a second generation of it. That is the property that
 * makes a nightly sync safe, and it is the one an append-only ingester silently gets wrong: the
 * store doubles every night and nobody notices until recall quality collapses under duplicates.
 *
 * ## The join belongs in the SQL, and that is not a shortcut
 *
 * A fact that lives across two tables — a vendor's name in one, its owner's name in another — has
 * no single row to be a memory of. The right place to resolve that is the query, because the
 * database is the component that knows how. A connector that ingested both tables and hoped the
 * ranker would re-associate them would be manufacturing the association at read time, every time,
 * from two records that never claimed it. `MemoryDatabaseQuerySpec.sql` is therefore arbitrary SQL
 * rather than a table name, and the lane's fixture exercises exactly that case.
 */

import {
  databaseConnector,
  databaseSourceUri,
  type MemoryDatabaseClient,
  type MemoryDatabaseQuerySpec,
  type MemoryDatabaseRows
} from "./connector-database.js";
import type { MemoryPulledSource, MemorySourcePuller } from "./source-pull.js";
import { memIngFail } from "./types.js";

/** What one database sync reads. */
export interface MemoryDatabasePullOptions {
  /** The database connection the queries run on (`query(sql, params)` returning rows). */
  readonly client: MemoryDatabaseClient;
  /** The queries to run, one document per query, in order. */
  readonly queries: readonly MemoryDatabaseQuerySpec[];
}

/** Build a puller over a set of queries. Nothing is executed until `pull()` is iterated. */
export function databasePuller(options: MemoryDatabasePullOptions): MemorySourcePuller {
  const { client, queries } = options;
  if (queries.length === 0) {
    memIngFail("MEMING_INVALID_DOCUMENT", "A database feed needs at least one query.");
  }
  return {
    id: `database:${client.dialect}`,
    sourceKind: "database",
    async *pull(): AsyncIterable<MemoryPulledSource> {
      for (const spec of queries) {
        if (typeof spec.name !== "string" || spec.name.trim().length === 0) {
          memIngFail("MEMING_INVALID_DOCUMENT", "Every database query needs a non-empty `name`; it is the document key.");
        }
        const rows: MemoryDatabaseRows = await client.query(spec.sql, spec.params);
        if (rows === null || rows === undefined || !Array.isArray(rows.rows)) {
          memIngFail(
            "MEMING_UNREADABLE_SOURCE",
            `Query "${spec.name}" did not return a { rows: [...] } result set. The adapter is not conformant.`,
            { name: spec.name }
          );
        }
        const uri = databaseSourceUri(client, spec);
        yield {
          key: spec.name,
          // The bytes are a fiction and the connector below never reads them; the URI is the real
          // provenance anchor and it names the system, the database and the query.
          source: { uri, text: `-- ${spec.name}`, mediaType: "application/vnd.omega.resultset+json" },
          title: spec.name,
          extra: {
            dialect: client.dialect,
            rowCount: rows.rows.length,
            // The SQL travels with the record. A citation that says "row 12 of erp.vendors" is only
            // resolvable if the reader can see which query produced that row set.
            sql: textStart(spec.sql.replace(/\s+/g, " ").trim(), 500)
          },
          connectors: [databaseConnector(rows, spec, client.dialect)]
        };
      }
    }
  };
}

/**
 * Adapter for Node's built-in `node:sqlite`.
 *
 * Structural rather than imported: the caller passes their own `DatabaseSync`, so `@omega/core`
 * gains no dependency, works on runtimes without `node:sqlite`, and never opens a file it was not
 * handed. It is a real adapter against a real driver — the lane's benchmark drives an actual SQLite
 * database through it, so nothing on this path is exercised only by a stub.
 */
export interface NodeSqliteLike {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/**
 * Adapts a synchronous prepare/all SQLite handle to database ingestion, deriving columns from the first object row.
 * The database label defaults to "sqlite"; an empty result has no columns field.
 */
export function nodeSqliteClient(db: NodeSqliteLike, database = "sqlite"): MemoryDatabaseClient {
  return {
    dialect: "sqlite",
    database,
    query(sql: string, params?: readonly unknown[]): MemoryDatabaseRows {
      const rows = db.prepare(sql).all(...(params ?? []));
      const first = rows[0];
      return {
        ...(first !== null && typeof first === "object" ? { columns: Object.keys(first as object) } : {}),
        rows: rows as MemoryDatabaseRows["rows"]
      };
    }
  };
}
import { textStart } from "../internal/whole-text.js";
