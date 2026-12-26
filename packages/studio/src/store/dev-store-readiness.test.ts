// StudioDevStore.checkReadiness: a typed answer (ready / needs migration / refused) for an existing managed store, read
// without changing it, and a pin that ties the schema setup's conditional DDL to SCHEMA_VERSION.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { studioSchemaFingerprint, StudioDevStore } from "./dev-store.js";
import { readDeploymentControl, readDeploymentControlWrite, writeDeploymentControl } from "./revision-control.js";
import { openStudioSqlite, type SqliteConnection } from "./sqlite.js";

const runtime = { deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };

/** The admission CAS that migrate() on a store opened for admission requires first: this store's runtime takes generation 1. */
const claim = (store: StudioDevStore) => store.revisionOwnership.activate(runtime, 0, 1, 60_000);

const dirs: string[] = [];
const open: StudioDevStore[] = [];
afterEach(async () => {
  open.splice(0).forEach((store) => store.close());
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function file(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-readiness-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

/** A live store, as the running revision holds it: the connection stays open so the WAL files exist. */
async function liveStore(): Promise<string> {
  const location = await file();
  open.push(await StudioDevStore.open({ location }));
  return location;
}

/** A cleanly closed store: every connection closed, so SQLite checkpointed the WAL and removed -wal and -shm. */
async function closedStore(mutate?: (db: SqliteConnection) => void): Promise<string> {
  const location = await file();
  (await StudioDevStore.open({ location })).close();
  if (mutate !== undefined) await withDb(location, mutate);
  expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
  return location;
}

async function withDb<T>(location: string, use: (db: SqliteConnection) => T): Promise<T> {
  const db = await openStudioSqlite(location);
  try { return use(db); } finally { db.close(); }
}

// The schema fingerprint is pinned with SCHEMA_VERSION. When this fails you changed what setupStudioSchema creates or alters.
// An additive change (see studioSchemaFingerprint in dev-store.ts) keeps the version: paste the new fingerprint here and
// add a readiness test for a store without the new objects. Any other change bumps SCHEMA_VERSION too.
// Re-pinned for the revision overlap storage (work, tickets, barrier, drain, recovery, control and cron-firing reservation); the previous pin was 873a27f9.
// Re-pinned for studio_projects.purged_at (the purge after a deleted project's restore window, additive); the previous pin was 326934dc.
// Re-pinned for studio_deployment_control_writes and the asked-run evidence tables (additive; the multiagent journey, slice B then slice A,
// as the journey pinned it); the slice pins were fac4dbc9 (B) and 74b96177 (A), and the previous pin was e5c04f88.
// Re-pinned for studio_entry_team (an entry's team members, additive); the previous pin was 27e98073.
// Re-pinned for studio_run_checkpoints (the earlier checkpoints of a long run, additive); the previous pin was 94bf0da5.
const PINNED = { version: "1", fingerprint: "d252768e8735ae737b0e731162985534a04f5c8d2d9cb54d74bbc7b1c46db48a" };

describe("StudioDevStore.checkReadiness", () => {
  it("reports a store without asked-run evidence tables as needing migration", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      db.exec("DROP TABLE IF EXISTS studio_asked_run_events; DROP TABLE IF EXISTS studio_asked_runs");
    });
    await expect(StudioDevStore.checkReadiness({ location })).resolves.toMatchObject({
      state: "needs-migration", missing: expect.arrayContaining(["table studio_asked_runs", "table studio_asked_run_events"])
    });
    (await StudioDevStore.open({ location })).close();
    await expect(StudioDevStore.checkReadiness({ location })).resolves.toMatchObject({ state: "ready" });
  });

  it("readiness says needs migration for an older store missing a column the current schema adds, and names it", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      db.exec("ALTER TABLE studio_runs DROP COLUMN owner_incarnation");
      db.exec("ALTER TABLE studio_chat_starts DROP COLUMN incarnation");
    });
    const before = readFileSync(location);
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(readiness).toEqual({
      state: "needs-migration",
      missing: expect.arrayContaining(["column studio_runs.owner_incarnation", "column studio_chat_starts.incarnation"])
    });
    // Names only: nothing from a row, and the store is untouched.
    expect(JSON.stringify(readiness)).not.toMatch(/value|secret/i);
    expect(readFileSync(location).equals(before)).toBe(true);
  });

  it("readiness names the missing cron thread-stamp column, and migrate() adds it", async () => {
    const location = await liveStore();
    await withDb(location, (db) => db.exec("ALTER TABLE studio_crons DROP COLUMN thread_stamp_json"));
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: expect.arrayContaining(["column studio_crons.thread_stamp_json"]) });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(store.sqlite.prepare("PRAGMA table_info(studio_crons)").all().map(column => column.name)).toContain("thread_stamp_json");
  });

  it("readiness names a missing table and a missing index", async () => {
    const location = await liveStore();
    await withDb(location, (db) => { db.exec("DROP INDEX studio_crons_due"); db.exec("DROP TABLE studio_run_webhooks"); });
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(readiness).toEqual({ state: "needs-migration", missing: expect.arrayContaining(["index studio_crons_due", "table studio_run_webhooks"]) });
  });

  it("readiness refuses a store with a newer schema_version", async () => {
    const location = await liveStore();
    await withDb(location, (db) => db.prepare("UPDATE studio_meta SET value = '999' WHERE key = 'schema_version'").run());
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(readiness.state).toBe("refused");
    expect(readiness).toMatchObject({ reason: expect.stringMatching(/newer/) });
    expect(readiness).toMatchObject({ reason: expect.not.stringContaining("999") });
  });

  it("readiness refuses an unsupported schema without exposing its stored version", async () => {
    const location = await liveStore();
    const version = "<odd schema version>\n".repeat(80);
    await withDb(location, (db) => db.prepare("UPDATE studio_meta SET value = ? WHERE key = 'schema_version'").run(version));
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(readiness).toMatchObject({ state: "refused", reason: expect.not.stringContaining(version) });
    expect(readiness).toMatchObject({ reason: expect.stringMatching(/cannot be migrated/) });
  });

  it.each([
    ["open", StudioDevStore.open],
    ["openForAdmission", StudioDevStore.openForAdmission],
    ["openCandidate", StudioDevStore.openCandidate],
    ["prepareExistingManaged", ({ location }: { location: string }) =>
      StudioDevStore.prepareExistingManaged({ location, deploymentId: "dep-1", mode: "live" })]
  ] as const)("%s names the expected schema version without exposing the stored value", async (_name, openStore) => {
    const location = await liveStore();
    const sentinel = "<unsupported stored version>";
    const version = `${sentinel}\n`.repeat(80);
    await withDb(location, (db) => db.prepare("UPDATE studio_meta SET value = ? WHERE key = 'schema_version'").run(version));
    const error = await openStore({ location }).catch((error: unknown) => error);
    expect(error).toHaveProperty("message", expect.not.stringContaining(sentinel));
    expect(error).toHaveProperty("message", expect.stringContaining(`expects ${PINNED.version}`));
    expect(JSON.stringify(error)).not.toContain(sentinel);
    expect(error).not.toHaveProperty("cause");
  });

  it("readiness refuses a store whose shape cannot be migrated", async () => {
    const location = await liveStore();
    await withDb(location, (db) => db.exec("DROP TABLE studio_meta"));
    expect((await StudioDevStore.checkReadiness({ location })).state).toBe("refused");
    expect((await StudioDevStore.checkReadiness({ location: path.join(path.dirname(location), "missing.sqlite") })).state).toBe("refused");
    expect((await StudioDevStore.checkReadiness({ location: ":memory:" })).state).toBe("refused");
  });

  it("readiness says ready for a current store", async () => {
    const location = await liveStore();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });

  it("readiness says ready again after migrate() on an older store", async () => {
    const location = await liveStore();
    await withDb(location, (db) => db.exec("ALTER TABLE studio_chat_starts DROP COLUMN incarnation"));
    expect((await StudioDevStore.checkReadiness({ location })).state).toBe("needs-migration");
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });

  it("a store without the annotation queue tables reads needs-migration, then ready after migrate(), with its runs kept", async () => {
    const location = await liveStore();
    await withDb(location, (db) => { db.exec("DROP TABLE studio_annotation_queue_items"); db.exec("DROP TABLE studio_annotation_queues"); });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration",
      missing: expect.arrayContaining(["table studio_annotation_queues", "table studio_annotation_queue_items"])
    });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    await withDb(location, (db) => {
      expect(db.prepare("SELECT COUNT(*) AS n FROM studio_annotation_queues").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM studio_annotation_queue_items").get()).toEqual({ n: 0 });
    });
  });

  it("a store without studio_crons.owner_json reads needs-migration, then ready after migrate(), with its crons kept", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      db.prepare(
        "INSERT INTO studio_crons (id, entry_id, schedule, timezone, request_json, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("cron-1", "entry-1", "*/5 * * * *", "UTC", '{"input":"ping"}', "2026-01-01T00:00:00.000Z", "alice", "2026-01-01T00:00:00.000Z");
      db.exec("ALTER TABLE studio_crons DROP COLUMN owner_json");
    });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration",
      missing: ["column studio_crons.owner_json"]
    });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    const row = await withDb(location, (db) => db.prepare("SELECT id, schedule, request_json, owner_json FROM studio_crons").all());
    expect(row).toEqual([{ id: "cron-1", schedule: "*/5 * * * *", request_json: '{"input":"ping"}', owner_json: null }]);
  });

  it("a store without studio_run_shares reads needs-migration, then ready after migrate()", async () => {
    const location = await liveStore();
    await withDb(location, (db) => db.exec("DROP TABLE studio_run_shares"));
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(readiness).toEqual({ state: "needs-migration", missing: expect.arrayContaining(["table studio_run_shares"]) });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });

  it("a store without the tracing project tables reads needs-migration, then ready after migrate(), with its runs kept", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      db.prepare(
        "INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("run-1", "flow", "succeeded", 1, "trace-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "{}", "{}", "[]", "[]");
      db.exec("DROP TABLE studio_run_projects; DROP TABLE studio_projects");
    });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration",
      missing: expect.arrayContaining(["table studio_projects", "table studio_run_projects", "index studio_projects_by_created", "index studio_run_projects_by_project"])
    });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await withDb(location, (db) => db.prepare("SELECT id FROM studio_runs").all())).toEqual([{ id: "run-1" }]);
    expect(await withDb(location, (db) => db.prepare("SELECT COUNT(*) AS n FROM studio_projects").get())).toEqual({ n: 0 });
  });

  it("a store without the revision overlap tables reads needs-migration, then ready after migrate()", async () => {
    const location = await liveStore();
    await withDb(location, (db) => { db.exec("DROP TABLE studio_revision_sidecars"); db.exec("DROP TABLE studio_admission_tickets"); });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration",
      missing: expect.arrayContaining(["table studio_revision_sidecars", "table studio_admission_tickets"])
    });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });
});

describe("StudioDevStore.checkReadiness: studio_crons.creator_scope", () => {
  it("a store without creator_scope reads needs-migration naming exactly that column, and migrate() keeps existing cron rows", async () => {
    const location = await liveStore();
    const row = ["cron_old", null, "greet", "@hourly", "UTC", '{"entry":"greet"}', 0, "2026-01-01T00:00:00.000Z", "sha256:old", "2026-01-01T00:00:00.000Z", '{"team":"a"}'] as const;
    const read = () => withDb(location, (db) => db.prepare("SELECT * FROM studio_crons WHERE id = 'cron_old'").all());
    await withDb(location, (db) => {
      db.exec("ALTER TABLE studio_crons DROP COLUMN creator_scope");
      db.prepare(`INSERT INTO studio_crons (id, thread_id, entry_id, schedule, timezone, request_json, paused, created_at, created_by, updated_at, owner_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...row);
    });
    const before = await read();
    expect(before).toHaveLength(1);
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["column studio_crons.creator_scope"] });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await read()).toEqual([{ ...(before[0] as object), creator_scope: null }]);
  });
});

describe("StudioDevStore.checkReadiness: studio_presets.stamp_json", () => {
  it("a store without studio_presets.stamp_json reads needs-migration, then ready after migrate(), with its presets kept", async () => {
    const location = await file();
    const seed = await StudioDevStore.open({ location });
    seed.presets.create({ id: "p_old", entryId: "greet", name: "Old setting", description: null, config: { metadata: { team: "a" } }, note: null, makeDefault: false, at: "2026-01-01T00:00:00.000Z", stamp: { owner: "alice" } });
    seed.close();
    const read = () => withDb(location, (db) => db.prepare("SELECT * FROM studio_presets WHERE id = 'p_old'").all());
    await withDb(location, (db) => db.exec("ALTER TABLE studio_presets DROP COLUMN stamp_json"));
    const before = await read();
    expect(before).toHaveLength(1);
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["column studio_presets.stamp_json"] });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await read()).toEqual([{ ...(before[0] as object), stamp_json: null }]);
  });
});

describe("StudioDevStore.checkReadiness: studio prompts", () => {
  it("a store without the prompt tables reads needs-migration, then ready after migrate()", async () => {
    const location = await liveStore();
    await withDb(location, (db) => { db.exec("DROP TABLE studio_prompt_versions"); db.exec("DROP TABLE studio_prompt_tags"); });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration",
      missing: expect.arrayContaining(["table studio_prompt_versions", "table studio_prompt_tags"])
    });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });
});

describe("StudioDevStore.checkReadiness: studio_deployment_control_writes", () => {
  it("a fresh store has the control-write table and reads ready", async () => {
    const location = await liveStore();
    const columns = await withDb(location, (db) => db.prepare("PRAGMA table_info(studio_deployment_control_writes)").all());
    expect(columns.map(({ name, pk }) => [name, pk])).toEqual([["deployment_id", 1], ["operation_id", 2], ["version", 0]]);
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });

  it("migrate() adds the missing table, preserves existing control rows, and supports versioned control writes", async () => {
    const location = await liveStore();
    const readRows = () => withDb(location, (db) => db.prepare("SELECT * FROM studio_deployment_control").all());
    await withDb(location, (db) => {
      db.prepare("INSERT INTO studio_deployment_control (deployment_id, version, mode, actor, reason, changed_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(runtime.deploymentId, 2, "running", "alice", null, 1_700_000_000_000);
      db.exec("DROP TABLE studio_deployment_control_writes");
    });
    const before = await readRows();
    expect(before).toHaveLength(1);
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["table studio_deployment_control_writes"] });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await readRows()).toEqual(before);

    const write = { deploymentId: runtime.deploymentId, runtime, expectedVersion: 2, mode: "stopped", actor: "bob", operationId: "stop-1" } as const;
    expect(writeDeploymentControl(store.sqlite, write)).toEqual({ written: true, version: 3 });
    expect(readDeploymentControlWrite(store.sqlite, write.deploymentId, write.operationId)).toBe(3);
    expect(() => writeDeploymentControl(store.sqlite, { ...write, expectedVersion: 3, mode: "running" }))
      .toThrow(/UNIQUE constraint failed: studio_deployment_control_writes\.deployment_id, studio_deployment_control_writes\.operation_id/u);
    expect(readDeploymentControlWrite(store.sqlite, write.deploymentId, write.operationId)).toBe(3);
    expect(readDeploymentControl(store.sqlite, write.deploymentId)).toMatchObject({ version: 3, mode: "stopped" });
  });
});

describe("StudioDevStore.checkReadiness: studio_run_checkpoints", () => {
  it("a store without the table reads needs-migration, then ready after migrate(), with its runs as they were", async () => {
    const location = await liveStore();
    const runs = () => withDb(location, (db) => db.prepare("SELECT * FROM studio_runs ORDER BY id").all());
    const before = await runs();
    await withDb(location, (db) => db.exec("DROP TABLE studio_run_checkpoints"));
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["table studio_run_checkpoints"] });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await runs()).toEqual(before);
  });
});

describe("the schema setup is pinned to SCHEMA_VERSION", () => {
  it("changing the schema DDL without bumping SCHEMA_VERSION fails", async () => {
    const { version, fingerprint } = await studioSchemaFingerprint();
    expect(
      { version, fingerprint },
      "schema changed: an additive change re-pins PINNED and adds a readiness test; any other change also bumps SCHEMA_VERSION in packages/studio/src/store/dev-store.ts"
    ).toEqual(PINNED);
  });

  it("a callable Array.prototype.toJSON does not change the fingerprint", async () => {
    const polluted = await (async () => {
      Object.defineProperty(Array.prototype, "toJSON", { value: () => "polluted", configurable: true, writable: true });
      try {
        return await studioSchemaFingerprint();
      } finally {
        Reflect.deleteProperty(Array.prototype, "toJSON");
      }
    })();
    expect(polluted).toEqual(PINNED);
  });

  it("a checkpointed, closed store reads ready and checking it leaves no -wal or -shm file and an unchanged file", async () => {
    const location = await closedStore();
    const before = readFileSync(location);
    const listing = readdirSync(path.dirname(location)).sort();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(readdirSync(path.dirname(location)).sort()).toEqual(listing);
    expect(readFileSync(location).equals(before)).toBe(true);
  });

  it("an older closed store reads needs-migration and names what is missing", async () => {
    const location = await closedStore((db) => { db.exec("ALTER TABLE studio_chat_starts DROP COLUMN incarnation"); });
    // The mutation connection was the last one: the store is closed again.
    expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
    const before = readFileSync(location);
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["column studio_chat_starts.incarnation"] });
    expect(readdirSync(path.dirname(location)).some((name) => name.endsWith("-wal") || name.endsWith("-shm"))).toBe(false);
    expect(readFileSync(location).equals(before)).toBe(true);
  });
});

describe("StudioDevStore.checkReadiness: studio_projects.stamp_json", () => {
  it("a store without studio_projects.stamp_json reads needs-migration naming exactly that column, then ready after migrate(), with its projects kept", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      db.prepare("INSERT INTO studio_projects (id, name, description, actor, created_at) VALUES (?, ?, ?, ?, ?)").run("project_1", "support", null, "alice", "2026-01-01T00:00:00.000Z");
      db.exec("ALTER TABLE studio_projects DROP COLUMN stamp_json");
    });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["column studio_projects.stamp_json"] });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await withDb(location, (db) => db.prepare("SELECT id, name, stamp_json FROM studio_projects").all())).toEqual([{ id: "project_1", name: "support", stamp_json: null }]);
  });
});

describe("StudioDevStore.checkReadiness: per-scope project names", () => {
  it("a store with table-wide unique project names reads needs-migration, then ready after migrate(), with its projects, positions and run tags kept", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      db.prepare(
        "INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("run-1", "flow", "succeeded", 1, "trace-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "{}", "{}", "[]", "[]");
      db.exec("DROP TABLE studio_run_projects; DROP TABLE studio_projects");
      db.exec(`
        CREATE TABLE studio_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, actor TEXT NOT NULL, created_at TEXT NOT NULL, stamp_json TEXT);
        CREATE INDEX studio_projects_by_created ON studio_projects (created_at);
        CREATE TABLE studio_run_projects (run_id TEXT PRIMARY KEY REFERENCES studio_runs(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE);
        CREATE INDEX studio_run_projects_by_project ON studio_run_projects (project_id);
      `);
      const insert = db.prepare("INSERT INTO studio_projects (id, name, description, actor, created_at, stamp_json) VALUES (?, ?, ?, ?, ?, ?)");
      insert.run("project_1", "support", null, "alice", "2026-01-01T00:00:00.000Z", JSON.stringify({ owner: "alice" }));
      insert.run("project_2", "legacy", "old", "bob", "2026-01-02T00:00:00.000Z", null);
      db.prepare("INSERT INTO studio_run_projects (run_id, project_id) VALUES (?, ?)").run("run-1", "project_1");
    });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration", missing: ["index studio_projects_live_name_per_scope", "column studio_projects.stamp_key", "column studio_projects.deleted_at", "column studio_projects.purged_at"]
    });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await withDb(location, (db) => db.prepare("SELECT rowid AS position, id, name, stamp_json, stamp_key FROM studio_projects ORDER BY rowid").all())).toEqual([
      { position: 1, id: "project_1", name: "support", stamp_json: JSON.stringify({ owner: "alice" }), stamp_key: JSON.stringify([["owner", "alice"]]) },
      { position: 2, id: "project_2", name: "legacy", stamp_json: null, stamp_key: "" }
    ]);
    expect(await withDb(location, (db) => db.prepare("SELECT run_id, project_id FROM studio_run_projects").all())).toEqual([{ run_id: "run-1", project_id: "project_1" }]);
    // Names are now unique within a stamp key: the same name in another scope inserts, a duplicate in one scope does not.
    await withDb(location, (db) => {
      const insert = db.prepare("INSERT INTO studio_projects (id, name, actor, created_at, stamp_json, stamp_key) VALUES (?, ?, ?, ?, ?, ?)");
      insert.run("project_3", "support", "bob", "2026-01-03T00:00:00.000Z", JSON.stringify({ owner: "bob" }), JSON.stringify([["owner", "bob"]]));
      expect(() => insert.run("project_4", "support", "bob", "2026-01-03T00:00:00.000Z", JSON.stringify({ owner: "bob" }), JSON.stringify([["owner", "bob"]]))).toThrow(/UNIQUE/u);
    });
  });
});

describe("StudioDevStore.checkReadiness: studio_projects.deleted_at", () => {
  it("a store without studio_projects.deleted_at and its per-scope name index reads needs-migration, then ready after migrate(), with its projects live and a deleted name free", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      db.exec("DROP INDEX studio_projects_live_name_per_scope; ALTER TABLE studio_projects DROP COLUMN deleted_at");
      db.exec("CREATE UNIQUE INDEX studio_projects_name_per_scope ON studio_projects (stamp_key, name)");
      db.prepare("INSERT INTO studio_projects (id, name, actor, created_at) VALUES (?, ?, ?, ?)").run("project_1", "support", "alice", "2026-01-01T00:00:00.000Z");
    });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration", missing: ["index studio_projects_live_name_per_scope", "column studio_projects.deleted_at"]
    });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    await withDb(location, (db) => {
      expect(db.prepare("SELECT id, deleted_at FROM studio_projects").all()).toEqual([{ id: "project_1", deleted_at: null }]);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'studio_projects_name_per_scope'").get()).toBeUndefined();
      db.prepare("UPDATE studio_projects SET deleted_at = ? WHERE id = ?").run("2026-01-02T00:00:00.000Z", "project_1");
      db.prepare("INSERT INTO studio_projects (id, name, actor, created_at) VALUES (?, ?, ?, ?)").run("project_2", "support", "alice", "2026-01-03T00:00:00.000Z");
    });
  });
});

describe("StudioDevStore.checkReadiness: studio_projects.purged_at", () => {
  it("a store without studio_projects.purged_at reads needs-migration naming exactly that column, then ready after migrate(), with its live and deleted projects kept", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      const insert = db.prepare("INSERT INTO studio_projects (id, name, actor, created_at, deleted_at) VALUES (?, ?, ?, ?, ?)");
      insert.run("project_1", "support", "alice", "2026-01-01T00:00:00.000Z", null);
      insert.run("project_2", "legacy", "bob", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z");
      db.exec("ALTER TABLE studio_projects DROP COLUMN purged_at");
    });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["column studio_projects.purged_at"] });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await withDb(location, (db) => db.prepare("SELECT id, name, deleted_at, purged_at FROM studio_projects ORDER BY id").all())).toEqual([
      { id: "project_1", name: "support", deleted_at: null, purged_at: null },
      { id: "project_2", name: "legacy", deleted_at: "2026-01-03T00:00:00.000Z", purged_at: null }
    ]);
  });
});

describe("StudioDevStore.checkReadiness: studio_annotation_queues.stamp_json", () => {
  it("a store without studio_annotation_queues.stamp_json reads needs-migration naming exactly that column, then ready after migrate(), with its queues kept", async () => {
    const location = await liveStore();
    await withDb(location, (db) => {
      db.prepare("INSERT INTO studio_annotation_queues (id, name, queue_json, created_at) VALUES (?, ?, ?, ?)").run("queue_1", "support", "{}", "2026-01-01T00:00:00.000Z");
      db.exec("ALTER TABLE studio_annotation_queues DROP COLUMN stamp_json");
    });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["column studio_annotation_queues.stamp_json"] });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    expect(await withDb(location, (db) => db.prepare("SELECT id, name, stamp_json FROM studio_annotation_queues").all())).toEqual([{ id: "queue_1", name: "support", stamp_json: null }]);
  });
});
