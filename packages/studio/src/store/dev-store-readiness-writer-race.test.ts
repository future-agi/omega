// StudioDevStore.checkReadiness against a writer that opens, commits or closes the store while readiness reads it. The
// interleaving is injected at the exact gap through a wrapped node:sqlite DatabaseSync: a hook runs inside the constructor
// of the readiness connection (after every side-file check, right before SQLite opens the file) or at its first schema
// read, and opens a real writer connection there, synchronously.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";

type Hook = () => void;
const seam = vi.hoisted(() => ({
  /** Runs once, inside the constructor of the next immutable (cleanly closed store) connection, before SQLite opens it. */
  atImmutableOpen: undefined as Hook | undefined,
  /** Runs once, inside the constructor of the next read-only (live store) connection, before SQLite opens it. */
  atReadOnlyOpen: undefined as Hook | undefined,
  /** Runs once, when a readiness connection (immutable or read-only) first prepares a read of sqlite_schema. */
  atSchemaRead: undefined as Hook | undefined
}));

vi.mock("node:sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:sqlite")>();
  const take = (name: "atImmutableOpen" | "atReadOnlyOpen" | "atSchemaRead"): Hook | undefined => {
    const hook = seam[name];
    seam[name] = undefined;
    return hook;
  };
  class HookedDatabaseSync extends actual.DatabaseSync {
    readonly #reader: boolean;
    constructor(location: string, options?: { readOnly?: boolean; timeout?: number }) {
      const immutable = typeof location === "string" && location.includes("immutable=1");
      if (immutable) take("atImmutableOpen")?.();
      else if (options?.readOnly === true) take("atReadOnlyOpen")?.();
      super(location, options);
      this.#reader = immutable || options?.readOnly === true;
    }
    override prepare(sql: string) {
      if (this.#reader && sql.includes("sqlite_schema")) take("atSchemaRead")?.();
      return super.prepare(sql);
    }
  }
  return { ...actual, DatabaseSync: HookedDatabaseSync };
});

// The original constructor: the writer connections the hooks open are not wrapped.
const { DatabaseSync } = await vi.importActual<typeof import("node:sqlite")>("node:sqlite");

const dirs: string[] = [];
const connections: { close(): void }[] = [];
afterEach(async () => {
  seam.atImmutableOpen = seam.atReadOnlyOpen = seam.atSchemaRead = undefined;
  for (const connection of connections.splice(0).reverse()) {
    try { connection.close(); } catch { /* closed by the test already */ }
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function file(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-readiness-race-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

/** A current store, cleanly closed: every connection closed, so SQLite checkpointed and removed -wal and -shm. */
async function closedStore(): Promise<string> {
  const location = await file();
  (await StudioDevStore.open({ location })).close();
  expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
  return location;
}

/**
 * Opens a writer on the store in WAL mode and commits a schema change that makes the store an older shape (creator_scope is
 * a column the current schema adds), so the true answer is needs-migration. The writer stays open, so the commit stays in
 * the WAL and the main file keeps the old pages.
 */
function writerDropsCreatorScope(location: string): void {
  const writer = new DatabaseSync(location, { timeout: 5_000 });
  connections.push(writer);
  writer.exec("PRAGMA journal_mode = WAL;");
  writer.exec("ALTER TABLE studio_crons DROP COLUMN creator_scope;");
}

const writerReason = { state: "refused", reason: expect.stringMatching(/writer/) };

describe("StudioDevStore.checkReadiness with a writer racing the readiness read", () => {
  it("a writer that opens a cleanly closed store between the side-file checks and the immutable open makes readiness refuse, not read ready from the stale main file", async () => {
    const location = await closedStore();
    let ran = false;
    seam.atImmutableOpen = () => {
      writerDropsCreatorScope(location);
      ran = true;
    };
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(ran).toBe(true);
    expect(readiness).toEqual(writerReason);
    expect(readiness.state).not.toBe("ready");
    // The writer's change is real: once the race is over the store reads as the older shape it is.
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["column studio_crons.creator_scope"] });
  });

  it("the writer race leaves the store bytes as the writer left them: readiness writes nothing", async () => {
    const location = await closedStore();
    let main: Buffer | undefined, wal: Buffer | undefined, listing: string[] | undefined;
    seam.atImmutableOpen = () => {
      writerDropsCreatorScope(location);
      main = readFileSync(location);
      wal = readFileSync(`${location}-wal`);
      listing = readdirSync(path.dirname(location)).sort();
    };
    expect(await StudioDevStore.checkReadiness({ location })).toEqual(writerReason);
    expect(main).toBeDefined();
    expect(readFileSync(location).equals(main!)).toBe(true);
    expect(readFileSync(`${location}-wal`).equals(wal!)).toBe(true);
    expect(readdirSync(path.dirname(location)).sort()).toEqual(listing);
  });

  it("a writer that opens a cleanly closed store during the readiness reads makes readiness refuse", async () => {
    const location = await closedStore();
    let ran = false;
    seam.atSchemaRead = () => {
      writerDropsCreatorScope(location);
      ran = true;
    };
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(ran).toBe(true);
    expect(readiness).toEqual(writerReason);
  });

  it("a writer that opens, commits and closes a cleanly closed store during the readiness reads makes readiness refuse, though the side files are gone again", async () => {
    const location = await closedStore();
    let ran = false;
    seam.atSchemaRead = () => {
      const writer = new DatabaseSync(location, { timeout: 5_000 });
      try {
        writer.exec("PRAGMA journal_mode = WAL;");
        writer.exec("CREATE TABLE race_padding (bytes BLOB); INSERT INTO race_padding VALUES (randomblob(262144));");
        writer.exec("ALTER TABLE studio_crons DROP COLUMN creator_scope;");
      } finally { writer.close(); }
      // The last connection closed: SQLite checkpointed into the main file and removed -wal and -shm.
      expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
      ran = true;
    };
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(ran).toBe(true);
    expect(readiness).toEqual(writerReason);
  });

  it("a live store whose writer commits a new schema version and drops a column between the version read and the shape read gets one answer from one snapshot, not a mixed one", async () => {
    const location = await file();
    const store = await StudioDevStore.open({ location });
    connections.push(store);
    let ran = false;
    seam.atSchemaRead = () => {
      const writer = new DatabaseSync(location, { timeout: 5_000 });
      try {
        writer.exec("BEGIN IMMEDIATE; UPDATE studio_meta SET value = '2' WHERE key = 'schema_version'; ALTER TABLE studio_crons DROP COLUMN creator_scope; COMMIT;");
      } finally { writer.close(); }
      ran = true;
    };
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(ran).toBe(true);
    // The snapshot the version came from is a current store; a version-1 answer listing the column the version-2 commit
    // dropped would mix two states.
    expect(readiness).toEqual({ state: "ready" });
    // After the commit the store has the newer version, and readiness says so.
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "refused", reason: expect.stringMatching(/newer/) });
  });

  it("a live store whose last writer closes it between the side-file checks and the read-only open makes readiness refuse and leaves no -wal or -shm behind", async () => {
    const location = await file();
    const store = await StudioDevStore.open({ location });
    connections.push(store);
    expect(existsSync(`${location}-wal`) && existsSync(`${location}-shm`)).toBe(true);
    let before: Buffer | undefined;
    seam.atReadOnlyOpen = () => {
      store.close();
      expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
      before = readFileSync(location);
    };
    const readiness = await StudioDevStore.checkReadiness({ location });
    expect(before).toBeDefined();
    expect(readiness).toEqual(writerReason);
    expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
    expect(readFileSync(location).equals(before!)).toBe(true);
  });
});
