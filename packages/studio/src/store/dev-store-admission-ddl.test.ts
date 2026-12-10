// No schema DDL on a store opened for admission before its own admission CAS committed. openForAdmission opens the store
// for the CAS without any schema setup (core's child checkpoint tables included); migrate() runs the schema setup only in a
// write that first finds this store's own claim (deployment, identity, generation) as the current admission. A store that
// lost the CAS, or whose claim another opener took over before migrate(), refuses and writes nothing.
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { openStudioSqlite, type SqliteConnection } from "./sqlite.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const CHILD_TABLES = ["omega_child_checkpoint_runs", "omega_child_checkpoint_links", "omega_child_checkpoint_items"] as const;
const CHILD_INDEXES = ["omega_child_checkpoint_runs_parent", "omega_child_checkpoint_links_by_child"] as const;

const runtime = (revision: number, suffix = "") => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}${suffix}`, incarnation: `boot-${revision}${suffix}` });

async function withDb<T>(location: string, use: (db: SqliteConnection) => T): Promise<T> {
  const db = await openStudioSqlite(location);
  try { return use(db); } finally { db.close(); }
}

/** Every schema row and every table's columns, as one comparable string. */
function shape(db: SqliteConnection): string {
  const rows = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
  const columns = rows.filter((row) => row.type === "table").map((row) =>
    [String(row.name), db.prepare(`PRAGMA table_info("${String(row.name).replaceAll('"', '""')}")`).all().map((column) => String(column.name))]);
  return JSON.stringify({ rows, columns });
}

const hasColumn = (db: SqliteConnection, table: string, column: string) =>
  db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
const hasObject = (db: SqliteConnection, name: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(name) !== undefined;
const walBytes = (location: string) => existsSync(`${location}-wal`) ? statSync(`${location}-wal`).size : 0;

/**
 * A cleanly closed store as an older revision left it: fully set up, then without a column the current schema adds and
 * without core's child checkpoint tables. Returns its location and its schema shape.
 */
async function olderStore(): Promise<{ readonly location: string; readonly before: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-admission-ddl-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  (await StudioDevStore.open({ location })).close();
  const before = await withDb(location, (db) => {
    db.exec("ALTER TABLE studio_runs DROP COLUMN owner_incarnation");
    for (const table of CHILD_TABLES) db.exec(`DROP TABLE ${table}`);
    return shape(db);
  });
  expect(existsSync(`${location}-wal`)).toBe(false);
  return { location, before };
}

async function admissionStore(location: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.openForAdmission({ location });
  stores.push(store);
  return store;
}

describe("a store opened for admission runs no schema DDL before or outside its own admission claim", () => {
  it("openForAdmission creates no child checkpoint table, writes no WAL content and leaves the schema and main file bytes as they were", async () => {
    const { location, before } = await olderStore();
    const bytes = readFileSync(location);
    const store = await admissionStore(location);
    expect(walBytes(location)).toBe(0);
    expect(shape(store.sqlite)).toBe(before);
    for (const name of [...CHILD_TABLES, ...CHILD_INDEXES]) expect(hasObject(store.sqlite, name)).toBe(false);
    // The child checkpoint store refuses before migrate() rather than creating its tables.
    await expect(store.childCheckpoints.size()).rejects.toThrow(/migrate/);
    expect(walBytes(location)).toBe(0);
    store.close();
    expect(existsSync(`${location}-wal`)).toBe(false);
    expect(readFileSync(location).equals(bytes)).toBe(true);
  });

  it("an opener that loses the CAS runs no DDL, and its migrate() throws and runs no DDL", async () => {
    const { location, before } = await olderStore();
    const a = await admissionStore(location);
    expect(a.revisionOwnership.activate(runtime(1, "a"), 0, 1, 60_000)).toBe(1);
    const b = await admissionStore(location);
    expect(shape(b.sqlite)).toBe(before);
    expect(() => b.revisionOwnership.activate(runtime(1, "b"), 0, 1, 60_000)).toThrow(/Revision ownership lost/);
    expect(shape(b.sqlite)).toBe(before);
    expect(() => b.migrate()).toThrow(/admission claim/);
    expect(shape(b.sqlite)).toBe(before);
    expect(hasColumn(b.sqlite, "studio_runs", "owner_incarnation")).toBe(false);
    expect(b.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = 'dep-1'").get())
      .toEqual({ generation: 1, identity: JSON.stringify(runtime(1, "a")) });
  });

  it("an opener whose claim another opener took over before migrate() throws from migrate() and runs no DDL", async () => {
    const { location, before } = await olderStore();
    const a = await admissionStore(location);
    expect(a.revisionOwnership.activate(runtime(1), 0, 1, 60_000)).toBe(1);
    // The interleaving at the gap between A's CAS and A's migrate(): C takes the next generation through the real API.
    const c = await admissionStore(location);
    expect(c.revisionOwnership.activate(runtime(2), 1, 1, 60_000)).toBe(2);
    expect(shape(a.sqlite)).toBe(before);
    expect(() => a.migrate()).toThrow(/admission claim/);
    expect(shape(a.sqlite)).toBe(before);
    expect(hasColumn(a.sqlite, "studio_runs", "owner_incarnation")).toBe(false);
    await expect(a.childCheckpoints.size()).rejects.toThrow(/migrate/);
    // C holds the current claim: its migrate() brings the store up, child checkpoint tables included.
    c.migrate();
    expect(hasColumn(c.sqlite, "studio_runs", "owner_incarnation")).toBe(true);
    for (const name of [...CHILD_TABLES, ...CHILD_INDEXES]) expect(hasObject(c.sqlite, name)).toBe(true);
    expect(await c.childCheckpoints.size()).toBe(0);
  });

  it("an opener with an expired admission lease refuses migrate() and writes nothing", async () => {
    const { location, before } = await olderStore();
    const store = await admissionStore(location);
    const owner = runtime(1);
    expect(store.revisionOwnership.activate(owner, 0, 1, 60_000)).toBe(1);
    expect(store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(JSON.stringify(owner)).changes).toBe(1);
    const wal = readFileSync(`${location}-wal`);
    expect(() => store.migrate()).toThrow(/admission claim.*live lease/);
    expect(shape(store.sqlite)).toBe(before);
    expect(readFileSync(`${location}-wal`).equals(wal)).toBe(true);
    await expect(store.childCheckpoints.size()).rejects.toThrow(/migrate/);
  });

  it("migrate() rolls back when the admission lease expires after child checkpoint DDL", async () => {
    const { location, before } = await olderStore();
    const store = await admissionStore(location);
    const owner = runtime(1);
    expect(store.revisionOwnership.activate(owner, 0, 1, 60_000)).toBe(1);
    const exec = store.sqlite.exec.bind(store.sqlite);
    const spy = vi.spyOn(store.sqlite, "exec").mockImplementation((sql) => {
      exec(sql);
      if (sql.includes(`CREATE TABLE IF NOT EXISTS ${CHILD_TABLES[2]}`)) {
        expect(store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(JSON.stringify(owner)).changes).toBe(1);
      }
    });
    try {
      expect(() => store.migrate()).toThrow(/admission claim.*live lease/);
    } finally { spy.mockRestore(); }
    expect(shape(store.sqlite)).toBe(before);
    await expect(store.childCheckpoints.size()).rejects.toThrow(/migrate/);
    store.migrate();
    expect(await store.childCheckpoints.size()).toBe(0);
  });

  it("migrate() refuses an unsupported schema version without exposing it", async () => {
    const { location, before } = await olderStore();
    const store = await admissionStore(location);
    expect(store.revisionOwnership.activate(runtime(1), 0, 1, 60_000)).toBe(1);
    const sentinel = "<unsupported migration version>";
    store.sqlite.prepare("UPDATE studio_meta SET value = ? WHERE key = 'schema_version'").run(`${sentinel}\n`.repeat(80));
    let error: unknown;
    try { store.migrate(); } catch (caught) { error = caught; }
    expect(error).toHaveProperty("message", expect.not.stringContaining(sentinel));
    expect(error).toHaveProperty("message", expect.stringContaining("expects 1"));
    expect(JSON.stringify(error)).not.toContain(sentinel);
    expect(error).not.toHaveProperty("cause");
    expect(shape(store.sqlite)).toBe(before);
  });

  it("an opener with no claim at all refuses migrate() and runs no DDL", async () => {
    const { location, before } = await olderStore();
    const store = await admissionStore(location);
    expect(() => store.migrate()).toThrow(/admission claim/);
    expect(shape(store.sqlite)).toBe(before);
  });

  it("the winner's migrate() after its CAS brings the store up and opens the child checkpoint store, and a second migrate() changes nothing", async () => {
    const { location } = await olderStore();
    const store = await admissionStore(location);
    expect(store.revisionOwnership.activate(runtime(1), 0, 1, 60_000)).toBe(1);
    store.migrate();
    const migrated = shape(store.sqlite);
    expect(hasColumn(store.sqlite, "studio_runs", "owner_incarnation")).toBe(true);
    for (const name of [...CHILD_TABLES, ...CHILD_INDEXES]) expect(hasObject(store.sqlite, name)).toBe(true);
    expect(await store.childCheckpoints.size()).toBe(0);
    store.migrate();
    expect(shape(store.sqlite)).toBe(migrated);
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });
});
