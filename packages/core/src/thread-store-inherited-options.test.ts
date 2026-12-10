import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresThreadStore, type PostgresThreadStoreClient } from "./postgres-thread-store.js";
import { SqliteThreadStore } from "./sqlite-thread-store.js";
import { FileThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

// The file, Postgres and SQLite stores read `directory` and `maxMessages` as ordinary properties, so a value
// inherited from a prototype or answered by a getter is honored the same way in all three stores.
const turns: Message[] = [
  { role: "user", content: "one" },
  { role: "assistant", content: "Answer to one" },
  { role: "user", content: "two" },
  { role: "assistant", content: "Answer to two" }
];

const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-thread-inherited-"));
  directories.push(directory);
  return directory;
}

class InheritedFileOptions {
  constructor(readonly root: string) {}
  get directory(): string { return path.join(this.root, "threads"); }
  get maxMessages(): number { return 2; }
}

describe("thread store options inherited or answered by a getter", () => {
  it("FileThreadStore uses an inherited directory and maxMessages", async () => {
    const root = await scratch();
    const options = Object.create({ directory: root, maxMessages: 2 }) as { directory: string; maxMessages?: number };
    const store = new FileThreadStore(options);
    await store.append("s", turns);
    expect(await store.load("s")).toEqual(turns.slice(2));
  });

  it("FileThreadStore uses a getter directory and maxMessages from a class instance", async () => {
    const root = await scratch();
    const store = new FileThreadStore(new InheritedFileOptions(root));
    await store.append("s", turns);
    expect(await store.load("s")).toEqual(turns.slice(2));
    expect(await new FileThreadStore({ directory: path.join(root, "threads") }).load("s")).toEqual(turns);
  });

  it("PostgresThreadStore limits reads with an inherited or getter maxMessages", async () => {
    for (const make of [
      (client: PostgresThreadStoreClient) => Object.assign(Object.create({ maxMessages: 2 }) as object, { client, createTable: false }),
      (client: PostgresThreadStoreClient) => ({ client, createTable: false, get maxMessages() { return 2; } })
    ]) {
      const queries: { text: string; values: unknown[] | undefined }[] = [];
      const client: PostgresThreadStoreClient = {
        query: async (text, values) => { queries.push({ text, values }); return { rows: [] }; }
      };
      const store = new PostgresThreadStore(make(client) as ConstructorParameters<typeof PostgresThreadStore>[0]);
      await store.load("s");
      expect(queries).toHaveLength(1);
      expect(queries[0]?.text).toContain("LIMIT $2");
      expect(queries[0]?.values).toEqual(["s", 2]);
    }
  });

  it("SqliteThreadStore limits reads with an inherited or getter maxMessages", async () => {
    for (const make of [
      (database: DatabaseSync) => Object.assign(Object.create({ maxMessages: 2 }) as object, { database }),
      (database: DatabaseSync) => ({ database, get maxMessages() { return 2; } })
    ]) {
      const db = new DatabaseSync(":memory:");
      databases.push(db);
      const store = new SqliteThreadStore(make(db) as ConstructorParameters<typeof SqliteThreadStore>[0]);
      await store.append("s", turns);
      expect(await store.load("s")).toEqual(turns.slice(2));
    }
  });

  it("rejects an invalid inherited maxMessages in every store instead of dropping it", async () => {
    const root = await scratch();
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    const client: PostgresThreadStoreClient = { query: async () => ({ rows: [] }) };
    const base = { maxMessages: -1 };
    expect(() => new FileThreadStore(Object.assign(Object.create(base) as object, { directory: root }) as { directory: string })).toThrow(RangeError);
    expect(() => new PostgresThreadStore(Object.assign(Object.create(base) as object, { client }) as { client: PostgresThreadStoreClient })).toThrow(RangeError);
    expect(() => new SqliteThreadStore(Object.assign(Object.create(base) as object, { database: db }) as { database: DatabaseSync })).toThrow(RangeError);
  });
});
