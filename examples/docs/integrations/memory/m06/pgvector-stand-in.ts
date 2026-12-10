// Test plumbing, not shown on any page. Two stand-ins for PostgreSQL + pgvector:
//  - `pgStandIn()`: an in-process PgVectorQueryClient that answers the statements
//    PgVectorMemoryStore sends (schema, the pgvector version (0.8.1), upserts, json_agg reads,
//    deletes, vector reads, the ANN ORDER BY, the terms write and the ann-mode candidate read, with
//    or without its `BEGIN; SET LOCAL ...; COMMIT;` wrapper and the open-transaction check before it,
//    which it answers as a session with no transaction open) from tables kept in memory, and
//    records every statement and payload. Like the json_agg read, the candidate read applies no
//    admission filter: every row of the table is admitted, and its nearest rows are always the
//    exact nearest;
//  - `writeFakePsql(dir)`: an executable that stands in for the `psql` binary. It records its argv,
//    its PGPASSWORD and the statement on stdin, prints `[]` for a read, and sleeps when asked to.
import { createHash } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryRecord, PgVectorQueryClient } from "@omega/memory";

interface VectorRow {
  readonly id: string;
  readonly embedderId: string;
  readonly exact: number[];
}

export interface PgStandIn extends PgVectorQueryClient {
  readonly statements: { sql: string; payload: unknown }[];
  /** table name -> id -> row, in insertion order. `terms` is absent until the terms write fills it. */
  readonly records: Map<string, Map<string, { seq: number; record: MemoryRecord; terms?: string[] }>>;
  readonly vectors: Map<string, Map<string, VectorRow>>;
}

const tableAfter = (sql: string, keyword: string) => new RegExp(`${keyword}\\s+(\\w+)`).exec(sql)?.[1] ?? "";

const md5 = (text: string) => createHash("md5").update(text).digest("hex");

function cosineDistance(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  a.forEach((value, i) => {
    dot += value * (b[i] ?? 0);
    na += value * value;
    nb += (b[i] ?? 0) ** 2;
  });
  return na === 0 || nb === 0 ? 1 : 1 - dot / Math.sqrt(na * nb);
}

export function pgStandIn(): PgStandIn {
  const statements: PgStandIn["statements"] = [];
  const records: PgStandIn["records"] = new Map();
  const vectors: PgStandIn["vectors"] = new Map();
  let seq = 0;
  const table = <T>(tables: Map<string, Map<string, T>>, name: string) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name)!;
  };
  const embedderIn = (sql: string) => /embedder_id = '([^']*)'/.exec(sql)?.[1] ?? /d->>'id', '([^']*)'/.exec(sql)?.[1] ?? "";

  return {
    statements,
    records,
    vectors,
    async query(sql: string, payload?: unknown): Promise<unknown> {
      statements.push({ sql, payload });
      if (sql.includes("txid_current_if_assigned()")) return { xid: null, inBlock: false };
      if (sql.includes("CREATE EXTENSION") || sql.includes("CREATE INDEX")) return undefined;
      if (sql.includes("FROM pg_extension")) return ["0.8.1"];
      if (sql.includes("WITH removed AS")) {
        const id = (payload as string[])[0]!;
        const existed = table(records, tableAfter(sql, "DELETE FROM")).delete(id);
        const vectorTable = /unused AS \(DELETE FROM (\w+)/.exec(sql)?.[1] ?? "";
        table(vectors, vectorTable).delete(id);
        return existed ? [id] : [];
      }
      if (sql.trimStart().startsWith("INSERT INTO") && sql.includes("(id, scope, record)")) {
        const record = payload as MemoryRecord;
        const rows = table(records, tableAfter(sql, "INSERT INTO"));
        rows.set(record.id, { seq: rows.get(record.id)?.seq ?? (seq += 1), record });
        return undefined;
      }
      if (sql.includes("WITH p AS (SELECT")) {
        const recordRows = [...table(records, /FROM (\w+) r, p/.exec(sql)?.[1] ?? "").values()].sort((a, b) => a.seq - b.seq);
        const terms = new Set((payload as { terms: string[] }).terms);
        const limit = Number(/ORDER BY approx <=> '[^']*'::vector\s+LIMIT (\d+)/.exec(sql)?.[1] ?? /LIMIT (\d+)/.exec(sql)?.[1] ?? "0");
        const literal = /ORDER BY approx <=> '([^']*)'::vector/.exec(sql)?.[1];
        const nearest = new Map<string, number[]>();
        if (literal !== undefined) {
          const query = JSON.parse(literal) as number[];
          const embedder = embedderIn(sql);
          [...table(vectors, /SELECT id, exact FROM (\w+)/.exec(sql)?.[1] ?? "").values()]
            .filter((row) => row.embedderId === embedder && recordRows.some((r) => r.record.id === row.id))
            .sort((a, b) => cosineDistance(a.exact, query) - cosineDistance(b.exact, query))
            .slice(0, limit)
            .forEach((row) => nearest.set(row.id, row.exact));
        }
        const shared = (row: { terms?: string[] }) => (row.terms ?? []).filter((term) => terms.has(term)).length;
        const matching = new Set(
          recordRows
            .filter((row) => shared(row) > 0)
            .sort((a, b) => shared(b) - shared(a) || b.seq - a.seq)
            .slice(0, limit)
            .map((row) => row.record.id)
        );
        return recordRows
          .filter((row) => nearest.has(row.record.id) || matching.has(row.record.id) || row.terms === undefined)
          .map((row) => ({ record: row.record, exact: nearest.get(row.record.id) ?? null }));
      }
      if (sql.includes("WHERE terms IS NULL")) {
        return [...table(records, tableAfter(sql, "FROM")).values()]
          .filter((row) => row.terms === undefined)
          .map((row) => ({ id: row.record.id, hash: md5(JSON.stringify(row.record)), content: row.record.content, tags: row.record.tags }));
      }
      if (sql.trimStart().startsWith("UPDATE")) {
        const rows = table(records, tableAfter(sql, "UPDATE"));
        for (const { id, hash, terms } of payload as { id: string; hash: string; terms: string[] }[]) {
          const row = rows.get(id);
          if (row !== undefined && row.terms === undefined && md5(JSON.stringify(row.record)) === hash) row.terms = terms;
        }
        return undefined;
      }
      if (sql.trimStart().startsWith("INSERT INTO")) {
        const rows = table(vectors, tableAfter(sql, "INSERT INTO"));
        for (const { id, vector } of payload as { id: string; vector: number[] }[]) {
          rows.set(id, { id, embedderId: embedderIn(sql), exact: vector });
        }
        return undefined;
      }
      if (sql.includes("json_agg(record ORDER BY seq)")) {
        const rows = [...table(records, tableAfter(sql, "FROM")).values()].sort((a, b) => a.seq - b.seq);
        const scope = Array.isArray(payload) ? payload[0] : undefined;
        return rows.map((row) => row.record).filter((record) => scope === undefined || record.scope === scope);
      }
      if (sql.includes("json_agg(id)")) {
        const embedder = embedderIn(sql);
        return [...table(vectors, tableAfter(sql, "FROM")).values()].filter((row) => row.embedderId === embedder).map((row) => row.id);
      }
      if (sql.includes("SELECT id, exact FROM")) {
        const { ids, q } = payload as { ids: string[]; q: string };
        const embedder = embedderIn(sql);
        let rows = [...table(vectors, tableAfter(sql, "FROM")).values()].filter(
          (row) => ids.includes(row.id) && row.embedderId === embedder
        );
        const limit = /LIMIT (\d+)/.exec(sql)?.[1];
        if (sql.includes("approx <=>")) {
          const query = JSON.parse(q) as number[];
          rows = rows.sort((a, b) => cosineDistance(a.exact, query) - cosineDistance(b.exact, query));
        }
        if (limit !== undefined) rows = rows.slice(0, Number(limit));
        return rows.map((row) => ({ id: row.id, exact: row.exact }));
      }
      throw new Error(`pg stand-in does not answer: ${sql.trim().slice(0, 80)}`);
    }
  };
}

/** Write the fake `psql` into `dir` and return its path. It appends one JSON line per call to the
 * file named by FAKE_PSQL_LOG, and sleeps two seconds before answering when FAKE_PSQL_SLEEP is set. */
export function writeFakePsql(dir: string): string {
  const path = join(dir, "psql");
  writeFileSync(
    path,
    `#!/usr/bin/env node
let sql = "";
process.stdin.on("data", (chunk) => (sql += chunk));
process.stdin.on("end", () => {
  const entry = { argv: process.argv.slice(2), password: process.env.PGPASSWORD ?? null, sql };
  require("node:fs").appendFileSync(process.env.FAKE_PSQL_LOG, JSON.stringify(entry) + "\\n");
  const answer = () => process.stdout.write(sql.includes("json_agg") ? "[]" : "");
  if (process.env.FAKE_PSQL_SLEEP) setTimeout(answer, 2000);
  else answer();
});
`
  );
  chmodSync(path, 0o755);
  return path;
}
