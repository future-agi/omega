// The retention sweep of child checkpoint rows on a real Studio store: rows under a run that is gone are deleted in one pass,
// rows a live run's saved record names stay, and a pass over many runs takes seconds, not minutes.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteWorkflowChildCheckpointStore } from "@omega/core";
import { StudioDevStore } from "./dev-store.js";
import { sweepChildRows } from "./retention.js";
import { SubstringSet } from "./substring-set.js";
import type { SqliteConnection } from "./sqlite.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function open(): Promise<{ db: SqliteConnection; store: StudioDevStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-retention-sweep-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const db = store.sqlite as SqliteConnection;
  new SqliteWorkflowChildCheckpointStore(db as never);
  return { db, store };
}
function seed(db: SqliteConnection, roots: number, perRoot: number): void {
  db.exec("BEGIN");
  const run = db.prepare("INSERT INTO omega_child_checkpoint_runs (child_run_id, workflow_id, parent_run_id, node_id, item_index, checkpoints_json) VALUES (?, 'w', ?, 'n', NULL, '[]')");
  const link = db.prepare("INSERT INTO omega_child_checkpoint_links (parent_run_id, checkpoint_id, node_id, item_index, child_run_id) VALUES (?, 'c', 'n', ?, ?)");
  for (let root = 0; root < roots; root += 1) {
    for (let child = 0; child < perRoot; child += 1) {
      run.run(`kid-${root}-${child}`, `root-${root}`);
      link.run(`root-${root}`, child, `kid-${root}-${child}`);
    }
  }
  db.exec("COMMIT");
}
const count = (db: SqliteConnection) => Number(db.prepare("SELECT COUNT(*) AS count FROM omega_child_checkpoint_runs").get()!.count);
function addRun(db: SqliteConnection, id: string, stepsJson: string): void {
  db.prepare(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json) VALUES (?, 'w', 'succeeded', 1, 't', 'x', 'x', 'x', '{}', '{}', ?, '[]')`).run(id, stepsJson);
}

describe("SubstringSet", () => {
  it("finds the needles a text contains, overlapping and nested ones included, and no others", () => {
    const found = new Set<string>();
    new SubstringSet(["he", "she", "his", "hers", "run-1", "run-10", "x"]).scan("ushers say run-10 and his", found);
    expect([...found].sort()).toEqual(["he", "hers", "his", "run-1", "run-10", "she"]);
  });
});

describe("SubstringSet with an empty needle", () => {
  it("counts an empty needle as contained in any text, as SQLite's instr does", () => {
    const found = new Set<string>();
    new SubstringSet(["", "a"]).scan("xyz", found);
    expect([...found]).toEqual([""]);
    const none = new Set<string>();
    new SubstringSet(["a"]).scan("xyz", none);
    expect([...none]).toEqual([]);
  });
});

describe("the retention sweep of child rows", () => {
  it("deletes the rows under runs that are gone and keeps a live run's rows and the rows a saved record names", async () => {
    const { db, store } = await open();
    try {
      seed(db, 4, 3);
      db.exec("PRAGMA foreign_keys = OFF");
      addRun(db, "root-0", "[]");
      addRun(db, "live-other", JSON.stringify([{ nodeId: "n", childRuns: [{ runId: "kid-2-1" }] }]));
      sweepChildRows(db);
      const left = (db.prepare("SELECT child_run_id FROM omega_child_checkpoint_runs ORDER BY child_run_id").all() as Array<{ child_run_id: string }>).map((row) => row.child_run_id);
      expect(left).toEqual(["kid-0-0", "kid-0-1", "kid-0-2", "kid-2-0", "kid-2-1", "kid-2-2"]);
    } finally { store.close(); }
  });

  it("takes seconds for 8000 runs of 3 children when saved records name none of them", async () => {
    const { db, store } = await open();
    try {
      seed(db, 8000, 3);
      db.exec("BEGIN");
      for (let at = 0; at < 2000; at += 1) addRun(db, `live-${at}`, JSON.stringify([{ nodeId: "n", childRuns: [{ runId: `other-${at}` }], note: "x".repeat(200) }]));
      db.exec("COMMIT");
      const started = performance.now();
      sweepChildRows(db);
      const took = performance.now() - started;
      console.info(`retention sweep, 8000 x 3 children, 2000 saved records: ${Math.round(took)} ms`);
      expect(count(db)).toBe(0);
      expect(took).toBeLessThan(2_000);
    } finally { store.close(); }
  }, 300_000);
});
