// The run-store copy a managed adoption takes before its bootstrap migrates the shared store, run as the helper
// container runs it (`node -e SCRIPT <mode> <dir>`), on a real SQLite store in a scratch directory.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RUN_STORE_COPY_DIR, RUN_STORE_COPY_SCRIPT, RUN_STORE_FILES } from "./run-store-copy.js";

type Db = { exec(sql: string): void; prepare(sql: string): { all(...values: unknown[]): unknown[]; run(...values: unknown[]): unknown }; close(): void };
const moduleName = "node:sqlite";
const open = async (file: string): Promise<Db> => new ((await import(moduleName)) as { DatabaseSync: new (location: string) => Db }).DatabaseSync(file);
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
let dir: string;
const store = () => path.join(dir, "studio.sqlite");
const run = (mode: string) => execFileSync(process.execPath, ["-e", RUN_STORE_COPY_SCRIPT, mode, dir], { stdio: "pipe" });
const bytes = () => Object.fromEntries(RUN_STORE_FILES.map(name => [name, existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name)).toString("base64") : null]));
const shape = async () => {
  const db = await open(store());
  try {
    const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
    const rows = Object.fromEntries((schema as { type: string; name: string }[]).filter(item => item.type === "table")
      .map(item => [item.name, db.prepare(`SELECT * FROM "${item.name}" ORDER BY rowid`).all()]));
    return { schema, rows };
  } finally { db.close(); }
};
// An older store as a never-managed revision left it: WAL mode, data in a table the newer image rebuilds.
const olderStore = async () => {
  const db = await open(store());
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE studio_run_notices (run_id TEXT PRIMARY KEY, notice TEXT); CREATE TABLE studio_runs (id TEXT PRIMARY KEY, status TEXT);");
  for (let i = 0; i < 20; i += 1) db.prepare("INSERT INTO studio_runs VALUES (?, ?)").run(`run-${i}`, i % 2 ? "done" : "failed");
  db.prepare("INSERT INTO studio_run_notices VALUES (?, ?)").run("run-1", "kept");
  db.close();
};
// What a newer bootstrap does before it is admitted: additive columns, new tables and a non-additive rebuild.
const migrate = async () => {
  const db = await open(store());
  db.exec(`ALTER TABLE studio_runs ADD COLUMN owner_incarnation TEXT; CREATE TABLE studio_admission (deployment_id TEXT PRIMARY KEY, generation INTEGER NOT NULL);
    CREATE TABLE notices_new (run_id TEXT, notice TEXT, kind TEXT); INSERT INTO notices_new SELECT run_id, notice, 'legacy' FROM studio_run_notices;
    DROP TABLE studio_run_notices; ALTER TABLE notices_new RENAME TO studio_run_notices; INSERT INTO studio_admission VALUES ('fixture', 1);`);
  db.prepare("INSERT INTO studio_runs VALUES (?, ?, ?)").run("run-new", "running", "candidate");
  db.close();
};
beforeEach(async () => { await mkdir(SCRATCH, { recursive: true }); dir = await mkdtemp(path.join(SCRATCH, "run-store-copy-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("STORE-COPY-RESTORES-SCHEMA-AND-ROWS: after a bootstrap migrated the store, restore puts back byte-identical files, schema and rows", async () => {
  await olderStore();
  const before = bytes(), beforeShape = await shape();
  const settled = bytes(); // reading through SQLite may checkpoint; compare against the bytes the copy is taken from
  run("save");
  expect(existsSync(path.join(dir, RUN_STORE_COPY_DIR, "complete.json"))).toBe(true);
  await migrate();
  expect(await shape()).not.toEqual(beforeShape);
  run("restore");
  expect(bytes()).toEqual(settled);
  expect(await shape()).toEqual(beforeShape);
  expect(before["studio.sqlite"]).not.toBeNull();
  expect(existsSync(path.join(dir, RUN_STORE_COPY_DIR))).toBe(false);
});

it("STORE-COPY-KEEPS-MODE: restored files keep the old store's file mode", async () => {
  await olderStore();
  const mode = lstatSync(store()).mode & 0o777;
  run("save");
  await migrate();
  run("restore");
  expect(lstatSync(store()).mode & 0o777).toBe(mode);
});

it("STORE-COPY-ABSENT-STORE: a deployment that had no store gets none back (the bootstrap's new store is removed)", async () => {
  run("save");
  await olderStore();
  run("restore");
  for (const name of RUN_STORE_FILES) expect(existsSync(path.join(dir, name))).toBe(false);
});

it("STORE-COPY-REFUSES-SYMLINK: a store file that is not a regular file is refused, and no complete copy is written", async () => {
  writeFileSync(path.join(dir, "elsewhere"), "x");
  symlinkSync(path.join(dir, "elsewhere"), store());
  expect(() => run("save")).toThrow();
  expect(existsSync(path.join(dir, RUN_STORE_COPY_DIR, "complete.json"))).toBe(false);
});

it("STORE-COPY-RESTORE-NEEDS-A-COMPLETE-COPY: without one, restore fails and leaves the current store untouched", async () => {
  await olderStore();
  const current = bytes();
  expect(() => run("restore")).toThrow();
  expect(bytes()).toEqual(current);
});

it("STORE-COPY-NEVER-OVERWRITES-A-COMPLETE-COPY: a second save while an earlier copy was never restored fails and keeps that copy", async () => {
  await olderStore();
  run("save");
  const copy = readFileSync(path.join(dir, RUN_STORE_COPY_DIR, "studio.sqlite")).toString("base64");
  await migrate();
  expect(() => run("save")).toThrow();
  expect(readFileSync(path.join(dir, RUN_STORE_COPY_DIR, "studio.sqlite")).toString("base64")).toBe(copy);
});

it("STORE-COPY-DISCARD: discard removes the copy and leaves the store", async () => {
  await olderStore();
  run("save");
  await migrate();
  const current = bytes();
  run("discard");
  expect(existsSync(path.join(dir, RUN_STORE_COPY_DIR))).toBe(false);
  expect(bytes()).toEqual(current);
});
