// Retention on the real SQLite dev store, with time injected through the store's clock option. Runs are made
// by the real runner over the real routes (workflows without agents: no model); interrupted and running rows
// are written the way an attempt writes them. Nothing that still has work or a decision ahead is deleted.
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { recoverInterruptedRuns } from "../runs/interrupted-recovery.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "./dev-store.js";
import {
  applyStudioRetention, DEFAULT_RETENTION_GRACE_MS, DEFAULT_STUDIO_RETENTION, scheduleStudioRetention, type StudioRetentionReport
} from "./retention.js";
import { sqliteTransaction, type SqliteConnection } from "./sqlite.js";

const DAY = 24 * 60 * 60 * 1000;
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const parking: AgentWorkflow = {
  id: "parking", name: "Parking", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "reply", kind: "wait", config: { resumeKey: "answer" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
};
const entry = (id: string, workflow: AgentWorkflow) => ({
  id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" }, body: { workflow, agents: [], tools: [], fixture: { workflow } }
});

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

/** Makes one run of each kind in a fresh store file and closes everything; returns the file and the run ids. */
async function seed() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-retention-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const devStore = await StudioDevStore.open({ location });
  const project: StudioProject = {
    name: "retention", root: dir, source: "manifest", secretValues: [], entries: [entry("echo", echo), entry("parking", parking)]
  };
  const server = await startStudioServer({ project, devStore });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "echo" });
  const finished = await client.runOnThread(thread.id, { input: "done" });
  const cancelled = await client.run({ entry: "echo", input: 1, breakpoints: { before: ["final"] } });
  await client.cancel(cancelled.id);
  const waiting = await client.run({ entry: "parking", input: "waits" });
  const paused = await client.run({ entry: "echo", input: 2, breakpoints: { before: ["final"] } });
  await server.close();
  const base = {
    workflowId: "echo", traceId: "t", executionId: "x", createdAt: finished.createdAt, startedAt: finished.startedAt,
    workflow: echo, input: { input: 0 }, steps: [], checkpoints: []
  };
  devStore.index.start({ ...base, id: "run-interrupted" }, { pid: 0, server: "gone", attempt: "a1" });
  await recoverInterruptedRuns(devStore.runStore.index);
  devStore.index.start({ ...base, id: "run-running" }, { pid: process.pid, server: "live", attempt: "a2" });
  devStore.close();
  expect([finished.status, waiting.status, paused.status]).toEqual(["succeeded", "waiting", "paused"]);
  return { location, finished: finished.id, cancelled: cancelled.id, waiting: waiting.id, paused: paused.id, thread: thread.id };
}

async function reopenAt(location: string, offsetMs: number) {
  const store = await StudioDevStore.open({ location, clock: () => new Date(Date.now() + offsetMs) });
  return store;
}

describe("Studio dev store retention (injected clock, no model)", () => {
  it("removes an aged finished run whole and keeps aged waiting, paused, interrupted and running runs", async () => {
    const runs = await seed();
    const recent = await reopenAt(runs.location, 10 * DAY);
    expect(recent.applyRetention().deletedRunIds).toEqual([]);
    recent.close();
    const store = await reopenAt(runs.location, 31 * DAY);
    try {
      const report = store.applyRetention();
      expect(report.applied).toBe(true);
      expect([...report.deletedRunIds].sort()).toEqual([runs.cancelled, runs.finished].sort());
      expect(await store.runs.get(runs.finished)).toBeUndefined();
      expect(store.index.get(runs.finished)).toBeUndefined();
      expect(store.events.count(runs.finished)).toBe(0);
      expect(store.threads.linkOf(runs.finished)).toBeUndefined();
      expect(store.threads.runsOf(runs.thread)).toEqual([]);
      expect(store.threads.get(runs.thread)).toBeDefined();
      for (const kept of [runs.waiting, runs.paused, "run-interrupted", "run-running"]) expect(store.index.get(kept), kept).toBeDefined();
      expect(store.index.get("run-interrupted")?.status).toBe("interrupted");
      expect((await store.runs.get(runs.waiting))?.status).toBe("waiting");
      // Bytes are the store's live pages (KI-STUDIO-03): two small runs share their pages with kept runs, so the
      // store need not shrink here; the KI-STUDIO-03 tests below delete runs large enough to free whole pages.
      expect(report.bytesAfter).toBeLessThanOrEqual(report.bytesBefore);
    } finally { store.close(); }
  });

  it("over the size cap removes ended runs oldest first and never one with work ahead", async () => {
    const runs = await seed();
    // Two days on: past the grace period that keeps a just-ended run (KI-STUDIO-04, tested below).
    const store = await reopenAt(runs.location, 2 * DAY);
    try {
      const report = store.applyRetention({ maxAgeMs: 365 * DAY, maxBytes: 0 });
      expect([...report.deletedRunIds].sort()).toEqual([runs.cancelled, runs.finished].sort());
      for (const kept of [runs.waiting, runs.paused, "run-interrupted", "run-running"]) expect(store.index.get(kept), kept).toBeDefined();
    } finally { store.close(); }
  });

  it("deletes nothing when core's records live in a store the dev store does not own", async () => {
    const runs = await seed();
    const memory = await StudioDevStore.open({ location: ":memory:" });
    const store = await StudioDevStore.open({ location: runs.location, runs: memory.runs, clock: () => new Date(Date.now() + 90 * DAY) });
    try {
      expect(store.applyRetention()).toMatchObject({ applied: false, deletedRunIds: [] });
      expect(store.index.get(runs.finished)).toBeDefined();
    } finally { store.close(); memory.close(); }
  });
  it("KI-STUDIO-04: the size pass keeps a run that ended within the grace period and says the store is still over its budget", async () => {
    const runs = await seed();
    const fresh = await reopenAt(runs.location, 0);
    try {
      const report = fresh.applyRetention({ maxAgeMs: 365 * DAY, maxBytes: 0 });
      expect(report.deletedRunIds).toEqual([]);
      expect([...report.graceKeptRunIds].sort()).toEqual([runs.cancelled, runs.finished].sort());
      expect(report.overBudget).toBe(true);
      expect(fresh.index.get(runs.finished)?.status).toBe("succeeded");
    } finally { fresh.close(); }
    const later = await reopenAt(runs.location, DAY + 60_000);
    try {
      const report = later.applyRetention({ maxAgeMs: 365 * DAY, maxBytes: 0 });
      expect([...report.deletedRunIds].sort()).toEqual([runs.cancelled, runs.finished].sort());
      expect(report.graceKeptRunIds).toEqual([]);
    } finally { later.close(); }
    expect(DEFAULT_RETENTION_GRACE_MS).toBe(DAY);
  });

  it("KI-STUDIO-05: deleting runs (retention, or a thread delete) removes their policy, live-breakpoint and tool-approval rows", async () => {
    const runs = await seed();
    const store = await reopenAt(runs.location, 40 * DAY);
    try {
      const db = store.sqlite;
      const at = new Date().toISOString();
      const ids = [runs.finished, runs.cancelled, runs.paused, runs.waiting];
      for (const id of ids) {
        db.prepare("INSERT OR REPLACE INTO studio_run_policies (run_id, policy_json, created_at) VALUES (?, ?, ?)").run(id, "{}", at);
        db.prepare("INSERT OR REPLACE INTO studio_run_breakpoints (run_id, breakpoints_json, updated_at) VALUES (?, ?, ?)").run(id, "{}", at);
        db.prepare(`INSERT INTO studio_interrupts (id, run_id, kind, key, status, checkpoint_id, body_json, created_at, updated_at)
          VALUES (?, ?, 'tool', 'k', 'resolved', 'c', '{}', ?, ?)`).run(`j-interrupt-${id}`, id, at, at);
        db.prepare("INSERT INTO studio_interrupt_events (kind, interrupt_id, at, row_json) VALUES ('resolved', ?, ?, '{}')").run(`j-interrupt-${id}`, at);
      }
      const rows = (id: string) => [
        Number(db.prepare("SELECT COUNT(*) AS n FROM studio_run_policies WHERE run_id = ?").get(id)?.n),
        Number(db.prepare("SELECT COUNT(*) AS n FROM studio_run_breakpoints WHERE run_id = ?").get(id)?.n),
        Number(db.prepare("SELECT COUNT(*) AS n FROM studio_interrupts WHERE run_id = ?").get(id)?.n),
        Number(db.prepare("SELECT COUNT(*) AS n FROM studio_interrupt_events WHERE interrupt_id = ?").get(`j-interrupt-${id}`)?.n)
      ];
      const keptRows = () => [
        db.prepare("SELECT * FROM studio_run_policies WHERE run_id = ? ORDER BY rowid").all(runs.waiting),
        db.prepare("SELECT * FROM studio_run_breakpoints WHERE run_id = ? ORDER BY rowid").all(runs.waiting),
        db.prepare("SELECT * FROM studio_interrupts WHERE run_id = ? ORDER BY id").all(runs.waiting),
        db.prepare("SELECT * FROM studio_interrupt_events WHERE interrupt_id IN (SELECT id FROM studio_interrupts WHERE run_id = ?) ORDER BY rowid").all(runs.waiting)
      ];
      const keptBefore = keptRows();
      expect(keptBefore.every((table) => table.length > 0)).toBe(true);
      expect(keptBefore[2]!.some((row) => row.id === `j-interrupt-${runs.waiting}`)).toBe(true);
      expect([...store.applyRetention().deletedRunIds].sort()).toEqual([runs.cancelled, runs.finished].sort());
      expect(rows(runs.finished)).toEqual([0, 0, 0, 0]);
      expect(rows(runs.cancelled)).toEqual([0, 0, 0, 0]);
      // A thread delete goes through the same whole-run deletion.
      expect(store.deleteRuns([runs.paused]).deleted).toEqual([runs.paused]);
      expect(rows(runs.paused)).toEqual([0, 0, 0, 0]);
      // The waiting run may already own an interrupt before this test adds its resolved control.
      expect(keptRows()).toEqual(keptBefore);
    } finally { store.close(); }
  });
});

const REPORT: StudioRetentionReport = {
  at: "t", applied: true, deletedRunIds: [], skippedRunIds: [], graceKeptRunIds: [], overBudget: false, remaining: 0,
  bytesBefore: 0, bytesAfter: 0, liveBytes: 0, fileBytes: 0, reclaimableBytes: 0
};

describe("KI-STUDIO-06: the periodic retention pass", () => {
  it("refuses an interval that is not a positive whole number of milliseconds", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => scheduleStudioRetention({ applyRetention: () => REPORT }, bad), String(bad)).toThrow(RangeError);
    }
  });

  it("tells its listener about a failed pass, and keeps running the next ones", () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const failures: unknown[] = [];
      const scheduled = scheduleStudioRetention({ applyRetention: () => { calls++; if (calls === 2) throw new Error("database is locked"); return REPORT; } },
        1000, { onFailure: (error) => failures.push(error) });
      vi.advanceTimersByTime(1000);
      vi.advanceTimersByTime(1000);
      expect(calls).toBe(3);
      expect(failures).toHaveLength(1);
      expect(String(failures[0])).toContain("database is locked");
      scheduled.stop();
    } finally { vi.useRealTimers(); }
  });

  it("at the default interval: the first pass at once, a failed pass an hour later, the next pass an hour after, none after stop", () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const failures: unknown[] = [];
      const scheduled = scheduleStudioRetention({ applyRetention: () => { calls++; if (calls === 2) throw new Error("disk I/O error"); return REPORT; } },
        undefined, { onFailure: (error) => failures.push(error) });
      expect(calls).toBe(1);
      vi.advanceTimersByTime(3_600_000 - 1);
      expect(calls).toBe(1);
      vi.advanceTimersByTime(1);
      expect([calls, failures.length]).toEqual([2, 1]);
      vi.advanceTimersByTime(3_600_000);
      expect([calls, failures.length]).toEqual([3, 1]);
      scheduled.stop();
      vi.advanceTimersByTime(10 * 3_600_000);
      expect(calls).toBe(3);
    } finally { vi.useRealTimers(); }
  });

  it("a pass whose delete fails rolls back every row it deleted (nothing outside the transaction is removed)", async () => {
    const runs = await seed();
    const store = await reopenAt(runs.location, 40 * DAY);
    try {
      const db = store.sqlite;
      const before = { finished: store.index.get(runs.finished), events: store.events.count(runs.finished), link: store.threads.linkOf(runs.finished) };
      expect(before.finished).toBeDefined();
      // The second run's delete fails inside the pass, after the first run's rows were already deleted in it.
      db.exec(`CREATE TRIGGER j_fail_delete BEFORE DELETE ON studio_runs WHEN OLD.id = '${runs.cancelled}' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
      expect(() => store.applyRetention()).toThrow(/disk I\/O error/);
      db.exec("DROP TRIGGER j_fail_delete");
      expect(store.index.get(runs.finished)).toEqual(before.finished);
      expect(store.events.count(runs.finished)).toBe(before.events);
      expect(store.threads.linkOf(runs.finished)).toEqual(before.link);
      expect(store.index.get(runs.cancelled)).toBeDefined();
      expect(await store.runs.get(runs.finished)).toBeDefined();
    } finally { store.close(); }
  });

  it("startStudioServer refuses an invalid retentionIntervalMs before it serves anything", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-retention-"));
    dirs.push(dir);
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const project: StudioProject = { name: "retention", root: dir, source: "manifest", secretValues: [], entries: [entry("echo", echo)] };
    try {
      await expect(startStudioServer({ project, devStore, retentionIntervalMs: 0 })).rejects.toThrow(RangeError);
    } finally { devStore.close(); }
  });
});

/** A fresh store file. `legacy` makes it the way an existing store was made: a table before Studio opens it, so not incremental. */
async function freshStore(options: { readonly legacy?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-retention-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  if (options.legacy === true) {
    const raw = new DatabaseSync(location);
    raw.exec("PRAGMA journal_mode = WAL; CREATE TABLE legacy_marker (id TEXT);");
    raw.close();
  }
  return { location, store: await StudioDevStore.open({ location }) };
}

/** Writes `count` succeeded runs that ended `endedAgoMs` ago, each with an input of `payloadBytes`. */
function addEndedRuns(store: StudioDevStore, prefix: string, count: number, endedAgoMs: number, payloadBytes = 64): string[] {
  const at = new Date(Date.now() - endedAgoMs).toISOString();
  const insert = store.sqlite.prepare(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at,
    workflow_json, input_json, steps_json, checkpoints_json) VALUES (?, 'echo', 'succeeded', 1, 't', ?, ?, ?, ?, ?, '[]', '[]')`);
  const ids = Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(3, "0")}`);
  sqliteTransaction(store.sqlite, () => {
    for (const id of ids) insert.run(id, at, at, at, JSON.stringify(echo), JSON.stringify({ input: "x".repeat(payloadBytes) }));
  });
  return ids;
}

const runCount = (store: StudioDevStore) => Number(store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_runs").get()?.n);
const hasRun = (store: StudioDevStore, id: string) => store.sqlite.prepare("SELECT 1 AS present FROM studio_runs WHERE id = ?").get(id) !== undefined;
const autoVacuum = (store: StudioDevStore) => Number(store.sqlite.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum);
/** The store file and its -wal file, as the disk holds them. */
function fileSize(location: string): number {
  const size = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
  return size(location) + size(`${location}-wal`);
}
/** Lets the event loop turn until `condition` holds (or `turns` turns have passed). */
async function until(condition: () => boolean, turns = 2_000): Promise<void> {
  for (let turn = 0; turn < turns && !condition(); turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("KI-STUDIO-02: retention passes are bounded and the scheduled pass yields between them", () => {
  it("KI-STUDIO-02: 200 deletable runs and maxDeletes 50 give 50 deleted and 150 remaining, and the scheduled loop finishes the rest", async () => {
    const { store } = await freshStore();
    try {
      const ids = addEndedRuns(store, "old", 200, 40 * DAY);
      const policy = { ...DEFAULT_STUDIO_RETENTION, maxDeletes: 50 };
      const reports: StudioRetentionReport[] = [];
      const scheduled = scheduleStudioRetention({ applyRetention: () => { const report = store.applyRetention(policy); reports.push(report); return report; } }, 60 * 60 * 1000);
      try {
        expect(scheduled.first.deletedRunIds).toEqual(ids.slice(0, 50));
        expect(scheduled.first.remaining).toBe(150);
        // Only the first pass ran before the scheduler returned: the rest waits for the event loop.
        expect(reports).toHaveLength(1);
        expect(runCount(store)).toBe(150);
        await until(() => reports.at(-1)?.remaining === 0);
        expect(reports.map((report) => report.deletedRunIds.length)).toEqual([50, 50, 50, 50]);
        expect(reports.map((report) => report.remaining)).toEqual([150, 100, 50, 0]);
        expect(runCount(store)).toBe(0);
      } finally { scheduled.stop(); }
    } finally { store.close(); }
  });

  it("KI-STUDIO-02: the hourly pass also continues in bounded passes until nothing is due", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let due = 0;
      const remainingAfterEachPass: number[] = [];
      const store = { applyRetention: (): StudioRetentionReport => {
        const deleted = Math.min(due, 1);
        due -= deleted;
        remainingAfterEachPass.push(due);
        return { ...REPORT, deletedRunIds: deleted === 1 ? ["run"] : [], remaining: due };
      } };
      const scheduled = scheduleStudioRetention(store, 1000);
      due = 3;
      vi.advanceTimersByTime(1000);
      expect(remainingAfterEachPass).toEqual([0, 2]);
      await until(() => due === 0);
      await until(() => false, 10);
      expect(remainingAfterEachPass).toEqual([0, 2, 1, 0]);
      scheduled.stop();
    } finally { vi.useRealTimers(); }
  });

  it("KI-STUDIO-02: stop() ends a running loop, and a failed continuation goes to onFailure and is retried next interval", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let calls = 0;
      const endless = scheduleStudioRetention({ applyRetention: () => { calls++; return { ...REPORT, deletedRunIds: ["run"], remaining: 5 }; } }, 1000);
      await until(() => calls >= 3);
      expect(calls).toBeGreaterThanOrEqual(3);
      endless.stop();
      const stoppedAt = calls;
      await until(() => false, 20);
      vi.advanceTimersByTime(5000);
      expect(calls).toBe(stoppedAt);

      let failing = 0;
      const failures: unknown[] = [];
      const flaky = scheduleStudioRetention({ applyRetention: () => {
        failing++;
        if (failing === 2) throw new Error("database is locked");
        return { ...REPORT, deletedRunIds: ["run"], remaining: failing === 1 ? 1 : 0 };
      } }, 1000, { onFailure: (error) => failures.push(error) });
      await until(() => failures.length === 1);
      await until(() => false, 10);
      expect(failing).toBe(2);
      expect(String(failures[0])).toContain("database is locked");
      vi.advanceTimersByTime(1000);
      expect(failing).toBe(3);
      flaky.stop();
    } finally { vi.useRealTimers(); }
  });

  it("KI-STUDIO-02: a run whose status changed after the census is not deleted by its batch", async () => {
    const { store } = await freshStore();
    try {
      const ids = addEndedRuns(store, "old", 3, 40 * DAY);
      const target = ids[1]!;
      const db = store.sqlite;
      let changed = false;
      // Stands for another writer between the census and the batch: the run is resumed just as its batch starts.
      const racing: SqliteConnection = {
        exec: (sql) => db.exec(sql),
        close: () => db.close(),
        prepare: (sql) => {
          if (!changed && sql.startsWith("DELETE FROM studio_run_events")) {
            changed = true;
            db.prepare("UPDATE studio_runs SET status = 'running' WHERE id = ?").run(target);
          }
          return db.prepare(sql);
        }
      };
      const report = applyStudioRetention(racing, { ownsCoreRecords: true, now: new Date() });
      expect(changed).toBe(true);
      expect([...report.deletedRunIds].sort()).toEqual([ids[0], ids[2]]);
      expect(db.prepare("SELECT status FROM studio_runs WHERE id = ?").get(target)?.status).toBe("running");
      expect(report.remaining).toBe(0);
    } finally { store.close(); }
  });
});

describe("KI-STUDIO-03: the size budget counts the store's live pages, and a pass gives space back", () => {
  it("KI-STUDIO-03: deleting runs lowers liveBytes and raises reclaimableBytes on a real file store", async () => {
    const { location, store } = await freshStore({ legacy: true });
    try {
      expect(autoVacuum(store)).toBe(0);
      addEndedRuns(store, "old", 20, 40 * DAY, 16_000);
      const before = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxAgeMs: 365 * DAY });
      expect(before.deletedRunIds).toEqual([]);
      const after = store.applyRetention();
      expect(after.deletedRunIds).toHaveLength(20);
      expect(after.liveBytes).toBeLessThan(before.liveBytes);
      expect(after.reclaimableBytes).toBeGreaterThan(before.reclaimableBytes);
      expect(after.bytesBefore).toBe(before.liveBytes);
      expect(after.bytesAfter).toBe(after.liveBytes);
      expect(after.fileBytes).toBe(fileSize(location));
      expect(after.fileBytes).toBeGreaterThanOrEqual(after.liveBytes + after.reclaimableBytes);
    } finally { store.close(); }
  });

  it("KI-STUDIO-03: a new store is incremental and its file shrinks after a pass", async () => {
    const { location, store } = await freshStore();
    try {
      expect(autoVacuum(store)).toBe(2);
      addEndedRuns(store, "old", 20, 40 * DAY, 16_000);
      store.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      const sizeBefore = fileSize(location);
      const report = store.applyRetention();
      expect(report.deletedRunIds).toHaveLength(20);
      expect(fileSize(location)).toBeLessThan(sizeBefore);
      expect(report.fileBytes).toBe(fileSize(location));
      expect(report.reclaimableBytes).toBe(0);
    } finally { store.close(); }
  });

  it("KI-STUDIO-03: an existing non-incremental store is not emptied by the size loop", async () => {
    const { store } = await freshStore({ legacy: true });
    try {
      expect(autoVacuum(store)).toBe(0);
      const old = addEndedRuns(store, "old", 20, 40 * DAY, 16_000);
      const recent = addEndedRuns(store, "recent", 20, 2 * DAY, 16_000);
      const aged = store.applyRetention();
      expect([...aged.deletedRunIds].sort()).toEqual(old);
      expect(aged.reclaimableBytes).toBeGreaterThan(0);
      // The file keeps the freed pages, so a budget between the live pages and the file is already met.
      const maxBytes = aged.liveBytes + Math.floor(aged.reclaimableBytes / 2);
      const sized = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxBytes });
      expect(sized.fileBytes).toBeGreaterThan(maxBytes);
      expect(sized).toMatchObject({ deletedRunIds: [], overBudget: false, remaining: 0 });
      for (const id of recent) expect(hasRun(store, id), id).toBe(true);
      // Just over the budget: the oldest go until the live pages fit, not every run.
      const tighter = store.applyRetention({ ...DEFAULT_STUDIO_RETENTION, maxBytes: sized.liveBytes - 1 });
      expect(tighter.deletedRunIds[0]).toBe(recent[0]);
      expect(tighter.deletedRunIds.length).toBeLessThan(recent.length);
      expect(tighter.liveBytes).toBeLessThan(sized.liveBytes);
      expect(tighter.overBudget).toBe(false);
      expect(runCount(store)).toBe(recent.length - tighter.deletedRunIds.length);
    } finally { store.close(); }
  });
});
