// The analyst's three tools. Reads are read-only twice over (a SELECT-only check and a read-only
// connection); writes are marked destructive and always wait for approval.
import { DatabaseSync } from "node:sqlite";
import { tool } from "@omega/core";

export const MAX_ROWS = 50;

const plain = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === "bigint" ? Number(value) : (value as string | number | null)]));

export function describeDatabase(file: string) {
  return tool({
    name: "describe_database",
    description: "List the shop database's tables, each with its CREATE TABLE and row count.",
    inputSchema: {},
    annotations: { readOnly: true },
    execute: () => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table'").all().map(({ name, sql }) => ({
          table: String(name),
          definition: String(sql),
          rows: Number(db.prepare(`SELECT count(*) AS n FROM "${String(name)}"`).get()?.n)
        }));
      } finally {
        db.close();
      }
    }
  });
}

export function runQuery(file: string) {
  return tool({
    name: "run_query",
    description: `Run one SQLite SELECT on the shop database. Returns ${MAX_ROWS} rows at most.`,
    inputSchema: { sql: "string" },
    annotations: { readOnly: true },
    execute: ({ sql }: { sql: string }) => {
      const query = sql.trim().replace(/;\s*$/, "");
      if (!/^(select|with)\b/i.test(query)) throw new Error("run_query only reads. Send one SELECT statement.");
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const rows = db.prepare(`SELECT * FROM (${query}) LIMIT ${MAX_ROWS + 1}`).all();
        return { rows: rows.slice(0, MAX_ROWS).map(plain), truncated: rows.length > MAX_ROWS };
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}. Check the tables with describe_database, then retry.`);
      } finally {
        db.close();
      }
    }
  });
}

export function runWrite(file: string) {
  return tool({
    name: "run_write",
    description: "Run one INSERT, UPDATE or DELETE on the shop database. A person approves each.",
    inputSchema: { sql: "string", why: "string" },
    annotations: { destructive: true, approval: { mode: "always", reason: "Changes data in the shop database." } },
    execute: ({ sql }: { sql: string; why: string }) => {
      const db = new DatabaseSync(file);
      try {
        return { changes: Number(db.prepare(sql).run().changes) };
      } finally {
        db.close();
      }
    }
  });
}
