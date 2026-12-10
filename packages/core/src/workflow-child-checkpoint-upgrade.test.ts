// A store file written before the child checkpoint items table existed gets the table, and its index, when the SQLite
// child checkpoint store opens it, and keeps every row it held. The earlier objects are created below with the statements that
// build wrote (copied here, so these tests do not depend on the DDL the current code runs), and the store opens the file as
// any caller does. Synthetic rows only; the databases are in memory.
import { describe, expect, it } from "vitest";
import { SqliteWorkflowChildCheckpointStore, type AgentWorkflowCheckpoint } from "./index.js";

const sqliteModuleName = "node:sqlite";
const { DatabaseSync } = await import(sqliteModuleName) as { DatabaseSync: new (location: string) => Database };

interface Statement { run(...params: unknown[]): unknown; get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] }
interface Database { exec(sql: string): void; prepare(sql: string): Statement }

/** The statements the earlier build ran when it opened a store file: two tables, one index. */
const EARLIER_BUILD_DDL = `CREATE TABLE IF NOT EXISTS omega_child_checkpoint_runs (
    child_run_id TEXT NOT NULL PRIMARY KEY, workflow_id TEXT NOT NULL, parent_run_id TEXT NOT NULL, node_id TEXT NOT NULL,
    item_index INTEGER, checkpoints_json TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS omega_child_checkpoint_runs_parent ON omega_child_checkpoint_runs (parent_run_id);
  CREATE TABLE IF NOT EXISTS omega_child_checkpoint_links (
    parent_run_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, node_id TEXT NOT NULL, item_index INTEGER NOT NULL, child_run_id TEXT NOT NULL,
    PRIMARY KEY (parent_run_id, checkpoint_id, node_id, item_index)
  ) WITHOUT ROWID`;

const EARLIER_NAMES = ["omega_child_checkpoint_links", "omega_child_checkpoint_runs", "omega_child_checkpoint_runs_parent"];
const ALL_NAMES = [...EARLIER_NAMES, "omega_child_checkpoint_items", "omega_child_checkpoint_links_by_child"].sort();

const checkpoint = (id: string) => ({ id }) as unknown as AgentWorkflowCheckpoint;

/** A database as the earlier build left it, holding two child runs of run `parent-1` and their links. */
function earlierBuildDatabase(): Database {
  const db = new DatabaseSync(":memory:");
  db.exec(EARLIER_BUILD_DDL);
  const run = db.prepare("INSERT INTO omega_child_checkpoint_runs (child_run_id, workflow_id, parent_run_id, node_id, item_index, checkpoints_json) VALUES (?, ?, ?, ?, ?, ?)");
  run.run("child-1", "workflow-1", "parent-1", "node-a", null, JSON.stringify([checkpoint("early-1")]));
  run.run("child-2", "workflow-1", "parent-1", "node-b", 0, JSON.stringify([checkpoint("early-2")]));
  const link = db.prepare("INSERT INTO omega_child_checkpoint_links (parent_run_id, checkpoint_id, node_id, item_index, child_run_id) VALUES (?, ?, ?, ?, ?)");
  link.run("parent-1", "checkpoint-1", "node-a", -1, "child-1");
  link.run("parent-1", "checkpoint-1", "node-b", 0, "child-2");
  return db;
}

const names = (db: Database): string[] => (db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'omega_child_checkpoint%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
const schemaVersion = (db: Database): number => (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
const schemaText = (db: Database): unknown[] => db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all();
const count = (db: Database, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("the SQLite child checkpoint store opening a file written by the earlier build", () => {
  it("starts from a file holding only the earlier build's three objects", () => {
    expect(names(earlierBuildDatabase())).toEqual(EARLIER_NAMES);
  });

  it("adds the items table and the by-child link index, and no other object", () => {
    const db = earlierBuildDatabase();
    new SqliteWorkflowChildCheckpointStore(db);
    expect(names(db)).toEqual(ALL_NAMES);
  });

  it("reads the earlier runs and links back unchanged, with item index -1 for none", async () => {
    const db = earlierBuildDatabase();
    const links = db.prepare("SELECT * FROM omega_child_checkpoint_links ORDER BY node_id").all();
    const runs = db.prepare("SELECT * FROM omega_child_checkpoint_runs ORDER BY child_run_id").all();
    const store = new SqliteWorkflowChildCheckpointStore(db);
    expect(await store.size()).toBe(2);
    expect(await store.childCheckpoints("child-1")).toEqual([checkpoint("early-1")]);
    expect(await store.childCheckpoints("child-2")).toEqual([checkpoint("early-2")]);
    expect(await store.childRunId("parent-1", "checkpoint-1", "node-a")).toBe("child-1");
    expect(await store.childRunId("parent-1", "checkpoint-1", "node-b", 0)).toBe("child-2");
    expect(await store.childRunId("parent-1", "checkpoint-1", "node-b")).toBeUndefined();
    expect(db.prepare("SELECT * FROM omega_child_checkpoint_links ORDER BY node_id").all()).toEqual(links);
    expect(db.prepare("SELECT * FROM omega_child_checkpoint_runs ORDER BY child_run_id").all()).toEqual(runs);
  });

  it("appends items to an earlier run and reads them after its earlier checkpoints", async () => {
    const db = earlierBuildDatabase();
    const store = new SqliteWorkflowChildCheckpointStore(db);
    await store.appendChildCheckpoints({ childRunId: "child-1", workflowId: "workflow-1", parentRunId: "parent-1", nodeId: "node-a" }, [checkpoint("later-1"), checkpoint("later-2")]);
    expect((await store.childCheckpoints("child-1")).map((item) => item.id)).toEqual(["early-1", "later-1", "later-2"]);
    expect((await store.childCheckpoints("child-2")).map((item) => item.id)).toEqual(["early-2"]);
    expect(count(db, "omega_child_checkpoint_items")).toBe(2);
  });

  it("links a new checkpoint beside the earlier links", async () => {
    const db = earlierBuildDatabase();
    const store = new SqliteWorkflowChildCheckpointStore(db);
    await store.linkCheckpoints("parent-1", [{ checkpointId: "checkpoint-2", links: [{ nodeId: "node-a", childRunId: "child-1" }] }]);
    expect(await store.childRunId("parent-1", "checkpoint-2", "node-a")).toBe("child-1");
    expect(await store.childRunId("parent-1", "checkpoint-1", "node-a")).toBe("child-1");
    expect(count(db, "omega_child_checkpoint_links")).toBe(3);
  });

  it("deletes a run's child runs, their items and the links, with no error", async () => {
    const db = earlierBuildDatabase();
    const store = new SqliteWorkflowChildCheckpointStore(db);
    await store.appendChildCheckpoints({ childRunId: "child-1", workflowId: "workflow-1", parentRunId: "parent-1", nodeId: "node-a" }, [checkpoint("later-1")]);
    await store.deleteRun("parent-1");
    expect(count(db, "omega_child_checkpoint_runs")).toBe(0);
    expect(count(db, "omega_child_checkpoint_links")).toBe(0);
    expect(count(db, "omega_child_checkpoint_items")).toBe(0);
    expect(await store.size()).toBe(0);
  });
});

describe("the SQLite child checkpoint store opening a file that may already hold its objects", () => {
  /** A connection that records every statement the store runs through it. */
  function recording(db: Database) {
    const statements: string[] = [];
    const wrapped: Database = {
      exec: (sql) => { statements.push(sql); db.exec(sql); },
      prepare: (sql) => { statements.push(sql); return db.prepare(sql); }
    };
    return { wrapped, statements };
  }

  it("runs no schema statement and changes nothing when all four objects exist", () => {
    const db = new DatabaseSync(":memory:");
    new SqliteWorkflowChildCheckpointStore(db);
    expect(names(db)).toEqual(ALL_NAMES);
    const before = { version: schemaVersion(db), schema: schemaText(db) };
    const { wrapped, statements } = recording(db);
    new SqliteWorkflowChildCheckpointStore(wrapped);
    expect(statements.filter((sql) => /\b(BEGIN|CREATE|DROP|ALTER|COMMIT)\b/i.test(sql))).toEqual([]);
    expect(schemaVersion(db)).toBe(before.version);
    expect(schemaText(db)).toEqual(before.schema);
  });

  it("takes the create path when the items table is the missing one", () => {
    const db = new DatabaseSync(":memory:");
    new SqliteWorkflowChildCheckpointStore(db);
    db.exec("DROP TABLE omega_child_checkpoint_items");
    expect(names(db)).not.toContain("omega_child_checkpoint_items");
    const { wrapped, statements } = recording(db);
    new SqliteWorkflowChildCheckpointStore(wrapped);
    expect(statements.some((sql) => /BEGIN IMMEDIATE/.test(sql))).toBe(true);
    expect(names(db)).toEqual(ALL_NAMES);
  });

  it("adds the by-child link index when it is the only missing object", () => {
    const db = new DatabaseSync(":memory:");
    new SqliteWorkflowChildCheckpointStore(db);
    db.exec("DROP INDEX omega_child_checkpoint_links_by_child");
    expect(names(db)).toEqual(ALL_NAMES.filter((name) => name !== "omega_child_checkpoint_links_by_child"));
    new SqliteWorkflowChildCheckpointStore(db);
    expect(names(db)).toEqual(ALL_NAMES);
  });

  it("keeps the rows of a file that already holds all four objects", async () => {
    const db = earlierBuildDatabase();
    new SqliteWorkflowChildCheckpointStore(db);
    const again = new SqliteWorkflowChildCheckpointStore(db);
    expect(await again.size()).toBe(2);
    expect(await again.childRunId("parent-1", "checkpoint-1", "node-a")).toBe("child-1");
  });
});
