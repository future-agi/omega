import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";
import { searchSqliteMemory, sqliteMemoryLegs } from "./sqlite-memory-legs.js";
import type { MemoryQuery } from "./types.js";

const NOW = "2026-09-01T00:00:00.000Z";
const ROWS = 50_000;
const CAP = 2_000; // the default candidate limit

async function seeded(rows: number, options: Parameters<typeof SqliteMemoryStore.open>[1] = {}) {
  const store = await SqliteMemoryStore.open(":memory:", { lexical: true, selector: null, ...options });
  const db = (store as unknown as { db: DatabaseSync }).db;
  const insert = db.prepare(`INSERT INTO omega_memory (id, kind, scope, content, tags_json, importance, created_at, updated_at)
    VALUES (?, 'semantic', 'global', ?, '[]', ?, ?, ?)`);
  db.exec("BEGIN");
  for (let index = 0; index < rows; index += 1) {
    insert.run(`row-${index}`, `routine note ${index} about filler topic ${index % 97}`, 0.5, NOW, NOW);
  }
  insert.run("needle", "the zebra migration schedule is Tuesday", 0.5, NOW, NOW);
  db.exec("COMMIT");
  return { store, db };
}

/** Rows the search's own statements hand back to JavaScript (EXPLAIN excluded). */
function countRowsRead(db: DatabaseSync): { read: () => number } {
  let total = 0;
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (!sql.startsWith("EXPLAIN") && /FROM omega_memory|FROM admitted|FROM \(/.test(sql) && !/count\(\*\)/.test(sql)) {
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => { const out = all(...params); total += out.length; return out; });
    }
    return statement;
  });
  return { read: () => total };
}

describe("SQLite recall candidate bound", () => {
  it(`reads at most 4 x ${CAP} + 1 rows of a ${ROWS}-row global search, and still finds the matching row`, async () => {
    const { store, db } = await seeded(ROWS);
    const counter = countRowsRead(db);
    const hits = await store.search({ text: "zebra migration", scopes: ["global"], now: NOW, limit: 5 });
    expect(counter.read()).toBeLessThanOrEqual(4 * CAP + 1);
    expect(hits[0]?.record.id).toBe("needle");
  }, 120_000);

  it("ranks exactly as the unbounded path when the filters admit no more than the limit", async () => {
    const { store, db } = await seeded(1_500);
    const request: MemoryQuery = { text: "filler topic 5", scopes: ["global"], now: NOW, limit: 25 };
    const records = new Map((await store.list()).map((record) => [record.id, record]));
    const rows = db.prepare("SELECT id FROM omega_memory ORDER BY rowid").all().map((row) => records.get(String(row.id))!);
    const expected = await searchSqliteMemory(rows, request, sqliteMemoryLegs({ lexical: true, selector: null }));
    expect((await store.search(request)).map((hit) => [hit.record.id, hit.score])).toEqual(expected.map((hit) => [hit.record.id, hit.score]));
  });

  it("keeps the index in step with updates and deletes, and `recallCandidateLimit` is honored", async () => {
    const { store, db } = await seeded(300, { recallCandidateLimit: 50 });
    const counter = countRowsRead(db);
    db.prepare("UPDATE omega_memory SET content = 'quokka rendezvous plan' WHERE id = 'row-7'").run();
    db.prepare("DELETE FROM omega_memory WHERE id = 'needle'").run();
    const hits = await store.search({ text: "quokka rendezvous", scopes: ["global"], now: NOW, limit: 3 });
    expect(hits[0]?.record.id).toBe("row-7");
    expect((await store.search({ text: "zebra migration", scopes: ["global"], now: NOW, limit: 3 })).some((hit) => hit.record.id === "needle")).toBe(false);
    expect(counter.read()).toBeLessThanOrEqual(2 * (4 * 50 + 1));
  });

  it(`searches ${ROWS} rows within a generous bound`, async () => {
    const { store } = await seeded(ROWS);
    const started = performance.now();
    await store.search({ text: "zebra migration", scopes: ["global"], now: NOW, limit: 5 });
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 120_000);
});
