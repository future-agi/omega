import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyStudioRetention } from "./retention.js";
import type { SqliteConnection } from "./sqlite.js";

const NOW = new Date("2026-11-02T00:00:00.000Z");
const OLD = "2026-09-01T00:00:00.000Z";
const TABLES = ["studio_runs", "omega_workflow_runs", "studio_run_events", "studio_run_links", "studio_idempotency"] as const;
type Source = "studio_runs" | "omega_workflow_runs";
type Phase = "census" | "batch";
type Row = Record<string, unknown>;

function fixture(source: Source): SqliteConnection {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE studio_runs (id TEXT PRIMARY KEY, status TEXT, updated_at TEXT, workflow_json TEXT);
    CREATE TABLE omega_workflow_runs (id TEXT PRIMARY KEY, status TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE studio_run_events (run_id TEXT, kind TEXT, event_json TEXT);
    CREATE TABLE studio_run_links (run_id TEXT, thread_id TEXT, created_at TEXT);
    CREATE TABLE studio_idempotency (resource_id TEXT, key TEXT);
  `);
  for (const id of ["control", "target"]) {
    if (id === "control" || source === "studio_runs") {
      db.prepare("INSERT INTO studio_runs VALUES (?, 'succeeded', ?, '{}')").run(id, OLD);
    }
    db.prepare("INSERT INTO omega_workflow_runs VALUES (?, 'succeeded', ?, '{}')").run(id, OLD);
    db.prepare("INSERT INTO studio_run_events VALUES (?, 'workflow.started', '{}')").run(id);
    db.prepare("INSERT INTO studio_run_links VALUES (?, ?, ?)").run(id, `thread-${id}`, OLD);
    db.prepare("INSERT INTO studio_idempotency VALUES (?, 'request')").run(id);
  }
  return db;
}

const rows = (db: SqliteConnection) => TABLES.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
const targetRows = (db: SqliteConnection) => rows(db).map((table) => table.filter((row) =>
  row.id === "target" || row.run_id === "target" || row.resource_id === "target"));

function instrument(db: SqliteConnection, source: Source, phase: Phase, alter: (row: Row) => unknown) {
  let reads = 0;
  const query = phase === "census" ? `SELECT id, status, updated_at FROM ${source}`
    : `SELECT status, updated_at FROM ${source} WHERE id = ?`;
  const replace = (row: Row): Row => { reads++; return alter(row) as Row; };
  const connection: SqliteConnection = {
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    prepare: (sql) => {
      const statement = db.prepare(sql);
      if (sql !== query) return statement;
      return {
        run: (...params) => statement.run(...params),
        all: (...params) => statement.all(...params).map((row) => row.id === "target" ? replace(row) : row),
        get: (...params) => {
          const row = statement.get(...params);
          return row !== undefined && params[0] === "target" ? replace(row) : row;
        }
      };
    }
  };
  return { connection, reads: () => reads };
}

const malformed: readonly { readonly name: string; readonly alter: (row: Row, touched: () => void) => unknown }[] = [
  { name: "prototype status", alter: (row) => {
    const copy = { ...row };
    delete copy.status;
    return Object.assign(Object.create({ status: "succeeded" }), copy);
  } },
  { name: "prototype row", alter: (row) => Object.create(row) },
  { name: "missing status", alter: (row) => { const copy = { ...row }; delete copy.status; return copy; } },
  { name: "undefined status", alter: (row) => ({ ...row, status: undefined }) },
  { name: "null status", alter: (row) => ({ ...row, status: null }) },
  { name: "empty status", alter: (row) => ({ ...row, status: "" }) },
  { name: "status getter", alter: (row, touched) => Object.defineProperty({ ...row }, "status", {
    get: () => { touched(); return "succeeded"; }
  }) },
  { name: "status coercion", alter: (row, touched) => ({ ...row, status: { toString: () => { touched(); return "succeeded"; } } }) },
  { name: "timestamp getter", alter: (row, touched) => Object.defineProperty({ ...row }, "updated_at", {
    get: () => { touched(); return OLD; }
  }) },
  { name: "timestamp coercion", alter: (row, touched) => ({ ...row, updated_at: { toString: () => { touched(); return OLD; } } }) },
  { name: "invalid timestamp", alter: (row) => ({ ...row, updated_at: "not-a-date" }) },
  { name: "array row", alter: (row) => Object.assign([], row) },
  { name: "null row", alter: () => null },
  { name: "proxy row", alter: (row, touched) => new Proxy(row, {
    get: (target, key) => { touched(); return Reflect.get(target, key); },
    getOwnPropertyDescriptor: (target, key) => { touched(); return Reflect.getOwnPropertyDescriptor(target, key); },
    getPrototypeOf: (target) => { touched(); return Reflect.getPrototypeOf(target); }
  }) }
];

for (const source of ["studio_runs", "omega_workflow_runs"] as const) {
  for (const phase of ["census", "batch"] as const) {
    describe(`${source} ${phase} lifecycle rows`, () => {
      it.each(malformed)("keeps the complete run for $name without evaluating it", ({ alter }) => {
        const db = fixture(source);
        let touched = 0;
        try {
          const before = targetRows(db);
          const probe = instrument(db, source, phase, (row) => alter(row, () => { touched++; }));
          const report = applyStudioRetention(probe.connection, { ownsCoreRecords: true, now: NOW });
          expect(probe.reads()).toBeGreaterThan(0);
          expect(touched).toBe(0);
          expect(report.deletedRunIds).not.toContain("target");
          expect(targetRows(db)).toEqual(before);
        } finally { db.close(); }
      });

      it.each(["native", "plain", "non-enumerable"] as const)("still deletes complete runs with %s own data fields", (kind) => {
        const db = fixture(source);
        try {
          const probe = instrument(db, source, phase, (row) => {
            if (kind === "native") return row;
            if (kind === "plain") return { ...row };
            const copy = Object.create(null) as Row;
            for (const [key, value] of Object.entries(row)) Object.defineProperty(copy, key, { value });
            return copy;
          });
          const report = applyStudioRetention(probe.connection, { ownsCoreRecords: true, now: NOW });
          expect(probe.reads()).toBeGreaterThan(0);
          expect(report.deletedRunIds).toEqual(["control", "target"]);
          expect(rows(db)).toEqual(TABLES.map(() => []));
        } finally { db.close(); }
      });

      it.each([false, true])("ignores Object.prototype.status and preserves an own running status=%s", (ownRunning) => {
        const db = fixture(source);
        const previous = Object.getOwnPropertyDescriptor(Object.prototype, "status");
        try {
          const before = targetRows(db);
          let touched = 0;
          const probe = instrument(db, source, phase, (row) => {
            const copy = { ...row };
            if (ownRunning) copy.status = "running";
            else delete copy.status;
            return copy;
          });
          let report;
          try {
            Object.defineProperty(Object.prototype, "status", { configurable: true, get: () => { touched++; return "succeeded"; } });
            report = applyStudioRetention(probe.connection, { ownsCoreRecords: true, now: NOW });
          } finally {
            if (previous === undefined) Reflect.deleteProperty(Object.prototype, "status");
            else Object.defineProperty(Object.prototype, "status", previous);
          }
          expect(probe.reads()).toBeGreaterThan(0);
          expect(touched).toBe(0);
          expect(report.deletedRunIds).not.toContain("target");
          if (ownRunning) expect(report.deletedRunIds).toEqual(["control"]);
          expect(targetRows(db)).toEqual(before);
        } finally { db.close(); }
      });
    });
  }

  it(`${source} census does not evaluate an id accessor`, () => {
    const db = fixture(source);
    let touched = 0;
    try {
      const before = rows(db);
      const probe = instrument(db, source, "census", (row) => Object.defineProperty({ ...row }, "id", {
        get: () => { touched++; return "target"; }
      }));
      const report = applyStudioRetention(probe.connection, { ownsCoreRecords: true, now: NOW });
      expect(probe.reads()).toBeGreaterThan(0);
      expect(touched).toBe(0);
      expect(report.deletedRunIds).toEqual([]);
      expect(rows(db)).toEqual(before);
    } finally { db.close(); }
  });
}
