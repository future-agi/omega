import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioSqlite, type SqliteConnection } from "../store/sqlite.js";
import { StudioIdempotencyStore } from "../threads/idempotency.js";
import { StudioThreadStore } from "../threads/thread-store.js";
import { StudioCronScheduler, StudioCronStore, studioCronIdempotencyKey, studioCronView } from "./crons.js";

// Verbatim SQL from slice one's store/dev-store.ts, before completion cleanup columns existed.
// Bootstrap the file directly: opening StudioDevStore first would test a fresh, already-migrated store.
const SLICE_ONE_RUN_SCHEMA = `
      CREATE TABLE IF NOT EXISTS studio_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS studio_runs (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        status TEXT NOT NULL,
        owner_pid INTEGER,
        owner_server TEXT,
        owner_attempt TEXT,
        attempt INTEGER NOT NULL,
        execution_id TEXT,
        trace_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        interrupted_at TEXT,
        last_checkpoint_id TEXT,
        core_claim_id TEXT,
        workflow_json TEXT NOT NULL,
        input_json TEXT NOT NULL,
        breakpoints_json TEXT,
        steps_json TEXT NOT NULL,
        checkpoints_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS studio_runs_by_status ON studio_runs (status);
      CREATE TABLE IF NOT EXISTS studio_run_events (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      ) WITHOUT ROWID;
      -- The webhook a run's request named (never shown in a view), and the run notice queue (runs/run-index.ts):
      -- one notice per run attempt and kind, its bytes written once, kept apart so a deleted run loses no notice.
      CREATE TABLE IF NOT EXISTS studio_run_webhooks (
        run_id TEXT PRIMARY KEY,
        webhook TEXT,
        context_json TEXT,
        created_at TEXT NOT NULL
      );
    `;

const SLICE_ONE_CRON_SCHEMA = `
      CREATE TABLE IF NOT EXISTS studio_crons (
        id TEXT PRIMARY KEY,
        thread_id TEXT REFERENCES studio_threads(id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL,
        schedule TEXT NOT NULL,
        timezone TEXT NOT NULL,
        request_json TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        next_run_at TEXT,
        last_run_at TEXT,
        last_run_id TEXT,
        last_skipped_at TEXT,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS studio_crons_due ON studio_crons (paused, next_run_at);
      CREATE TABLE IF NOT EXISTS studio_cron_firings (
        cron_id TEXT NOT NULL,
        scheduled_at TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        run_id TEXT,
        state TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (cron_id, scheduled_at)
      );
      CREATE INDEX IF NOT EXISTS studio_cron_firings_by_state ON studio_cron_firings (state, created_at);
    `;

// Verbatim related DDL from slice one's threads/thread-store.ts and threads/idempotency.ts.
const SLICE_ONE_THREAD_SCHEMA = `
    CREATE TABLE IF NOT EXISTS studio_threads (
      id TEXT PRIMARY KEY,
      entry_id TEXT,
      name TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS studio_run_links (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      entry_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS studio_run_links_by_thread ON studio_run_links (thread_id);
  `;

const SLICE_ONE_IDEMPOTENCY_SCHEMA = `
    CREATE TABLE IF NOT EXISTS studio_idempotency (
      key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      resource TEXT,
      resource_id TEXT,
      status INTEGER,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `;

const START = "2026-11-12T10:05:00.000Z";
const CLAIMED = "2026-11-12T10:00:00.000Z";
const ACTIVE = "2026-11-12T09:00:00.000Z";
const TERMINAL = "2026-11-12T08:00:00.000Z";
const NEXT = "2026-11-12T11:00:00.000Z";
const CRON_ID = "cron_legacy";
const CLEANUP_COLUMNS = ["on_run_completed", "cleanup_thread_id", "cleaned_at", "cleanup_ready_at"];
const KEEP_COLUMNS = { on_run_completed: null, cleanup_thread_id: null, cleaned_at: null, cleanup_ready_at: null };
const CLEANUP_TRIGGERS_SQL = `SELECT name, sql FROM sqlite_master
  WHERE type = 'trigger' AND name IN ('studio_cron_run_settled', 'studio_cron_run_retained') ORDER BY name`;
const stores: StudioDevStore[] = [];
const schedulers: StudioCronScheduler[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const scheduler of schedulers.splice(0)) await scheduler.stop();
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function seedRun(db: SqliteConnection, runId: string, threadId: string, status: string, at: string) {
  const threads = new StudioThreadStore(db);
  // Slice one's thread row, written with slice one's columns: the current store also writes later columns (ttl_json).
  db.prepare("INSERT INTO studio_threads (id, entry_id, name, metadata_json, created_at, updated_at) VALUES (?, 'greet', ?, ?, ?, ?)")
    .run(threadId, threadId, JSON.stringify({ fixture: "upgrade" }), at, at);
  db.prepare(`INSERT INTO studio_runs
    (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
    VALUES (?, 'greet', ?, 1, '', ?, ?, ?, '{}', '{}', '[]', '[]')`).run(runId, status, at, at, at);
  threads.link({ runId, threadId, entryId: "greet", createdAt: at });
}

async function setup(activeStatus: "running" | "paused") {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-completion-upgrade-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const time = { now: Date.parse(START) };
  const legacy = await openStudioSqlite(file);
  const snapshots: { table: string; query: string; rows: Record<string, unknown>[] }[] = [];
  try {
    legacy.exec(SLICE_ONE_RUN_SCHEMA);
    legacy.exec(SLICE_ONE_THREAD_SCHEMA);
    legacy.exec(SLICE_ONE_IDEMPOTENCY_SCHEMA);
    legacy.exec(SLICE_ONE_CRON_SCHEMA);
    legacy.prepare("INSERT INTO studio_meta (key, value) VALUES ('schema_version', '1')").run();
    legacy.prepare(`INSERT INTO studio_crons
      (id, thread_id, entry_id, schedule, timezone, request_json, paused, next_run_at, last_run_at, last_run_id,
        last_skipped_at, created_at, created_by, updated_at)
      VALUES (?, NULL, 'greet', '@hourly', 'UTC', ?, 0, ?, ?, 'run_legacy_active', NULL, ?, 'sha256:abababababab', ?)`)
      .run(CRON_ID, JSON.stringify({ entry: "greet", input: { name: "Ada" }, newThread: true }), NEXT, ACTIVE, TERMINAL, CLAIMED);
    seedRun(legacy, "run_legacy_claimed", "thread_legacy_claimed", "succeeded", CLAIMED);
    seedRun(legacy, "run_legacy_active", "thread_legacy_active", activeStatus, ACTIVE);
    seedRun(legacy, "run_legacy_terminal", "thread_legacy_terminal", "succeeded", TERMINAL);
    for (const [at, runId, state] of [
      [CLAIMED, null, "claimed"], [ACTIVE, "run_legacy_active", "started"], [TERMINAL, "run_legacy_terminal", "started"]
    ] as const) {
      legacy.prepare(`INSERT INTO studio_cron_firings
        (cron_id, scheduled_at, idempotency_key, run_id, state, reason, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)`)
        .run(CRON_ID, at, studioCronIdempotencyKey(CRON_ID, at), runId, state, at);
    }
    // The run and fresh thread exist, but a crash left its firing claimed with no run id.
    const idempotency = new StudioIdempotencyStore(legacy, () => new Date(CLAIMED));
    const key = studioCronIdempotencyKey(CRON_ID, CLAIMED);
    idempotency.begin(key, "legacy-start-fingerprint");
    idempotency.attach(key, "run", "run_legacy_claimed");
    expect(legacy.prepare("PRAGMA table_info(studio_cron_firings)").all().map((column) => column.name)).toEqual([
      "cron_id", "scheduled_at", "idempotency_key", "run_id", "state", "reason", "created_at"
    ]);
    expect(legacy.prepare(CLEANUP_TRIGGERS_SQL).all(), "slice-one store has neither cron cleanup trigger").toEqual([]);
    // Capture every original column, not just the fields exposed by the cron API.
    for (const table of [
      "studio_meta", "studio_runs", "studio_run_events", "studio_run_webhooks", "studio_threads",
      "studio_run_links", "studio_idempotency", "studio_crons", "studio_cron_firings"
    ]) {
      const columns = legacy.prepare(`PRAGMA table_info(${table})`).all().map((column) => String(column.name)).join(", ");
      const query = `SELECT ${columns} FROM ${table} ORDER BY ${columns}`;
      snapshots.push({ table, query, rows: legacy.prepare(query).all() });
    }
  } finally {
    legacy.close();
  }
  // Only now run the new store's migration against the populated legacy file.
  const store = await StudioDevStore.open({ location: file, clock: () => new Date(time.now) });
  stores.push(store);
  expect(store.sqlite.prepare(CLEANUP_TRIGGERS_SQL).all().map((row) => row.name), "slice-two open creates both cron cleanup triggers")
    .toEqual(["studio_cron_run_retained", "studio_cron_run_settled"]);
  const crons = new StudioCronStore(store.sqlite, () => time.now);
  return { file, time, store, crons, snapshots };
}

type Context = Awaited<ReturnType<typeof setup>>;
function firing(context: Context, at: string) {
  return context.store.sqlite.prepare("SELECT * FROM studio_cron_firings WHERE cron_id = ? AND scheduled_at = ?").get(CRON_ID, at);
}
function expectLegacyThreads(context: Context) {
  for (const suffix of ["claimed", "active", "terminal"]) {
    expect(context.store.threads.get(`thread_legacy_${suffix}`)).toBeDefined();
    expect(context.store.threads.linkOf(`run_legacy_${suffix}`)?.threadId).toBe(`thread_legacy_${suffix}`);
  }
  expect(context.store.sqlite.prepare(`SELECT ${CLEANUP_COLUMNS.join(", ")} FROM studio_cron_firings WHERE cron_id = ?`)
    .all(CRON_ID)).toEqual(context.crons.firings(CRON_ID).map(() => KEEP_COLUMNS));
}
async function tick(scheduler: StudioCronScheduler) { scheduler.tick(); await scheduler.idle(); }

describe("cron completion upgrade from slice one", () => {
  it.each(["running", "paused"] as const)(
    "keeps schema version, cleanup trigger SQL and firings unchanged on a second open with a %s legacy run",
    async (activeStatus) => {
      const { file, time, store } = await setup(activeStatus);
      const schemaVersion = store.sqlite.prepare("PRAGMA schema_version").get();
      const triggers = store.sqlite.prepare(CLEANUP_TRIGGERS_SQL).all();
      const firingsSql = "SELECT * FROM studio_cron_firings ORDER BY cron_id, scheduled_at";
      const firings = store.sqlite.prepare(firingsSql).all();
      store.close();

      const reopened = await StudioDevStore.open({ location: file, clock: () => new Date(time.now) });
      stores.push(reopened);
      expect(reopened.sqlite.prepare("PRAGMA schema_version").get(), "second open preserves PRAGMA schema_version").toEqual(schemaVersion);
      expect(reopened.sqlite.prepare(CLEANUP_TRIGGERS_SQL).all(), "second open preserves both cron cleanup triggers' sqlite_master SQL")
        .toEqual(triggers);
      expect(reopened.sqlite.prepare(firingsSql).all(), "second open preserves every firing row").toEqual(firings);
    }
  );

  it.each(["running", "paused"] as const)(
    "preserves legacy pending firings with a %s run and cleans up only new delete-policy firings",
    async (activeStatus) => {
      const context = await setup(activeStatus);
      const { store, crons, time } = context;
      for (const snapshot of context.snapshots) {
        expect(store.sqlite.prepare(snapshot.query).all(), snapshot.table).toEqual(snapshot.rows);
      }
      expect(store.sqlite.prepare("PRAGMA table_info(studio_cron_firings)").all().map((column) => column.name))
        .toEqual(expect.arrayContaining(CLEANUP_COLUMNS));
      expect(crons.firings(CRON_ID)).toHaveLength(3);
      for (const row of crons.firings(CRON_ID)) expect(row).not.toHaveProperty("onRunCompleted");
      expect(crons.get(CRON_ID)?.request).toEqual({ entry: "greet", input: { name: "Ada" }, newThread: true });
      expect(studioCronView(crons.get(CRON_ID)!)).toMatchObject({ newThread: true });
      expect(studioCronView(crons.get(CRON_ID)!)).not.toHaveProperty("onRunCompleted");
      expectLegacyThreads(context);
      const claimedBefore = firing(context, CLAIMED);
      const activeBefore = firing(context, ACTIVE);
      const terminalBefore = firing(context, TERMINAL);
      const activeRunBefore = store.sqlite.prepare("SELECT * FROM studio_runs WHERE id = 'run_legacy_active'").get();
      const errors: unknown[] = [];
      const remove = vi.fn(async (id: string) => {
        store.threads.unlinkThread(id);
        store.threads.delete(id);
      });
      const fire = vi.fn(async ({ cron }: { cron: { id: string } }) => {
        const suffix = cron.id === CRON_ID ? "legacy_next" : "new_delete";
        const runId = `run_${suffix}`;
        seedRun(store.sqlite, runId, `thread_${suffix}`, "succeeded", new Date(time.now).toISOString());
        return { runId };
      });
      const scheduler = new StudioCronScheduler({
        store: crons, fire, clock: () => time.now, deleteThread: remove, onError: (error) => { errors.push(error); }
      });
      schedulers.push(scheduler);

      // Recent claims stay pending. No legacy terminal row acquires a deletion intent.
      await tick(scheduler);
      expect(firing(context, CLAIMED)).toEqual(claimedBefore);
      expect(firing(context, ACTIVE)).toEqual(activeBefore);
      expect(firing(context, TERMINAL)).toEqual(terminalBefore);
      expect(fire).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expectLegacyThreads(context);

      // Let the normal scheduler recovery settle the crash, without manually settling or re-firing it.
      time.now = Date.parse("2026-11-12T10:11:00.000Z");
      await tick(scheduler);
      await tick(scheduler);
      expect(firing(context, CLAIMED)).toEqual({ ...claimedBefore, run_id: "run_legacy_claimed", state: "started" });
      expect(firing(context, ACTIVE)).toEqual(activeBefore);
      expect(firing(context, TERMINAL)).toEqual(terminalBefore);
      expect(store.sqlite.prepare("SELECT * FROM studio_runs WHERE id = 'run_legacy_active'").get()).toEqual(activeRunBefore);
      expect(fire).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expectLegacyThreads(context);

      // Both jobs fire on the upgraded schema; the legacy job still defaults to keep.
      const added = crons.create({
        threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab",
        request: { entry: "greet", input: { name: "Ada" }, newThread: true, onRunCompleted: "delete" }
      });
      expect(studioCronView(added)).toMatchObject({ newThread: true, onRunCompleted: "delete" });
      time.now = Date.parse("2026-11-12T11:00:05.000Z");
      await tick(scheduler);
      expect(fire).toHaveBeenCalledTimes(2);
      expect(fire.mock.calls.map(([value]) => value.cron.id).sort()).toEqual([CRON_ID, added.id].sort());
      expect(crons.firings(added.id)).toEqual([expect.objectContaining({
        state: "started", runId: "run_new_delete", onRunCompleted: "delete"
      })]);
      expect(store.threads.get("thread_new_delete")).toBeDefined();
      expect(remove).not.toHaveBeenCalled();
      await tick(scheduler);
      expect(remove).toHaveBeenCalledExactlyOnceWith("thread_new_delete");
      expect(store.threads.get("thread_new_delete")).toBeUndefined();
      expect(store.sqlite.prepare(`SELECT on_run_completed, cleanup_thread_id, cleanup_ready_at, cleaned_at
        FROM studio_cron_firings WHERE cron_id = ?`).get(added.id)).toEqual({
        on_run_completed: "delete", cleanup_thread_id: "thread_new_delete",
        cleanup_ready_at: new Date(time.now).toISOString(), cleaned_at: new Date(time.now).toISOString()
      });
      expect(firing(context, NEXT)).toMatchObject({ state: "started", run_id: "run_legacy_next", ...KEEP_COLUMNS });
      expect(store.threads.get("thread_legacy_next")).toBeDefined();
      expectLegacyThreads(context);
      expect(firing(context, ACTIVE)).toEqual(activeBefore);
      expect(firing(context, TERMINAL)).toEqual(terminalBefore);
      expect(store.sqlite.prepare("SELECT * FROM studio_runs WHERE id = 'run_legacy_active'").get()).toEqual(activeRunBefore);
      await tick(scheduler);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(fire).toHaveBeenCalledTimes(2);
      expect(errors).toEqual([]);
    }
  );
});
