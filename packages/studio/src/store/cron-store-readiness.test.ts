// A version 1 store made before the cron enabled time, the firing claimant and the cron process table reads needs-migration,
// names each by shape, and reads ready after migrate(), with its crons and firings kept.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { openStudioSqlite, type SqliteConnection } from "./sqlite.js";

/** The admission CAS that migrate() on a store opened for admission requires first: this store's runtime takes generation 1. */
const claim = (store: StudioDevStore) =>
  store.revisionOwnership.activate({ deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" }, 0, 1, 60_000);

const dirs: string[] = [];
const open: StudioDevStore[] = [];
afterEach(async () => {
  open.splice(0).forEach((store) => store.close());
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function withDb<T>(location: string, use: (db: SqliteConnection) => T): Promise<T> {
  const db = await openStudioSqlite(location);
  try { return use(db); } finally { db.close(); }
}

describe("a store from before the cron store parity objects", () => {
  it("reads needs-migration, then ready after migrate(), with its crons and firings kept", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-cron-store-readiness-"));
    dirs.push(dir);
    const location = path.join(dir, "studio.sqlite");
    open.push(await StudioDevStore.open({ location }));
    await withDb(location, (db) => {
      db.prepare(
        "INSERT INTO studio_crons (id, entry_id, schedule, timezone, request_json, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("cron-1", "entry-1", "*/5 * * * *", "UTC", '{"input":"ping"}', "2026-01-01T00:00:00.000Z", "alice", "2026-01-01T00:00:00.000Z");
      db.prepare("INSERT INTO studio_cron_firings (cron_id, scheduled_at, idempotency_key, state, created_at) VALUES (?, ?, ?, 'claimed', ?)")
        .run("cron-1", "2026-01-01T00:05:00.000Z", "cron-1:2026-01-01T00:05:00.000Z", "2026-01-01T00:05:00.000Z");
      db.exec("ALTER TABLE studio_crons DROP COLUMN enabled_at");
      db.exec("ALTER TABLE studio_cron_firings DROP COLUMN claimant");
      db.exec("DROP TABLE studio_cron_processes");
    });
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration",
      missing: expect.arrayContaining(["table studio_cron_processes", "column studio_crons.enabled_at", "column studio_cron_firings.claimant"])
    });
    const store = await StudioDevStore.openForAdmission({ location });
    open.push(store);
    claim(store);
    store.migrate();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
    await withDb(location, (db) => {
      expect(db.prepare("SELECT id, enabled_at, created_at FROM studio_crons").all()).toEqual([
        { id: "cron-1", enabled_at: "2026-01-01T00:00:00.000Z", created_at: "2026-01-01T00:00:00.000Z" }
      ]);
      expect(db.prepare("SELECT cron_id, claimant FROM studio_cron_firings").all()).toEqual([{ cron_id: "cron-1", claimant: null }]);
      expect(db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
    });
  });
});
