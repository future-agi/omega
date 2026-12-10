// StudioDevStore.openForAdmission: the open mode the admission CAS runs on. It never runs schema setup (so a candidate
// whose CAS fails has changed nothing in the shared store); migrate() runs it only after the CAS succeeded.
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { openStudioSqlite, type SqliteConnection } from "./sqlite.js";

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, lstatSync: vi.fn(real.lstatSync) };
});

/** The admission CAS that migrate() on a store opened for admission requires first: this store's runtime takes generation 1. */
const claim = (store: StudioDevStore) =>
  store.revisionOwnership.activate({ deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" }, 0, 1, 60_000);

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function file(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-admission-open-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

/** A store as an older revision left it: fully set up, then without the columns a newer schema adds under the same version. */
async function olderStore(): Promise<string> {
  const location = await file();
  (await StudioDevStore.open({ location })).close();
  await withDb(location, (db) => {
    db.exec("ALTER TABLE studio_runs DROP COLUMN owner_incarnation");
    db.exec("ALTER TABLE studio_chat_starts DROP COLUMN incarnation");
  });
  return location;
}

async function withDb<T>(location: string, use: (db: SqliteConnection) => T): Promise<T> {
  const db = await openStudioSqlite(location);
  try { return use(db); } finally { db.close(); }
}

const columns = (location: string, table: string) =>
  withDb(location, (db) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => String(column.name)));

describe("StudioDevStore.openForAdmission", () => {
  it("openForAdmission on an older store (missing a column the current schema adds) changes no schema and no bytes", async () => {
    const location = await olderStore();
    const before = readFileSync(location);
    const store = await StudioDevStore.openForAdmission({ location });
    expect(store.revisionOwnership).toBeDefined();
    store.close();
    expect(existsSync(`${location}-wal`)).toBe(false);
    expect(await columns(location, "studio_runs")).not.toContain("owner_incarnation");
    expect(await columns(location, "studio_chat_starts")).not.toContain("incarnation");
    expect(readFileSync(location).equals(before)).toBe(true);
  });

  it("migrate() after openForAdmission brings the store to the current schema", async () => {
    const location = await olderStore();
    const store = await StudioDevStore.openForAdmission({ location });
    claim(store);
    store.migrate();
    store.migrate();
    store.close();
    expect(await columns(location, "studio_runs")).toContain("owner_incarnation");
    expect(await columns(location, "studio_chat_starts")).toContain("incarnation");
  });

  it("openForAdmission refuses a store missing the admission tables and writes nothing", async () => {
    const location = await olderStore();
    await withDb(location, (db) => db.exec("DROP TABLE studio_admission_floor"));
    const before = readFileSync(location);
    await expect(StudioDevStore.openForAdmission({ location })).rejects.toThrow(/not ready for admission.*studio_admission_floor/);
    expect(readFileSync(location).equals(before)).toBe(true);
    const missingFile = await file();
    await expect(StudioDevStore.openForAdmission({ location: missingFile })).rejects.toThrow(/not ready for admission/);
    expect(existsSync(missingFile)).toBe(false);
    await expect(StudioDevStore.openForAdmission({ location: ":memory:" })).rejects.toThrow(/not :memory:/);
  });

  it("plain open still migrates as before", async () => {
    const location = await olderStore();
    (await StudioDevStore.open({ location })).close();
    expect(await columns(location, "studio_runs")).toContain("owner_incarnation");
    expect(await columns(location, "studio_chat_starts")).toContain("incarnation");
  });

  it("openForAdmission refuses a journal_mode=delete store and leaves it byte-identical and still in delete mode", async () => {
    // A store with every admission object, only not in WAL mode: the refusal must be about the mode, before any writer open.
    const full = await file();
    (await StudioDevStore.open({ location: full })).close();
    await withDb(full, (db) => { db.exec("PRAGMA journal_mode = DELETE"); });
    for (const target of [full]) {
      const before = readFileSync(target);
      const listing = readdirSync(path.dirname(target)).sort();
      await expect(StudioDevStore.openForAdmission({ location: target })).rejects.toThrow(/WAL|nothing was written/);
      expect(readFileSync(target).equals(before)).toBe(true);
      expect(readdirSync(path.dirname(target)).sort()).toEqual(listing);
      const raw = new Uint8Array(before);
      expect([raw[18], raw[19]]).toEqual([1, 1]);
    }
  });

  it("openForAdmission refuses a zero-byte file and a non-SQLite file and leaves them unchanged", async () => {
    const empty = await file();
    writeFileSync(empty, "");
    const junk = await file();
    writeFileSync(junk, "this is not a database, and must stay exactly as it is\n");
    for (const target of [empty, junk]) {
      const before = readFileSync(target);
      const listing = readdirSync(path.dirname(target)).sort();
      await expect(StudioDevStore.openForAdmission({ location: target })).rejects.toThrow(/nothing was written/);
      expect(readFileSync(target).equals(before)).toBe(true);
      expect(readdirSync(path.dirname(target)).sort()).toEqual(listing);
    }
  });

  it("openForAdmission never creates a missing file", async () => {
    const location = await file();
    await expect(StudioDevStore.openForAdmission({ location })).rejects.toThrow(/nothing was written/);
    expect(existsSync(location)).toBe(false);
    const nested = path.join(path.dirname(location), "absent", "studio.sqlite");
    await expect(StudioDevStore.openForAdmission({ location: nested })).rejects.toThrow(/nothing was written/);
    expect(existsSync(path.dirname(nested))).toBe(false);
  });

  it("openForAdmission reports a filesystem error without exposing the store path", async () => {
    const blocker = await file();
    writeFileSync(blocker, "not a directory");
    const location = path.join(blocker, "studio.sqlite");
    const error = await StudioDevStore.openForAdmission({ location }).catch((error: unknown) => error);
    expect(error).toHaveProperty("message", expect.not.stringContaining(path.dirname(blocker)));
    expect(JSON.stringify(error)).not.toContain(path.dirname(blocker));
    expect(error).toMatchObject({ code: "ENOTDIR", errno: expect.any(Number) });
  });

  it.each([
    { code: "ERR_ACCESS_DENIED", errno: undefined },
    { code: "ERR_INVALID_ARG_VALUE", errno: "not a number" },
    { code: undefined, errno: undefined }
  ])("openForAdmission sanitizes a stat failure with code $code", async ({ code, errno }) => {
    const location = await file();
    const sentinel = "/private/synthetic-store.sqlite";
    const denied = Object.assign(new Error(`Cannot stat ${sentinel}`, { cause: new Error(sentinel) }), { code, errno, resource: sentinel });
    vi.mocked(lstatSync).mockImplementationOnce(() => { throw denied; });

    const error = await StudioDevStore.openForAdmission({ location }).catch((error: unknown) => error);
    expect(error).toHaveProperty("message", expect.not.stringContaining(sentinel));
    expect(error).toHaveProperty("message", expect.stringContaining("not ready for admission"));
    expect(JSON.stringify(error)).not.toContain(sentinel);
    expect(error).not.toHaveProperty("cause");
    expect(error).not.toHaveProperty("resource");
    expect(error).not.toHaveProperty("errno");
    if (code !== undefined) expect(error).toHaveProperty("code", code);
  });

  it("openForAdmission refuses a store whose revision ownership version row is not the supported one", async () => {
    const location = await file();
    (await StudioDevStore.open({ location })).close();
    await withDb(location, (db) => { db.exec("UPDATE studio_revision_ownership SET version = '1'"); });
    await expect(StudioDevStore.openForAdmission({ location })).rejects.toThrow(/ownership/);
  });
});

describe("StudioDevStore file errors", () => {
  it.each([
    ["openCandidate", StudioDevStore.openCandidate],
    ["prepareExistingManaged", ({ location }: { location: string }) =>
      StudioDevStore.prepareExistingManaged({ location, deploymentId: "dep-1", mode: "live" })]
  ] as const)("%s retains the missing file code without exposing the store path", async (_name, openStore) => {
    const location = await file();
    const dir = path.dirname(location);
    const error = await openStore({ location }).catch((error: unknown) => error);
    expect(error).toHaveProperty("message", expect.not.stringContaining(dir));
    expect(JSON.stringify(error)).not.toContain(dir);
    expect(error).toMatchObject({ code: "ENOENT", errno: expect.any(Number) });
  });

  it("open refuses an invalid store file without exposing the store path", async () => {
    const location = path.dirname(await file());
    const error = await StudioDevStore.open({ location }).catch((error: unknown) => error);
    expect(error).toHaveProperty("message", expect.not.stringContaining(location));
    expect(JSON.stringify(error)).not.toContain(location);
    expect(error).toMatchObject({ code: "store_unreadable" });
  });

  it("open retains the filesystem code without exposing the store path", async () => {
    const blocker = await file();
    writeFileSync(blocker, "not a directory");
    const location = path.join(blocker, "nested", "studio.sqlite");
    const error = await StudioDevStore.open({ location }).catch((error: unknown) => error);
    expect(error).toHaveProperty("message", expect.not.stringContaining(path.dirname(blocker)));
    expect(JSON.stringify(error)).not.toContain(path.dirname(blocker));
    expect(error).toMatchObject({ code: "ENOTDIR", errno: expect.any(Number) });
  });
});
