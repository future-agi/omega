import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { StudioDevStore } from "../store/dev-store.js";
import type { SqliteConnection } from "../store/sqlite.js";
import { studioRunFeedback } from "./feedback-store.js";

it("reads only selected score inputs across chunks without returning feedback documents from SQLite", () => {
  const db = new DatabaseSync(":memory:");
  const marker = "unused correction payload";
  const sqlite: SqliteConnection = {
    close: () => db.close(), exec: (sql) => db.exec(sql),
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        run: (...args) => stmt.run(...args), get: (...args) => stmt.get(...args),
        all(...args) {
          const rows = stmt.all(...args);
          expect(rows.some((row) => JSON.stringify(row).includes(marker))).toBe(false);
          return rows;
        }
      };
    }
  };
  try {
    db.exec("CREATE TABLE studio_runs(id TEXT PRIMARY KEY); INSERT INTO studio_runs VALUES ('a'), ('b'), ('outside')");
    const feedback = studioRunFeedback({ sqlite } as StudioDevStore);
    const samples = [true, false, 1, 0, -2.25, 2 ** 60, Number.MAX_VALUE, Number.MIN_VALUE, null] as const;
    for (const runId of ["a", "b", "outside"]) {
      samples.forEach((score, i) => feedback.save({
        id: `${runId}-${i}`, protocol: "studio-run-feedback/1", runId, score, key: `k${i}`, correction: marker,
        value: null, comment: null, source: "api", actor: "tester", createdAt: "2026-11-19T00:00:00Z"
      }));
    }
    const result = feedback.scoresFor(["a", ...Array.from({ length: 500 }, (_, i) => `missing-${i}`), "b"]);
    expect([...result.keys()].sort()).toEqual(["a", "b"]);
    for (const items of result.values()) {
      expect(items.sort((a, b) => a.key.localeCompare(b.key))).toEqual(samples.flatMap((score, i) => score === null ? [] : [{ key: `k${i}`, score }]));
    }
  } finally { db.close(); }
});
