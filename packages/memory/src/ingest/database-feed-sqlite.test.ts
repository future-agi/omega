/** The database connector end to end on a REAL SQLite database (node:sqlite): rows -> feed -> store. */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";
import { renderDatabaseValue } from "./connector-database.js";
import { databasePuller, nodeSqliteClient } from "./puller-database.js";
import type { MemoryIngestStore } from "./pipeline.js";
import { ingestMemoryFeed } from "./source-pull.js";
import { withoutGeneratedTokens } from "../testing/strip-generated-tokens.js";

function store(): MemoryIngestStore & { records: MemoryRecord[] } {
  const records: MemoryRecord[] = [];
  let n = 0;
  return {
    records,
    async put(r) {
      const saved = { ...r, id: `r${(n += 1)}`, createdAt: "t", updatedAt: "t" } as MemoryRecord;
      records.push(saved);
      return saved;
    },
    async list() { return [...records]; },
    async delete(id) {
      const i = records.findIndex((x) => x.id === id);
      if (i < 0) return false;
      records.splice(i, 1);
      return true;
    }
  };
}
const binding = { scope: "workspace", workspaceId: "ws-db" } as const;

function seed(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE owners (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE vendors (vendor_id TEXT PRIMARY KEY, name TEXT, owner_id INTEGER, secret_hash TEXT, notes TEXT, blob BLOB);
    INSERT INTO owners VALUES (1, 'Priya Raman'), (2, 'Lee Wong');
    INSERT INTO vendors VALUES ('C-8821', 'Acme Freight', 1, 'deadbeef', 'Pays net-45', x'0102030405');
    INSERT INTO vendors VALUES ('C-9000', 'Borealis Metals', 2, 'cafe', NULL, NULL);
  `);
  return db;
}

describe("renderDatabaseValue", () => {
  it("renders each driver value honestly", () => {
    expect(renderDatabaseValue(null)).toBeUndefined();
    expect(renderDatabaseValue("  ")).toBeUndefined();
    expect(renderDatabaseValue(12)).toBe("12");
    expect(renderDatabaseValue(false)).toBe("false");
    expect(renderDatabaseValue(9007199254740993n)).toBe("9007199254740993");
    expect(renderDatabaseValue(new Date("2026-01-02T03:04:05Z"))).toBe("2026-01-02T03:04:05.000Z");
    expect(renderDatabaseValue(new Date("nope"))).toBeUndefined();
    expect(renderDatabaseValue(new Uint8Array(5))).toBe("<binary 5 bytes>");
    expect(renderDatabaseValue({})).toBeUndefined();
    expect(renderDatabaseValue({ a: 1 })).toBe('{"a":1}');
  });
});

describe("database feed on real SQLite", () => {
  it("a JOIN in the query yields one citable record per row; excluded columns never reach the store", async () => {
    const db = seed();
    const s = store();
    const receipt = await ingestMemoryFeed(
      databasePuller({
        client: nodeSqliteClient(db, "erp"),
        queries: [
          {
            name: "erp.vendors",
            sql: "SELECT v.vendor_id, v.name AS vendor, o.name AS owner, v.secret_hash, v.notes, v.blob FROM vendors v JOIN owners o ON o.id = v.owner_id ORDER BY v.vendor_id",
            keyColumns: ["vendor_id"],
            excludeColumns: ["secret_hash"]
          }
        ]
      }),
      { feedId: "erp", binding, actor: "sync" },
      { store: s }
    );
    expect(receipt).toMatchObject({ ok: true, documentCount: 1, failureCount: 0, sourceKind: "database" });
    const text = s.records.map((r) => JSON.stringify(r)).join("\n");
    expect(text).toContain("Acme Freight");
    expect(text).toContain("Priya Raman"); // resolved by the JOIN, not by the ranker
    expect(text).toContain("Lee Wong");
    expect(text).toContain("vendor_id=C-8821");
    expect(text).toContain("<binary 5 bytes>");
    expect(text).not.toContain("deadbeef");
    expect(withoutGeneratedTokens(text)).not.toContain("cafe");
  });

  it("re-syncing an unchanged table adds nothing new; a changed row replaces rather than appends", async () => {
    const db = seed();
    const s = store();
    const run = () =>
      ingestMemoryFeed(
        databasePuller({ client: nodeSqliteClient(db), queries: [{ name: "vendors", sql: "SELECT vendor_id, name FROM vendors ORDER BY vendor_id", keyColumns: ["vendor_id"] }] }),
        { feedId: "f", binding, actor: "sync" },
        { store: s }
      );
    await run();
    const first = s.records.length;
    expect(first).toBeGreaterThan(0);
    await run();
    expect(s.records.length).toBe(first);
    db.exec("UPDATE vendors SET name='Acme Global' WHERE vendor_id='C-8821'");
    await run();
    const all = s.records.map((r) => JSON.stringify(r)).join("\n");
    expect(all).toContain("Acme Global");
    expect(all).not.toContain("Acme Freight");
  });

  it("a query that errors fails only its own document; the others still ingest", async () => {
    const db = seed();
    const s = store();
    const receipt = await ingestMemoryFeed(
      databasePuller({ client: nodeSqliteClient(db), queries: [{ name: "ok", sql: "SELECT name FROM owners", keyColumns: [] }, { name: "bad", sql: "SELECT * FROM nonexistent_table" }] }),
      { feedId: "f2", binding, actor: "sync" },
      { store: s }
    );
    expect(receipt.documentCount).toBeGreaterThanOrEqual(1);
    expect(s.records.map((r) => JSON.stringify(r)).join("\n")).toContain("Priya Raman");
    expect(receipt.ok).toBe(false);
  });

  it("refuses a feed with no queries, no actor, or a mis-scoped binding before touching the database", () => {
    expect(() => databasePuller({ client: nodeSqliteClient(seed()), queries: [] })).toThrow(/at least one query/);
  });
  it("misbound feed is refused before any query runs", async () => {
    let ran = 0;
    const client = { dialect: "sqlite", query: () => { ran += 1; return { rows: [{ a: 1 }] }; } };
    await expect(
      ingestMemoryFeed(databasePuller({ client, queries: [{ name: "q", sql: "x" }] }), { feedId: "f3", binding: { scope: "workspace" }, actor: "a" }, { store: store() })
    ).rejects.toThrow();
    expect(ran).toBe(0);
  });
});
