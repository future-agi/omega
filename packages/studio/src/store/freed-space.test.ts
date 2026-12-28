/** What is deleted leaves the store's file and its log too, also what an older version had left in them. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startStudioServer } from "../server.js";
import { StudioDevStore } from "./dev-store.js";
import { clearOldDeletions, CLEARED_STORE, FreedSpace, giveBackFreedSpace } from "./freed-space.js";

const WORDS = "PASSPORT-X7749120";
let root = "";
let file = "";
const stores: StudioDevStore[] = [];
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "studio-freed-"));
  file = path.join(root, "studio.sqlite");
});
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  rmSync(root, { recursive: true, force: true });
});
const open = async (): Promise<StudioDevStore> => {
  const store = await StudioDevStore.open({ location: file });
  stores.push(store);
  return store;
};
/** How often the words are in the files, with the store open or closed. */
const found = (): number =>
  [file, `${file}-wal`]
    .filter(existsSync)
    .reduce((sum, name) => sum + readFileSync(name).toString("latin1").split(WORDS).length - 1, 0);

const AT = "2026-06-01T12:00:00.000Z";
/** Runs with the words in them, each saved three times, longer each time, as a run in progress is. */
function write(
  store: StudioDevStore,
  ids: readonly string[],
  words = WORDS,
  threadId: string | null = null,
): void {
  for (const id of ids) {
    store.sqlite
      .prepare(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at,
        workflow_json, input_json, steps_json, checkpoints_json) VALUES (?, 'echo', 'succeeded', 1, 't', ?, ?, ?, '{}', ?, '[]', '[]')`)
      .run(id, AT, AT, AT, JSON.stringify({ input: `My passport is ${words}.` }));
    for (const more of ["", " and more".repeat(30), " and much more".repeat(900)]) {
      store.sqlite
        .prepare("UPDATE studio_runs SET steps_json = ? WHERE id = ?")
        .run(JSON.stringify([{ text: `You said ${words}${more}` }]), id);
    }
    store.threads.link({ runId: id, threadId, entryId: "echo", createdAt: AT });
  }
}
const ids = (name: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `${name}-${index}`);
const mark = (store: StudioDevStore | DatabaseSync): unknown =>
  ("sqlite" in store ? store.sqlite : store).prepare("PRAGMA application_id").get()?.application_id;

describe("runs that a person deletes", () => {
  it("are gone from the file and its log a moment later, while the store stays open", async () => {
    const store = await open();
    write(store, ids("private", 12));
    write(store, ids("other", 3), "nothing private");
    expect(found()).toBeGreaterThan(20);
    for (const id of ids("private", 12)) store.deleteRuns([id]);
    await vi.waitFor(() => expect(found()).toBe(0), { timeout: 5_000 });
    expect(store.index.get("other-1")?.status).toBe("succeeded");
    expect(store.sqlite.prepare("PRAGMA freelist_count").get()?.freelist_count).toBe(0);
  });

  it("are gone when the store closes right after the delete", async () => {
    const store = await open();
    write(store, ids("private", 4));
    store.deleteRuns(ids("private", 4));
    store.close();
    expect(found()).toBe(0);
  });

  it("are gone as soon as another program lets go of the log, which the server does not wait for", async () => {
    const store = await open();
    write(store, ids("private", 4));
    const reader = new DatabaseSync(file, { readOnly: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) AS n FROM studio_runs").get();
    try {
      store.deleteRuns(ids("private", 4));
      const began = performance.now();
      expect(giveBackFreedSpace(store.sqlite)).toBe(false);
      expect(performance.now() - began).toBeLessThan(1_000);
      expect(store.sqlite.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(5_000);
      expect(found()).toBeGreaterThan(0);
    } finally {
      reader.exec("COMMIT");
      reader.close();
    }
    await vi.waitFor(() => expect(found()).toBe(0), { timeout: 10_000 });
  });
});

describe("chats that a person deletes", () => {
  it.each([
    [
      "one by one",
      async (call: (method: string, route: string, body?: unknown) => Promise<number>) => {
        for (const id of ids("chat", 3))
          expect(await call("DELETE", `/studio/v1/threads/${id}`)).toBe(200);
      },
    ],
    [
      "several at once",
      async (call: (method: string, route: string, body?: unknown) => Promise<number>) => {
        const request = { threadIds: ids("chat", 3), strategy: "delete" };
        expect(await call("POST", "/studio/v1/threads/prune", request)).toBe(200);
      },
    ],
  ])("are gone from the file with their names and messages, %s", async (_how, remove) => {
    const store = await open();
    for (const [index, id] of ids("chat", 3).entries()) {
      store.threads.create({
        id,
        entryId: "echo",
        name: `About ${WORDS}`,
        metadata: { note: WORDS },
        createdAt: AT,
        updatedAt: AT,
      });
      write(store, ids(`turn-${index}`, 3), WORDS, id);
    }
    const project = {
      name: "p",
      root,
      source: "manifest" as const,
      secretValues: [],
      entries: [],
    };
    const server = await startStudioServer({ project, devStore: store, keepAllRuns: true });
    try {
      expect(found()).toBeGreaterThan(20);
      await remove(async (method, route, body) => {
        const answer = await fetch(server.url + route, {
          method,
          headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return answer.status;
      });
      for (const table of ["studio_threads", "studio_runs"])
        expect(store.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, table).toBe(0);
      await vi.waitFor(() => expect(found()).toBe(0), { timeout: 5_000 });
    } finally {
      await server.close();
    }
  });
});

describe("a store of an older version", () => {
  /** Without the pragma, as versions before it wrote and deleted. */
  async function old(count: number): Promise<StudioDevStore> {
    const store = await open();
    store.sqlite.exec("PRAGMA secure_delete = OFF;");
    store.sqlite.exec("PRAGMA application_id = 0;");
    write(store, ids("private", count));
    write(store, ids("other", 20), "nothing private");
    store.sqlite.exec(`DELETE FROM studio_runs WHERE id LIKE 'private-%'`);
    store.close();
    expect(found()).toBeGreaterThan(count);
    return store;
  }

  it("is cleared when it is opened, once, and keeps its rows and their numbers", async () => {
    await old(12);
    const rows = (db: Pick<DatabaseSync, "prepare">) =>
      db.prepare("SELECT rowid AS at, id FROM studio_runs ORDER BY rowid").all();
    const looker = new DatabaseSync(file, { readOnly: true });
    const before = rows(looker);
    looker.close();
    const store = await open();
    expect(found()).toBe(0);
    expect(rows(store.sqlite)).toEqual(before);
    expect(mark(store)).toBe(CLEARED_STORE);
    const exec = vi.spyOn(store.sqlite, "exec");
    clearOldDeletions(store.sqlite);
    expect(exec).not.toHaveBeenCalled();
  });

  it("is left as it is while another program writes, and cleared the next time", async () => {
    await old(4);
    const store = new DatabaseSync(file);
    const writer = new DatabaseSync(file);
    writer.exec("BEGIN IMMEDIATE");
    try {
      clearOldDeletions(store);
      expect(mark(store)).toBe(0);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    clearOldDeletions(store);
    expect(mark(store)).toBe(CLEARED_STORE);
    store.close();
    expect(found()).toBe(0);
  });
});

describe("a store of an older version that is too large to be written anew", () => {
  async function old(more: string): Promise<DatabaseSync> {
    const raw = new DatabaseSync(file);
    raw.exec(`${more} CREATE TABLE seed (a); DROP TABLE seed; PRAGMA journal_mode = WAL;`);
    raw.close();
    const store = await open();
    store.sqlite.exec("PRAGMA secure_delete = OFF; PRAGMA application_id = 0;");
    store.sqlite.exec("BEGIN");
    write(store, ids("private", 400));
    write(store, ids("other", 3), "nothing private");
    store.sqlite.exec("COMMIT");
    store.sqlite.exec("DELETE FROM studio_runs WHERE id LIKE 'private-%'");
    store.close();
    const db = new DatabaseSync(file);
    db.exec("PRAGMA secure_delete = ON;");
    clearOldDeletions(db, 1);
    expect(mark(db)).toBe(0);
    expect(found()).toBeGreaterThan(400);
    return db;
  }

  it("gives its free pages back in steps while it is in use, and is marked when none is left", async () => {
    const db = await old("PRAGMA auto_vacuum = INCREMENTAL;");
    const before = found();
    const freed = new FreedSpace(db);
    const steps = vi.spyOn(db, "exec");
    freed.clearOld(0);
    await vi.waitFor(() => expect(mark(db)).toBe(CLEARED_STORE), { timeout: 10_000 });
    expect(db.prepare("PRAGMA freelist_count").get()?.freelist_count).toBe(0);
    // Single remains in the gaps of pages in use: under one in fifty here.
    expect(found()).toBeLessThan(before / 50);
    expect(
      steps.mock.calls.flat().filter((sql) => sql.includes("incremental_vacuum")).length,
    ).toBeGreaterThan(2);
    freed.close();
    db.close();
  });

  it("goes on after a restart in the middle, and waits while another program writes", async () => {
    const db = await old("PRAGMA auto_vacuum = INCREMENTAL;");
    const writer = new DatabaseSync(file);
    writer.exec("BEGIN IMMEDIATE");
    const first = new FreedSpace(db);
    first.clearOld(0);
    await new Promise((done) => setTimeout(done, 200));
    expect(mark(db)).toBe(0);
    first.close();
    writer.exec("ROLLBACK");
    writer.close();
    await new Promise((done) => setTimeout(done, 100));
    expect(mark(db)).toBe(0);
    const second = new FreedSpace(db);
    second.clearOld(0);
    await vi.waitFor(() => expect(mark(db)).toBe(CLEARED_STORE), { timeout: 10_000 });
    second.close();
    db.close();
  });

  it("is never marked as cleared when it cannot give its free pages back", async () => {
    const db = await old("PRAGMA auto_vacuum = NONE;");
    const freed = new FreedSpace(db);
    freed.clearOld(0);
    await new Promise((done) => setTimeout(done, 200));
    expect(mark(db)).toBe(0);
    expect(found()).toBeGreaterThan(400);
    freed.close();
    db.close();
  });
});

it("a new store has nothing to clear", async () => {
  expect(mark(await open())).toBe(CLEARED_STORE);
});
