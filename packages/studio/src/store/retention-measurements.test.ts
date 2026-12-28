import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyStudioRetention, DEFAULT_STUDIO_RETENTION, scheduleStudioRetention } from "./retention.js";
import type { SqliteConnection } from "./sqlite.js";

const files = vi.hoisted(() => ({ stat: vi.fn<(file: string) => { size: number }>() }));
vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(), statSync: files.stat
}));
afterEach(() => { files.stat.mockReset(); vi.useRealTimers(); });

const NOW = new Date("2026-11-02T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const LOCATION = "/synthetic-retention/studio.sqlite";
const TABLES = ["studio_runs", "omega_workflow_runs", "studio_run_events", "studio_run_links", "studio_idempotency"] as const;
const PRAGMAS = ["page_count", "freelist_count", "page_size"] as const;
type Pragma = typeof PRAGMAS[number];
type Phase = "before-delete" | "after-delete" | "after-commit";

// Only private in-memory SQLite and synthetic stat results are used; never open the named file location.
function fixture(): SqliteConnection {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA auto_vacuum = INCREMENTAL;
    CREATE TABLE studio_runs (id TEXT PRIMARY KEY, status TEXT, updated_at TEXT, workflow_json TEXT);
    CREATE TABLE omega_workflow_runs (id TEXT PRIMARY KEY, status TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE studio_run_events (run_id TEXT, kind TEXT, event_json TEXT);
    CREATE TABLE studio_run_links (run_id TEXT, thread_id TEXT, created_at TEXT);
    CREATE TABLE studio_idempotency (resource_id TEXT, key TEXT);
  `);
  for (const id of ["old-a", "old-b"]) {
    db.prepare("INSERT INTO studio_runs VALUES (?, 'succeeded', '2026-09-01T00:00:00.000Z', '{}')").run(id);
    db.prepare("INSERT INTO omega_workflow_runs VALUES (?, 'succeeded', '2026-09-01T00:00:00.000Z', '{}')").run(id);
    db.prepare("INSERT INTO studio_run_events VALUES (?, 'workflow.started', '{}')").run(id);
    db.prepare("INSERT INTO studio_run_links VALUES (?, ?, ?)").run(id, `thread-${id}`, "2026-09-01T00:00:00.000Z");
    db.prepare("INSERT INTO studio_idempotency VALUES (?, 'request')").run(id);
  }
  return db;
}

const rowCount = (db: SqliteConnection) => Number(db.prepare("SELECT COUNT(*) AS n FROM studio_runs").get()?.n);
const rows = (db: SqliteConnection) => TABLES.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

function instrument(db: SqliteConnection, hooks: {
  readonly measure?: (phase: Phase, pragma: Pragma) => number | undefined;
  readonly exec?: (sql: string) => void;
} = {}) {
  const initialCount = rowCount(db);
  const events: string[] = [];
  let committed = false;
  const connection: SqliteConnection = {
    exec: (sql) => {
      events.push(sql);
      hooks.exec?.(sql);
      db.exec(sql);
      // Arm post-commit faults only after the underlying COMMIT succeeds, never while deleting or measuring bytesAfter.
      if (sql === "COMMIT;") committed = true;
    },
    close: () => db.close(),
    prepare: (sql) => {
      const statement = db.prepare(sql);
      const pragma = PRAGMAS.find((name) => sql === `PRAGMA ${name}`);
      if (pragma === undefined) return statement;
      return {
        run: (...params) => statement.run(...params),
        all: (...params) => statement.all(...params),
        get: (...params) => {
          const phase: Phase = committed ? "after-commit" : rowCount(db) < initialCount ? "after-delete" : "before-delete";
          events.push(`${phase}:${pragma}`);
          const value = hooks.measure?.(phase, pragma);
          return value === undefined ? statement.get(...params) : { [pragma]: value };
        }
      };
    }
  };
  return { connection, events };
}

function thrownBy(action: () => unknown): unknown {
  try { action(); } catch (error) { return error; }
  throw new Error("Expected an injected failure");
}

const options = { ownsCoreRecords: true, now: NOW };

describe("A6/A7: measurements straddle deletions, COMMIT and reclamation", () => {
  it.each([
    { bytesAfter: 600, liveBytes: 100, overBudget: true },
    { bytesAfter: 100, liveBytes: 600, overBudget: false }
  ])("uses transaction bytesAfter=$bytesAfter for budget, not post-reclamation liveBytes=$liveBytes", (expected) => {
    const db = fixture();
    try {
      const probe = instrument(db, { measure: (phase, pragma) => {
        const live = phase === "before-delete" ? 1000 : phase === "after-delete" ? expected.bytesAfter : expected.liveBytes;
        const free = phase === "after-commit" ? 3 : 2;
        return { page_count: live / 100 + free, freelist_count: free, page_size: 100 }[pragma];
      } });
      const report = applyStudioRetention(probe.connection, { ...options, policy: { ...DEFAULT_STUDIO_RETENTION, maxBytes: 500 } });
      expect(report).toMatchObject({
        applied: true, deletedRunIds: ["old-a", "old-b"], bytesBefore: 1000,
        bytesAfter: expected.bytesAfter, liveBytes: expected.liveBytes, overBudget: expected.overBudget, reclaimableBytes: 300
      });
      expect(probe.events.filter((event) => event.endsWith(":page_count")))
        .toEqual(["before-delete:page_count", "after-delete:page_count", "after-commit:page_count"]);
      const commit = probe.events.indexOf("COMMIT;");
      const checkpoint = probe.events.indexOf("PRAGMA wal_checkpoint(TRUNCATE);");
      expect(probe.events.indexOf("after-delete:page_size")).toBeLessThan(commit);
      expect(probe.events.indexOf("PRAGMA incremental_vacuum;")).toBeGreaterThan(commit);
      expect(checkpoint).toBeGreaterThan(commit);
      expect(probe.events.indexOf("after-commit:page_count")).toBeGreaterThan(checkpoint);
      expect(rows(db)).toEqual(TABLES.map(() => []));
      expect(files.stat).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  for (const phase of ["before-delete", "after-delete", "after-commit"] as const) {
    it.each(PRAGMAS)(`${phase} %s failure preserves error identity and the transaction outcome`, (pragma) => {
      const db = fixture();
      try {
        const before = rows(db);
        const failure = new Error("disk I/O error");
        let countAtFailure: number | undefined;
        const probe = instrument(db, { measure: (at, name) => {
          if (at === phase && name === pragma) {
            countAtFailure = rowCount(db);
            throw failure;
          }
          return undefined;
        } });
        expect(thrownBy(() => applyStudioRetention(probe.connection, options))).toBe(failure);
        expect(countAtFailure).toBe(phase === "before-delete" ? 2 : 0);
        if (phase === "after-commit") {
          expect(rows(db)).toEqual(TABLES.map(() => []));
          expect(probe.events).not.toContain("ROLLBACK;");
          const commit = probe.events.indexOf("COMMIT;");
          const checkpoint = probe.events.indexOf("PRAGMA wal_checkpoint(TRUNCATE);");
          expect(commit).toBeGreaterThan(probe.events.indexOf("after-delete:page_size"));
          expect(checkpoint).toBeGreaterThan(commit);
          expect(probe.events.indexOf(`after-commit:${pragma}`)).toBeGreaterThan(checkpoint);
        } else {
          expect(rows(db)).toEqual(before);
          expect(probe.events).toContain("ROLLBACK;");
          expect(probe.events).not.toContain("COMMIT;");
          expect(probe.events).not.toContain("PRAGMA wal_checkpoint(TRUNCATE);");
        }
        expect(files.stat).not.toHaveBeenCalled();
      } finally { db.close(); }
    });
  }

  it("best-effort vacuum and checkpoint failures do not turn committed deletions into a failed pass", () => {
    const db = fixture();
    try {
      const probe = instrument(db, { exec: (sql) => {
        if (sql === "PRAGMA incremental_vacuum;" || sql === "PRAGMA wal_checkpoint(TRUNCATE);") throw new Error("database is locked");
      } });
      const report = applyStudioRetention(probe.connection, options);
      expect(report.deletedRunIds).toEqual(["old-a", "old-b"]);
      expect(rows(db)).toEqual(TABLES.map(() => []));
      expect(probe.events).toContain("PRAGMA incremental_vacuum;");
      expect(probe.events).toContain("PRAGMA wal_checkpoint(TRUNCATE);");
      expect(probe.events).toContain("after-commit:page_size");
      expect(probe.events).not.toContain("ROLLBACK;");
    } finally { db.close(); }
  });

  it("without core ownership, reports unmeasured zeros without database or file access", () => {
    const inaccessible = vi.fn(() => { throw new Error("Must not access storage"); });
    const db: SqliteConnection = { prepare: inaccessible, exec: inaccessible, close: inaccessible };
    expect(applyStudioRetention(db, { ownsCoreRecords: false, now: NOW, location: LOCATION })).toEqual({
      at: NOW.toISOString(), applied: false, deletedRunIds: [], skippedRunIds: [], graceKeptRunIds: [],
      overBudget: false, remaining: 0, bytesBefore: 0, bytesAfter: 0, liveBytes: 0, fileBytes: 0, reclaimableBytes: 0
    });
    expect(inaccessible).not.toHaveBeenCalled();
    expect(files.stat).not.toHaveBeenCalled();
  });
});

describe("A8: unreadable file sizes contribute zero, not a measured empty file", () => {
  for (const code of ["EACCES", "EIO"] as const) {
    it.each(["database", "wal", "both"] as const)(`${code} for %s is caught separately from readable file sizes`, (unreadable) => {
      const db = fixture();
      try {
        const probe = instrument(db);
        const failure = Object.assign(new Error(`synthetic ${code}`), { code });
        const faults: unknown[] = [];
        files.stat.mockImplementation((file) => {
          expect(probe.events).toContain("COMMIT;");
          expect(probe.events.at(-1)).toBe("after-commit:page_size");
          if (unreadable === "both" || file === (unreadable === "database" ? LOCATION : `${LOCATION}-wal`)) {
            faults.push(failure);
            throw failure;
          }
          return { size: file === LOCATION ? 1234 : 66 };
        });
        const report = applyStudioRetention(probe.connection, { ...options, location: LOCATION });
        expect(report.fileBytes).toBe(unreadable === "both" ? 0 : unreadable === "database" ? 66 : 1234);
        expect(report.deletedRunIds).toEqual(["old-a", "old-b"]);
        expect(rows(db)).toEqual(TABLES.map(() => []));
        expect(files.stat.mock.calls).toEqual([[LOCATION], [`${LOCATION}-wal`]]);
        expect(faults).toHaveLength(unreadable === "both" ? 2 : 1);
        for (const error of faults) expect(error).toBe(failure);
      } finally { db.close(); }
    });
  }

  it.each([undefined, ":memory:"])("location %s skips stat entirely", (location) => {
    const db = fixture();
    try {
      const report = applyStudioRetention(db, { ...options, ...(location === undefined ? {} : { location }) });
      expect(report.fileBytes).toBe(0);
      expect(files.stat).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});

describe("S1: post-commit failures still notify and retry", () => {
  it.each(["periodic", "continuation"] as const)("%s failure sends the original error and retries hourly even if the listener throws", async (kind) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const db = fixture();
    const failure = new Error("disk I/O error");
    const failures: unknown[] = [];
    let calls = 0;
    let failedEvents: string[] = [];
    let scheduled: ReturnType<typeof scheduleStudioRetention> | undefined;
    try {
      scheduled = scheduleStudioRetention({ applyRetention: () => {
        calls++;
        if (calls === 1) {
          const policy = kind === "continuation" ? { ...DEFAULT_STUDIO_RETENTION, maxDeletes: 1 }
            : { ...DEFAULT_STUDIO_RETENTION, maxAgeMs: 365 * DAY, graceMs: 365 * DAY };
          return applyStudioRetention(db, { ...options, policy });
        }
        if (calls === 2) {
          const probe = instrument(db, { measure: (phase, pragma) => {
            if (phase === "after-commit" && pragma === "page_count") throw failure;
            return undefined;
          } });
          failedEvents = probe.events;
          return applyStudioRetention(probe.connection, options);
        }
        return applyStudioRetention(db, options);
      } }, undefined, { onFailure: (error) => {
        failures.push(error);
        throw new Error("listener failure");
      } });
      expect(calls).toBe(1);
      expect(scheduled.first.deletedRunIds).toHaveLength(kind === "continuation" ? 1 : 0);
      if (kind === "periodic") {
        vi.advanceTimersByTime(3_600_000 - 1);
        expect(calls).toBe(1);
        vi.advanceTimersByTime(1);
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(calls).toBe(2);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBe(failure);
      expect(failedEvents.indexOf("after-commit:page_count")).toBeGreaterThan(failedEvents.indexOf("COMMIT;"));
      expect(failedEvents).not.toContain("ROLLBACK;");
      expect(rows(db)).toEqual(TABLES.map(() => []));
      vi.advanceTimersByTime(3_600_000 - 1);
      expect(calls).toBe(2);
      vi.advanceTimersByTime(1);
      expect(calls).toBe(3);
      expect(failures).toHaveLength(1);
      scheduled.stop();
      vi.advanceTimersByTime(3_600_000);
      expect(calls).toBe(3);
    } finally { scheduled?.stop(); db.close(); }
  });
});
