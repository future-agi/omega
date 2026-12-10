import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";
import { searchSqliteMemory, sqliteMemoryLegs } from "./sqlite-memory-legs.js";
import type { MemoryQuery, MemoryScope } from "./types.js";

const NOW = "2026-09-01T00:00:00.000Z";
const cases = [false, true].flatMap((analyze) => [false, true].flatMap((globals) =>
  ([["global"], ["workspace", "global"]] as MemoryScope[][]).flatMap((scopes) =>
    [undefined, ["semantic"] as MemoryQuery["kinds"]].map((kinds) => ({ analyze, globals, scopes, kinds }))
  )
));

describe("SQLite global recall traversal", () => {
  it.each(cases)("bounds internal reads (ANALYZE=$analyze, globals=$globals, scopes=$scopes, kinds=$kinds)", async ({ analyze, globals, scopes, kinds }) => {
    const store = await SqliteMemoryStore.open(":memory:", { lexical: true, selector: null });
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const prepare = db.prepare.bind(db);
      const insert = prepare(`INSERT INTO omega_memory (
        id, kind, scope, workspace_id, content, tags_json, importance, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'weekly report', '[]', 0.5, ?, ?)`);
      db.exec("BEGIN");
      // A global kinds query used to traverse all 10,000 semantic workspace rows even with no hits.
      for (let tenant = 0; tenant < 10_000; tenant += 1) {
        insert.run(`other-${tenant}`, "semantic", "workspace", `workspace-${tenant}`, NOW, NOW);
      }
      for (const kind of ["procedural", "semantic"] as const) {
        insert.run(`matching-${kind}`, kind, "workspace", "target", NOW, NOW);
        if (globals) insert.run(`global-${kind}`, kind, "global", null, NOW, NOW);
      }
      // Legacy NULL kind/identity columns stay visible without a kinds filter.
      if (globals) insert.run("global-legacy", null, "global", null, NOW, NOW);
      db.exec("COMMIT");
      if (analyze) db.exec("ANALYZE");

      const request: MemoryQuery = {
        text: "weekly report", scopes, workspaceId: "target", now: NOW, limit: 10_000,
        ...(kinds !== undefined ? { kinds } : {})
      };
      const records = new Map((await store.list()).map((record) => [record.id, record]));
      // Retain the old scope scan's order, including its table-scan choice after ANALYZE.
      const oldRows = prepare(`SELECT id FROM omega_memory WHERE scope IN (${scopes.map(() => "?").join(", ")})`)
        .all(...scopes).map((row) => records.get(String(row.id))!);
      const expected = await searchSqliteMemory(oldRows, request, sqliteMemoryLegs({ lexical: true, selector: null }));
      let visited = 0;
      db.function("recall_visit", () => { visited += 1; return 1; });
      const plans: string[] = [];
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (sql.startsWith("EXPLAIN")) return prepare(sql);
        // Keep the indexed scope constraint intact. This always-true, non-deterministic predicate
        // executes BEFORE the residual scope filter, counting SQLite visits even for rejected rows.
        const observed = sql.replaceAll("WHERE scope = ?", "WHERE recall_visit() AND scope = ?");
        const statement = prepare(observed);
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...params) => {
          plans.push(...prepare(`EXPLAIN QUERY PLAN ${observed}`).all(...params).map((row) => String(row.detail)));
          return all(...params);
        });
        return statement;
      });
      expect(JSON.stringify(await store.search(request))).toBe(JSON.stringify(expected));
      // At most three global rows plus two workspace rows; unrelated tenants cannot enter the scan.
      const bound = (globals ? 3 : 0) + (scopes.includes("workspace") ? 2 : 0);
      expect(visited).toBeLessThanOrEqual(bound);
      expect(visited).toBeGreaterThanOrEqual(expected.length);
      expect(plans.join("\n")).toMatch(/SEARCH omega_memory USING INDEX omega_memory_scope_idx \(scope=\?\)/);
      expect(plans.join("\n")).not.toContain("omega_memory_kind_idx");
      expect(plans.join("\n")).not.toMatch(/SCAN omega_memory/);
      if (scopes.includes("workspace")) {
        expect(plans.join("\n")).toMatch(/SEARCH omega_memory USING INDEX omega_memory_workspace_idx \(workspace_id=\?\)/);
      }
    } finally {
      vi.restoreAllMocks();
      store.close();
    }
  });
});
