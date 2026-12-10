import type { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";
import { searchSqliteMemory, sqliteMemoryLegs } from "./sqlite-memory-legs.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";

const NOW = "2026-09-01T00:00:00.000Z";
const configurations = [false, true].flatMap((lexical) => [false, true].flatMap((analyze) =>
  [false, true].map((ownerless) => ({ lexical, analyze, ownerless }))
));
const cases = [
  { name: "named owner", sessionId: "target-session", ownerId: "target-owner", bound: 2 },
  { name: "missing owner", sessionId: "target-session", ownerId: undefined, bound: 4 },
  { name: "empty owner", sessionId: "target-session", ownerId: "", bound: 2 },
  { name: "missing session", sessionId: undefined, ownerId: "target-owner", bound: 0 }
].flatMap((identity) => [undefined, ["semantic"] as MemoryQuery["kinds"]]
  .map((kinds) => ({ ...identity, kinds })));

describe.each(configurations)("SQLite session recall traversal (BM25=$lexical, ANALYZE=$analyze, ownerless=$ownerless)", ({ lexical, analyze, ownerless }) => {
  let store: SqliteMemoryStore;
  let db: DatabaseSync;
  let prepare: DatabaseSync["prepare"];
  let records: Map<string, MemoryRecord>;

  beforeAll(async () => {
    store = await SqliteMemoryStore.open(":memory:", { lexical, selector: null });
    db = (store as unknown as { db: DatabaseSync }).db;
    prepare = db.prepare.bind(db);
    const insert = prepare(`INSERT INTO omega_memory (
      id, kind, scope, owner_id, session_id, content, tags_json, importance, created_at, updated_at, record_json
    ) VALUES (?, ?, 'session', ?, ?, 'weekly report', '[]', 0.5, ?, ?, ?)`);
    db.exec("BEGIN");
    for (let tenant = 0; tenant < 10_000; tenant += 1) {
      insert.run(`other-owner-${tenant}`, "semantic", `owner-${tenant}`, "target-session", NOW, NOW, null);
      insert.run(`other-session-${tenant}`, "semantic", "target-owner", `session-${tenant}`, NOW, NOW, null);
    }
    for (const kind of ["procedural", "semantic"] as const) {
      insert.run(`matching-${kind}`, kind, "target-owner", "target-session", NOW, NOW, null);
    }
    if (ownerless) {
      // Column-only empty owners reconstruct as absent, whereas verbatim empty owners stay empty.
      insert.run("legacy-null", "semantic", null, "target-session", NOW, NOW, null);
      insert.run("legacy-empty", "semantic", "", "target-session", NOW, NOW, null);
      insert.run("legacy-kindless", null, null, "target-session", NOW, NOW, null);
      const modern: MemoryRecord = {
        id: "modern-empty", kind: "semantic", scope: "session", ownerId: "", sessionId: "target-session",
        content: "weekly report", tags: [], importance: 0.5, createdAt: NOW, updatedAt: NOW
      };
      insert.run(modern.id, modern.kind!, modern.ownerId!, modern.sessionId!, NOW, NOW, JSON.stringify(modern));
    }
    db.exec("COMMIT");
    if (analyze) db.exec("ANALYZE");
    records = new Map((await store.list()).map((record) => [record.id, record]));
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(() => store.close());

  it.each(cases)("$name (kinds=$kinds): matches full-scan ranking with bounded visits", async ({ sessionId, ownerId, bound, kinds }) => {
    const request: MemoryQuery = {
      text: "weekly report", scopes: ["session"], sessionId, ownerId, kinds, now: NOW, limit: 10_000
    };
    // Use the original scan order and the unchanged shared admission/ranking helper as the oracle.
    const oldRows = prepare("SELECT id FROM omega_memory WHERE scope IN (?)").all("session")
      .map((row) => records.get(String(row.id))!);
    const expected = await searchSqliteMemory(oldRows, request, sqliteMemoryLegs({ lexical, selector: null }));
    let visited = 0;
    let loaded = 0;
    db.function("recall_visit", () => { visited += 1; return 1; });
    const plans: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.startsWith("EXPLAIN")) return prepare(sql);
      // Count visits before residual filters, including rows excluded by exact owner admission.
      const observed = sql.replaceAll("WHERE scope = ?", "WHERE recall_visit() AND scope = ?");
      const statement = prepare(observed);
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => {
        plans.push(...prepare(`EXPLAIN QUERY PLAN ${observed}`).all(...params).map((row) => String(row.detail)));
        const rows = all(...params);
        loaded += rows.length;
        return rows;
      });
      return statement;
    });
    expect(JSON.stringify(await store.search(request))).toBe(JSON.stringify(expected));
    const visitBound = ownerId === "target-owner" || ownerless ? bound : 0;
    expect(visited).toBeLessThanOrEqual(visitBound);
    expect(visited).toBeGreaterThanOrEqual(loaded);
    expect(loaded).toBeGreaterThanOrEqual(expected.length);
    if (sessionId !== undefined) {
      expect(plans.join("\n")).toMatch(/SEARCH omega_memory USING INDEX omega_memory_session_owner_idx \(session_id=\? AND owner_id=\?\)/);
      expect(plans.join("\n")).not.toMatch(/SCAN omega_memory/);
    } else {
      expect(loaded).toBe(0);
    }
  });
});
