import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryRecordManager, indexDocuments, type RecordManager } from "./vector-indexing.js";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";

// Resolve inside each named test so a missing SQLite implementation doesn't prevent collection.
const modulePath = "./sqlite-record-manager.js";
const sqlite = () => import(modulePath) as Promise<typeof import("./sqlite-record-manager.js")>;
const databases: DatabaseSync[] = [];
function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  return db;
}
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const namespace = "collection";
const backends = [
  { name: "InMemoryRecordManager", open: (now: () => number) => new InMemoryRecordManager({ namespace, clock: now }) },
  { name: "SqliteRecordManager", open: async (now: () => number) =>
    new (await sqlite()).SqliteRecordManager({ namespace, now, database: database() }) }
];

describe.each(backends)("$name conformance", ({ open }) => {
  it("preserves duplicate existence flags and independently timestamps each group", async () => {
    let time = 10.25;
    const clock = vi.fn(() => time);
    const manager: RecordManager = await open(clock);
    expect(manager.namespace).toBe(namespace);
    expect(await manager.now()).toBe(time);
    clock.mockClear();
    await manager.update(["shared", "other", "shared", "shared"], { groupIds: [null, "B", "B", null], timeAtLeast: time });
    expect(clock).toHaveBeenCalledOnce();
    expect(await manager.exists(["other", "absent", "shared", "other"])).toEqual([true, false, true, true]);
    time = 20.5;
    await manager.update(["shared"], { groupIds: ["B"] });
    expect(await manager.listKeys({ before: 10.25 })).toEqual([]);
    expect(await manager.listKeys({ before: time, groupIds: ["B"] })).toEqual(["other"]);
    expect(await manager.listKeys({ before: time, groupIds: [null] })).toEqual(["shared"]);
    expect(await manager.listKeys({ before: time, allMemberships: true })).toEqual(["other"]);
    expect(await manager.listKeys({ groupIds: ["B"], allMemberships: true })).toEqual(["other"]);
    expect(await manager.listKeys({ groupIds: [null, "B"], allMemberships: true })).toEqual(["shared", "other"]);
    expect(await manager.listKeys({ groupIds: [] })).toEqual([]);
    await manager.deleteKeys(["shared", "other"], { groupIds: [] });
    await manager.deleteKeys(["shared", "other", "missing", "other"], { before: time, groupIds: ["B"] });
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual(["shared"]);
    expect(await manager.listKeys({ groupIds: [null] })).toEqual(["shared"]);
    expect(await manager.exists(["other", "shared"])).toEqual([false, true]);
  });

  it("keeps key insertion order after partial deletion; reinserts a fully deleted key last", async () => {
    const manager = await open(() => 10);
    await manager.update(["z", "a", "z"], { groupIds: ["first", "keep", "keep"] });
    expect(await manager.listKeys({ groupIds: ["keep"] })).toEqual(["z", "a"]);
    await manager.deleteKeys(["z"], { groupIds: ["first"] });
    expect(await manager.listKeys({})).toEqual(["z", "a"]);
    await manager.deleteKeys(["z", "z", "missing"]);
    await manager.update(["z"], { groupIds: ["keep"] });
    expect(await manager.listKeys({})).toEqual(["a", "z"]);
  });

  it("round-trips distinct JavaScript keys and groups, including NULs and lone surrogates", async () => {
    const manager = await open(() => 10);
    const strings = ["k", "k\0x", "k\0y", "k\uD800", "k\uD801", "k\uDC00", "k�", "null"];
    await manager.update(strings, { groupIds: [...strings] });
    await manager.update(["null-group"], { groupIds: [null] });
    expect(await manager.listKeys({})).toEqual([...strings, "null-group"]);
    for (const group of strings) expect(await manager.listKeys({ groupIds: [group] })).toEqual([group]);
    expect(await manager.listKeys({ groupIds: [null] })).toEqual(["null-group"]);
    await manager.deleteKeys(["k\uD800", "k\0x"]);
    expect(await manager.exists(strings)).toEqual([true, false, true, false, true, true, true, true]);
  });

  it("snapshots mutable inputs before yielding and returns detached key lists", async () => {
    const manager = await open(() => 10);
    const keys = ["first"], groupIds = ["source"];
    const pending = manager.update(keys, { groupIds });
    keys[0] = groupIds[0] = "changed";
    await pending;
    const listed = await manager.listKeys({ groupIds: ["source"] });
    expect(listed).toEqual(["first"]);
    listed.push("changed");
    expect(await manager.listKeys({})).toEqual(["first"]);
  });

  it("validates the whole batch, clock floor and finite timestamps before writing", async () => {
    let time = 10;
    const manager = await open(() => time);
    await expect(manager.update(["a"], { groupIds: [] })).rejects.toThrow(TypeError);
    await expect(manager.update(["a", ""], { groupIds: [null, null] })).rejects.toThrow(TypeError);
    await expect(manager.update(["a", "b"], { groupIds: [null, ""] })).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], { groupIds: [null], timeAtLeast: 11 })).rejects.toThrow();
    await expect(manager.update(["a"], { groupIds: [null], timeAtLeast: NaN })).rejects.toThrow(TypeError);
    for (time of [NaN, Infinity, -Infinity]) {
      await expect(manager.now()).rejects.toThrow(TypeError);
      await expect(manager.update(["a"], { groupIds: [null] })).rejects.toThrow(TypeError);
    }
    expect(await manager.listKeys({})).toEqual([]);
  });

  it("ignores inherited options, rejects sparse inputs and leaves invalid deletes unapplied", async () => {
    const manager = await open(() => 10);
    const inherited = new Array<string>(1);
    Object.setPrototypeOf(inherited, { 0: "a" });
    await expect(manager.exists(inherited)).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], { groupIds: new Array<string>(1) })).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], Object.create({ groupIds: [null] }) as { groupIds: null[] })).rejects.toThrow(TypeError);
    await manager.update(["a"], { groupIds: [null] });
    await expect(manager.deleteKeys(["a", ""])).rejects.toThrow(TypeError);
    await expect(manager.deleteKeys(["a"], { before: NaN })).rejects.toThrow(TypeError);
    await expect(manager.deleteKeys(["a"], { groupIds: [null, ""] })).rejects.toThrow(TypeError);
    await expect(manager.listKeys({ allMemberships: "yes" as unknown as boolean })).rejects.toThrow(TypeError);
    expect(await manager.listKeys(Object.create({ before: 0 }) as { before: number })).toEqual(["a"]);
  });
});

describe("SqliteRecordManager storage", () => {
  it("recovers ordered keys and per-group timestamps after closing and reopening the file", async () => {
    const { SqliteRecordManager } = await sqlite();
    const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "record-manager-"));
    try {
      const file = join(dir, "records.sqlite");
      const writer = new DatabaseSync(file);
      try {
        let time = 1;
        const manager = new SqliteRecordManager({ database: writer, namespace, now: () => time });
        await manager.update(["z", "a"], { groupIds: [null, "A"] });
        time = 2;
        await manager.update(["z"], { groupIds: ["B"] });
      } finally { writer.close(); }
      const reader = new DatabaseSync(file);
      try {
        const manager = new SqliteRecordManager({ database: reader, namespace, createTable: false });
        expect(await manager.listKeys({})).toEqual(["z", "a"]);
        expect(await manager.listKeys({ before: 2, groupIds: [null] })).toEqual(["z"]);
        expect(await manager.listKeys({ before: 2, groupIds: ["B"] })).toEqual([]);
        expect(await manager.listKeys({ groupIds: ["B"] })).toEqual(["z"]);
      } finally { reader.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("isolates equal keys across distinct namespaces in one table", async () => {
    const { SqliteRecordManager } = await sqlite();
    const db = database();
    const managers = ["n\uD800", "n\uD801", "n\0a", "n\0b"].map((ns) => new SqliteRecordManager({ database: db, namespace: ns }));
    for (const manager of managers) {
      expect(await manager.exists(["shared"])).toEqual([false]);
      await manager.update(["shared"], { groupIds: [null] });
    }
    await managers[0]!.deleteKeys(["shared"]);
    expect(await managers[0]!.listKeys({})).toEqual([]);
    for (const manager of managers.slice(1)) expect(await manager.listKeys({})).toEqual(["shared"]);
  });

  it("rejects invalid table names and non-boolean createTable before touching SQLite", async () => {
    const { SqliteRecordManager } = await sqlite();
    const db = database();
    for (const table of ["", "9start", "two.names", "records\n", "records; DROP TABLE other", "x".repeat(64)]) {
      expect(() => new SqliteRecordManager({ database: db, namespace, table })).toThrow(TypeError);
    }
    expect(() => new SqliteRecordManager({ database: db, namespace, createTable: "false" as unknown as boolean })).toThrow(TypeError);
    expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
  });

  it("uses the default or a custom table and honors createTable: false", async () => {
    const { SqliteRecordManager, SqliteRecordManagerError } = await sqlite();
    const db = database();
    const table = "Custom_records1";
    await expect((async () => {
      const manager = new SqliteRecordManager({ database: db, namespace, table, createTable: false });
      await manager.update(["a"], { groupIds: [null] });
    })()).rejects.toBeInstanceOf(SqliteRecordManagerError);
    expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
    const custom = new SqliteRecordManager({ database: db, namespace, table });
    await custom.update(["a"], { groupIds: [null] });
    expect(await new SqliteRecordManager({ database: db, namespace, table, createTable: false }).listKeys({})).toEqual(["a"]);
    const defaults = new SqliteRecordManager({ database: db, namespace });
    await defaults.update(["b"], { groupIds: [null] });
    expect(await defaults.listKeys({})).toEqual(["b"]);
    expect(await custom.listKeys({})).toEqual(["a"]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining([table, "omega_index_records"]));
  });

  it.each(["update", "deleteKeys"] as const)("rolls back a mid-batch %s failure and exposes no payload", async (operation) => {
    const { SqliteRecordManager, SqliteRecordManagerError } = await sqlite();
    const db = database();
    const key = "private-record-key", group = "private-record-group", ns = "private-namespace";
    const manager = new SqliteRecordManager({ database: db, namespace: ns });
    const batch = [key, "second"];
    const previous = operation === "update" ? ["prior"] : ["prior", ...batch];
    await manager.update(previous, { groupIds: previous.map(() => group) });
    // Count affected rows, not statements: FAIL leaves prior row changes pending even for bulk SQL.
    db.exec(`CREATE TEMP TABLE writes (n INTEGER NOT NULL);
      INSERT INTO writes VALUES (0);
      CREATE TEMP TRIGGER stop_second BEFORE ${operation === "update" ? "INSERT" : "DELETE"} ON omega_index_records
      BEGIN
        UPDATE writes SET n = n + 1;
        SELECT CASE WHEN (SELECT n FROM writes) = 2 THEN RAISE(FAIL, 'private-driver-detail') END;
      END`);
    const mutate = () => operation === "update" ? manager.update(batch, { groupIds: [group, group] }) : manager.deleteKeys(batch);
    const failure: unknown = await mutate().then(() => undefined, (reason: unknown) => reason);
    expect(failure).toBeInstanceOf(SqliteRecordManagerError);
    expect(failure).toMatchObject({ operation, code: expect.stringMatching(/\S/) });
    expect(failure).not.toHaveProperty("cause");
    for (const value of [String(failure), JSON.stringify(failure), inspect(failure, { showHidden: true })]) {
      for (const secret of [key, group, ns, "private-driver-detail"]) expect(value).not.toContain(secret);
    }
    expect(db.prepare("SELECT n FROM writes").get()).toMatchObject({ n: 0 });
    expect(await manager.listKeys({ groupIds: [group] })).toEqual(previous);
    db.exec("DROP TRIGGER stop_second");
    await mutate();
    expect(await manager.listKeys({})).toEqual(operation === "update" ? ["prior", ...batch] : ["prior"]);
  });

  it("incrementally cleans touched sources, deleting the shared vector only after its last owner leaves", async () => {
    const { SqliteRecordManager } = await sqlite();
    let time = 10;
    const manager = new SqliteRecordManager({ database: database(), namespace, now: () => time });
    const store = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch: async (texts) => texts.map(() => [1, 0]) } });
    const doc = (id: string, pageContent: string): Doc => ({ id, pageContent, metadata: {} });
    const options = { cleanup: "incremental" as const, sourceIdKey: (item: Doc) => item.id! };
    const run = (docs: Doc[]) => indexDocuments(docs, manager, store, options);
    const contents = async () => (await store.similaritySearch("query", 10)).map((item) => item.pageContent).sort();
    expect(await run([doc("A", "shared"), doc("B", "shared"), doc("A", "old"), doc("C", "untouched")]))
      .toEqual({ numAdded: 3, numUpdated: 0, numSkipped: 0, numDeleted: 0 });
    const shared = await manager.listKeys({ groupIds: ["B"] });
    expect(shared).toHaveLength(1);
    time++;
    expect(await run([doc("A", "new")])).toEqual({ numAdded: 1, numUpdated: 0, numSkipped: 0, numDeleted: 1 });
    expect(await contents()).toEqual(["new", "shared", "untouched"]);
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual(shared);
    expect(await manager.listKeys({ groupIds: ["A"] })).not.toContain(shared[0]);
    time++;
    expect(await run([doc("B", "new")])).toEqual({ numAdded: 0, numUpdated: 0, numSkipped: 1, numDeleted: 1 });
    expect(await contents()).toEqual(["new", "untouched"]);
    expect(await manager.exists(shared)).toEqual([false]);
  });
});
