// What a retention pass reports and promises, pinned for the words site claims gate STUDIOW1 approved for retention.ts and
// sqlite.ts (site-claims-gate-studiow1-1101, rows A1-A12): the maxDeletes range and its error (A1, A10), what the scheduled
// loop does with a pass that deleted nothing, a stop and a failure (A2, A11), what an unapplied pass reports (A3-A9),
// what `remaining` counts (A4), which measure the budget is compared with (A7) and what the file size counts (A8).
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioDevStore } from "./dev-store.js";
import { applyStudioRetention, DEFAULT_STUDIO_RETENTION, scheduleStudioRetention, type StudioRetentionReport } from "./retention.js";
import { sqliteTransaction, type SqliteConnection } from "./sqlite.js";

const DAY = 24 * 60 * 60 * 1000;
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const REPORT: StudioRetentionReport = {
  at: "t", applied: true, deletedRunIds: [], skippedRunIds: [], graceKeptRunIds: [], overBudget: false, remaining: 0,
  bytesBefore: 0, bytesAfter: 0, liveBytes: 0, fileBytes: 0, reclaimableBytes: 0
};

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-retention-report-"));
  dirs.push(dir);
  return dir;
}

/** A fresh store file. `legacy` makes it the way an existing store was made: a table before Studio opens it, so not incremental. */
async function freshStore(options: { readonly legacy?: boolean } = {}) {
  const location = path.join(await tempDir(), "studio.sqlite");
  if (options.legacy === true) {
    const raw = new DatabaseSync(location);
    raw.exec("PRAGMA journal_mode = WAL; CREATE TABLE legacy_marker (id TEXT);");
    raw.close();
  }
  return { location, store: await StudioDevStore.open({ location }) };
}

/** Writes `count` succeeded runs that ended `endedAgoMs` ago; `omegaAgent` marks them as Omega Agents history. */
function addEndedRuns(store: StudioDevStore, prefix: string, count: number, endedAgoMs: number, options: { readonly omegaAgent?: boolean; readonly payloadBytes?: number } = {}): string[] {
  const at = new Date(Date.now() - endedAgoMs).toISOString();
  const workflow = options.omegaAgent === true ? { ...echo, metadata: { studioAdapter: "omega-agent" } } : echo;
  const insert = store.sqlite.prepare(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at,
    workflow_json, input_json, steps_json, checkpoints_json) VALUES (?, 'echo', 'succeeded', 1, 't', ?, ?, ?, ?, ?, '[]', '[]')`);
  const ids = Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(3, "0")}`);
  sqliteTransaction(store.sqlite, () => {
    for (const id of ids) insert.run(id, at, at, at, JSON.stringify(workflow), JSON.stringify({ input: "x".repeat(options.payloadBytes ?? 64) }));
  });
  return ids;
}

const runCount = (db: SqliteConnection) => Number(db.prepare("SELECT COUNT(*) AS n FROM studio_runs").get()?.n);
/** Lets the event loop turn until `condition` holds (or `turns` turns have passed). */
async function until(condition: () => boolean, turns = 2_000): Promise<void> {
  for (let turn = 0; turn < turns && !condition(); turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("A1/A10: maxDeletes is a safe integer from 1 through Number.MAX_SAFE_INTEGER", () => {
  it("refuses 0, negatives, fractions, NaN, Infinity and unsafe integers with the exact actionable error", async () => {
    const { store } = await freshStore();
    try {
      for (const bad of [0, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 2 ** 60]) {
        const pass = () => applyStudioRetention(store.sqlite, { ownsCoreRecords: true, now: new Date(), policy: { ...DEFAULT_STUDIO_RETENTION, maxDeletes: bad } });
        expect(pass, String(bad)).toThrow(RangeError);
        expect(pass, String(bad)).toThrow(`Set maxDeletes to a safe integer from 1 through Number.MAX_SAFE_INTEGER; got ${String(bad)}`);
      }
    } finally { store.close(); }
  });

  it("accepts both endpoints, 1 and Number.MAX_SAFE_INTEGER", async () => {
    const { store } = await freshStore();
    try {
      const ids = addEndedRuns(store, "old", 3, 40 * DAY);
      const one = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxDeletes: 1 });
      expect(one.deletedRunIds).toEqual([ids[0]]);
      expect(one.remaining).toBe(2);
      const most = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxDeletes: Number.MAX_SAFE_INTEGER });
      expect(most.deletedRunIds).toEqual(ids.slice(1));
      expect(most.remaining).toBe(0);
    } finally { store.close(); }
  });
});

describe("A2/A11: the scheduled loop", () => {
  it("A2: a pass that deleted nothing ends the loop although runs remain; the next interval tries once more", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let calls = 0;
      const scheduled = scheduleStudioRetention({ applyRetention: () => { calls++; return { ...REPORT, remaining: 7 }; } }, 1000);
      await until(() => false, 50);
      expect(calls).toBe(1);
      expect(scheduled.first.remaining).toBe(7);
      vi.advanceTimersByTime(1000);
      await until(() => false, 50);
      expect(calls).toBe(2);
      scheduled.stop();
      vi.advanceTimersByTime(5000);
      expect(calls).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("A11: the first pass completes before the scheduler returns, and its failure is thrown to the caller, not to onFailure", () => {
    let calls = 0;
    const failures: unknown[] = [];
    const scheduled = scheduleStudioRetention({ applyRetention: () => { calls++; return { ...REPORT, deletedRunIds: ["run"], remaining: 0 }; } }, 1000);
    expect(calls).toBe(1);
    expect(scheduled.first.deletedRunIds).toEqual(["run"]);
    scheduled.stop();
    expect(() => scheduleStudioRetention({ applyRetention: () => { throw new Error("database is locked"); } }, 1000,
      { onFailure: (error) => failures.push(error) })).toThrow("database is locked");
    expect(failures).toEqual([]);
  });

  it("A11: a failure after COMMIT does not undo that pass's deletions", async () => {
    const { store } = await freshStore();
    try {
      addEndedRuns(store, "old", 3, 40 * DAY);
      const db = store.sqlite;
      let committed = false;
      // Fails the page count the report reads once the pass's transaction committed.
      const failing: SqliteConnection = {
        exec: (sql) => { db.exec(sql); if (sql.startsWith("COMMIT")) committed = true; },
        close: () => db.close(),
        prepare: (sql) => {
          if (committed && sql === "PRAGMA page_count") throw new Error("disk I/O error");
          return db.prepare(sql);
        }
      };
      expect(() => applyStudioRetention(failing, { ownsCoreRecords: true, now: new Date() })).toThrow("disk I/O error");
      expect(committed).toBe(true);
      expect(runCount(db)).toBe(0);
    } finally { store.close(); }
  });
});

describe("A3-A9: an unapplied pass measures nothing", () => {
  it("core's records outside the store: applied false, overBudget false and every measure 0, even past the budget", async () => {
    const { location, store } = await freshStore();
    try {
      addEndedRuns(store, "old", 5, 40 * DAY, { payloadBytes: 8_000 });
      const report = applyStudioRetention(store.sqlite, {
        ownsCoreRecords: false, now: new Date(), location, policy: { ...DEFAULT_STUDIO_RETENTION, maxAgeMs: 0, maxBytes: 1 }
      });
      expect(report).toMatchObject({
        applied: false, deletedRunIds: [], overBudget: false, remaining: 0,
        bytesBefore: 0, bytesAfter: 0, liveBytes: 0, fileBytes: 0, reclaimableBytes: 0
      });
      expect(runCount(store.sqlite)).toBe(5);
      // An applied pass on the same store measures it: 0 above was not a measured empty store.
      const measured = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxAgeMs: 365 * DAY });
      expect(measured.applied).toBe(true);
      expect(measured.bytesBefore).toBeGreaterThan(0);
      expect(measured.liveBytes).toBeGreaterThan(0);
      expect(measured.fileBytes).toBeGreaterThan(0);
    } finally { store.close(); }
  });
});

describe("A4: what remaining counts", () => {
  it("unprocessed aged runs; never a protected Omega Agents run or a run within its grace period", async () => {
    const { store } = await freshStore();
    try {
      const aged = addEndedRuns(store, "aged", 3, 40 * DAY);
      const protectedRuns = addEndedRuns(store, "agent", 2, 40 * DAY, { omegaAgent: true });
      const recent = addEndedRuns(store, "recent", 2, 60 * 60 * 1000);
      const report = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxAgeMs: 30 * 60 * 1000, maxDeletes: 1 });
      expect(report.deletedRunIds).toEqual([aged[0]]);
      expect(report.remaining).toBe(2);
      expect([...report.skippedRunIds].sort()).toEqual(protectedRuns);
      expect([...report.graceKeptRunIds].sort()).toEqual(recent);
    } finally { store.close(); }
  });

  it("over the budget, size candidates past the grace period are counted whole: an upper bound on what still goes", async () => {
    const { store } = await freshStore();
    try {
      const old = addEndedRuns(store, "old", 4, 2 * DAY, { payloadBytes: 4_000 });
      addEndedRuns(store, "recent", 1, 60 * 60 * 1000, { payloadBytes: 4_000 });
      const report = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxAgeMs: 365 * DAY, maxBytes: 1, maxDeletes: 1 });
      expect(report.deletedRunIds).toEqual([old[0]]);
      expect(report.overBudget).toBe(true);
      // The three other old runs, whether or not deleting fewer would meet the budget; never the run within its grace period.
      expect(report.remaining).toBe(3);
      // Within the budget, no size candidate is due.
      const within = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxAgeMs: 365 * DAY, maxDeletes: 1 });
      expect(within).toMatchObject({ deletedRunIds: [], overBudget: false, remaining: 0 });
    } finally { store.close(); }
  });
});

describe("A7: the budget is compared with bytesAfter", () => {
  it("overBudget is bytesAfter > maxBytes, at, just under and just over the measure", async () => {
    const { store } = await freshStore({ legacy: true });
    try {
      addEndedRuns(store, "recent", 3, 2 * DAY, { payloadBytes: 8_000 });
      const keep = { ...DEFAULT_STUDIO_RETENTION, maxAgeMs: 365 * DAY, graceMs: 365 * DAY };
      const probe = store.applyRetention(keep);
      expect(probe.deletedRunIds).toEqual([]);
      // Every run is within its grace period, so nothing is deleted and bytesAfter stays the probe's.
      for (const [maxBytes, over] of [[probe.bytesAfter, false], [probe.bytesAfter - 1, true], [probe.bytesAfter + 1, false]] as const) {
        const report = store.applyRetention({ ...keep, maxBytes });
        expect(report.deletedRunIds).toEqual([]);
        expect(report.bytesAfter).toBe(probe.bytesAfter);
        expect(report.overBudget, String(maxBytes)).toBe(over);
      }
    } finally { store.close(); }
  });
});

describe("A8: fileBytes is the database file plus its -wal file", () => {
  it("0 for an omitted location and for :memory:; a missing -wal file or a missing database file counts 0", async () => {
    const { store } = await freshStore();
    try {
      const pass = (location: string | undefined) =>
        applyStudioRetention(store.sqlite, { ownsCoreRecords: true, now: new Date(), ...(location === undefined ? {} : { location }) }).fileBytes;
      expect(pass(undefined)).toBe(0);
      expect(pass(":memory:")).toBe(0);
      const dir = await tempDir();
      const alone = path.join(dir, "alone.sqlite");
      writeFileSync(alone, Buffer.alloc(1234));
      expect(pass(alone)).toBe(1234);
      writeFileSync(`${alone}-wal`, Buffer.alloc(66));
      expect(pass(alone)).toBe(1300);
      expect(pass(path.join(dir, "missing.sqlite"))).toBe(0);
    } finally { store.close(); }
  });
});
