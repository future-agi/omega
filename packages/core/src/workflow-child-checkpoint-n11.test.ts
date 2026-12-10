// The child checkpoint store's journal after a stop mid-write, an item index that is not a whole number on every store, and a
// saved step whose item index is not one.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { checkpointChildLinks, type AgentWorkflowCheckpoint } from "./index.js";

type Meta = { childRunId: string; workflowId: string; parentRunId: string; nodeId: string; itemIndex?: number };
type ChildStore = {
  recordChild(entry: Meta & { checkpoints: AgentWorkflowCheckpoint[] }): Promise<void>;
  appendChildCheckpoints(entry: Meta, checkpoints: AgentWorkflowCheckpoint[]): Promise<void>;
  linkCheckpoints(parentRunId: string, checkpoints: Array<{ checkpointId: string; links: Array<{ nodeId: string; itemIndex?: number; childRunId: string }> }>): Promise<void>;
  childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]>;
  childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined>;
};
const exported = core as unknown as {
  InMemoryWorkflowChildCheckpointStore: new () => ChildStore;
  FileWorkflowChildCheckpointStore: new (file: string) => ChildStore;
  SqliteWorkflowChildCheckpointStore: new (db: unknown) => ChildStore;
};
const sqliteModuleName = "node:sqlite";
const { DatabaseSync } = await import(sqliteModuleName) as { DatabaseSync: new (location: string) => unknown };
const scratch = await mkdtemp(path.join(tmpdir(), "omega-child-store-n11-"));
afterAll(async () => { await rm(scratch, { recursive: true, force: true }); });
let counter = 0;
const STORES: ReadonlyArray<readonly [string, () => ChildStore]> = [
  ["in-memory", () => new exported.InMemoryWorkflowChildCheckpointStore()],
  ["file", () => new exported.FileWorkflowChildCheckpointStore(path.join(scratch, `store-${counter += 1}.json`))],
  ["sqlite", () => new exported.SqliteWorkflowChildCheckpointStore(new DatabaseSync(":memory:"))]
];
const checkpoint = (id: string): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep: 0, createdAt: "2026-01-01T00:00:00.000Z", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {}
} as unknown as AgentWorkflowCheckpoint);
const meta: Meta = { childRunId: "kid", workflowId: "w", parentRunId: "P", nodeId: "n" };

describe("the file store's journal after a stop mid-append", () => {
  it("keeps a record appended after the journal was cut short", async () => {
    const file = path.join(scratch, "torn.json");
    const store = new exported.FileWorkflowChildCheckpointStore(file);
    await store.appendChildCheckpoints(meta, [checkpoint("a")]);
    await store.appendChildCheckpoints(meta, [checkpoint("b")]);
    const journal = `${file}.journal`;
    await truncate(journal, (await stat(journal)).size - 20);
    await store.appendChildCheckpoints(meta, [checkpoint("c")]);
    expect((await store.childCheckpoints("kid")).map((item) => item.id)).toEqual(["a", "c"]);
  });

  it("keeps every record when the journal ends in a complete line", async () => {
    const file = path.join(scratch, "whole.json");
    const store = new exported.FileWorkflowChildCheckpointStore(file);
    for (const id of ["a", "b", "c"]) await store.appendChildCheckpoints(meta, [checkpoint(id)]);
    expect((await readFile(`${file}.journal`, "utf8")).split("\n").filter(Boolean)).toHaveLength(3);
    expect((await store.childCheckpoints("kid")).map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  // Measured 2026-11-25: worst 138816 ms (inside src/workflow-child), 133009-133382 ms alone; limit max(120 s, 3 x worst).
  it("reads every acknowledged record after a child process is killed mid-append, 100 times over", async () => {
    const dist = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const script = path.join(scratch, "append.mjs");
    await writeFile(script, `
      const { FileWorkflowChildCheckpointStore } = await import(process.argv[2]);
      const store = new FileWorkflowChildCheckpointStore(process.argv[3]);
      const filler = "x".repeat(60000);
      for (let i = 0; ; i += 1) {
        const id = process.argv[4] + "-" + i;
        await store.appendChildCheckpoints(${JSON.stringify(meta)}, [{ id, phase: "after_superstep", superstep: 0, createdAt: "t", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { filler } }]);
        process.stdout.write("ack " + id + "\\n");
      }
    `);
    const file = path.join(scratch, "killed.json");
    const acked: string[] = [];
    for (let round = 0; round < 100; round += 1) {
      const wanted = (round % 5) + 1;
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--no-warnings", script, dist, file, `r${round}`], { stdio: ["ignore", "pipe", "inherit"] });
        let seen = 0, buffer = "";
        child.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString();
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) { acked.push(line.slice(4)); seen += 1; }
          if (seen >= wanted) child.kill("SIGKILL");
        });
        child.on("error", reject);
        child.on("close", () => resolve());
      });
    }
    const held = new Set((await new exported.FileWorkflowChildCheckpointStore(file).childCheckpoints("kid")).map((item) => item.id));
    expect(acked.length).toBeGreaterThanOrEqual(100);
    expect(acked.filter((id) => !held.has(id))).toEqual([]);
  }, 420_000);
});

const BAD_INDEXES = [-1, -0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 60];
describe.each(STORES)("an item index that is not a whole number of 0 or more (%s)", (_name, make) => {
  it.each(BAD_INDEXES)("is refused by every write: %s", async (bad) => {
    const store = make();
    await expect(store.linkCheckpoints("P", [{ checkpointId: "c", links: [{ nodeId: "n", itemIndex: bad, childRunId: "x" }] }])).rejects.toThrow(/item index/i);
    await expect(store.recordChild({ ...meta, itemIndex: bad, checkpoints: [] })).rejects.toThrow(/item index/i);
    await expect(store.appendChildCheckpoints({ ...meta, itemIndex: bad }, [checkpoint("a")])).rejects.toThrow(/item index/i);
    expect(await store.childRunId("P", "c", "n", bad)).toBeUndefined();
  });
});

describe("a saved step whose item index is not a whole number of 0 or more", () => {
  const withIndexes = (indexes: unknown[]) => ({
    state: { steps: [{ nodeId: "n", childRuns: indexes.map((index, at) => ({ runId: `kid-${at}`, index })) }] }
  }) as unknown as AgentWorkflowCheckpoint;

  it("is skipped, so the links that remain can be written, and the caller is told about each", () => {
    const skipped: number[] = [];
    const links = checkpointChildLinks(withIndexes([0, Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, 2]), () => skipped.push(skipped.length));
    expect(links.map((link) => link.childRunId)).toEqual(["kid-0", "kid-5"]);
    expect(skipped).toHaveLength(4);
  });
});


type SweepDb = Parameters<typeof core.sweepUnreachableChildRows>[0];
function sweepDb(roots: number, perRoot: number): { db: SweepDb & { exec(sql: string): void }; count(): number } {
  const db = new DatabaseSync(":memory:") as unknown as SweepDb & { exec(sql: string): void };
  new exported.SqliteWorkflowChildCheckpointStore(db);
  db.exec("BEGIN");
  const run = db.prepare("INSERT INTO omega_child_checkpoint_runs (child_run_id, workflow_id, parent_run_id, node_id, item_index, checkpoints_json) VALUES (?, 'w', ?, 'n', NULL, '[]')");
  const link = db.prepare("INSERT INTO omega_child_checkpoint_links (parent_run_id, checkpoint_id, node_id, item_index, child_run_id) VALUES (?, 'c', 'n', ?, ?)");
  for (let root = 0; root < roots; root += 1) {
    for (let child = 0; child < perRoot; child += 1) {
      run.run(`kid-${root}-${child}` as never, `root-${root}` as never);
      link.run(`root-${root}` as never, child as never, `kid-${root}-${child}` as never);
    }
  }
  db.exec("COMMIT");
  return { db, count: () => Number((db.prepare("SELECT COUNT(*) AS count FROM omega_child_checkpoint_runs").get() as { count: number }).count) };
}

describe("the sweep of child rows no run reaches", () => {
  it("deletes what hangs under a run that is gone, and keeps a live run's rows and the rows a live record names", () => {
    const { db, count } = sweepDb(5, 3);
    const removed = core.sweepUnreachableChildRows(db, { isRun: (id) => id === "root-0", isNamed: (id) => id === "kid-1-2" });
    expect(removed).toBe(9);
    expect(count()).toBe(6);
    const left = (db.prepare("SELECT child_run_id FROM omega_child_checkpoint_runs ORDER BY child_run_id").all() as Array<{ child_run_id: string }>).map((row) => row.child_run_id);
    expect(left).toEqual(["kid-0-0", "kid-0-1", "kid-0-2", "kid-1-0", "kid-1-1", "kid-1-2"]);
  });

  it("keeps a child a live run links to, with what hangs under it, and deletes it once the live run is gone", () => {
    const { db, count } = sweepDb(2, 1);
    db.exec("INSERT INTO omega_child_checkpoint_links (parent_run_id, checkpoint_id, node_id, item_index, child_run_id) VALUES ('fork', 'c', 'n', -1, 'kid-1-0')");
    expect(core.sweepUnreachableChildRows(db, { isRun: (id) => id === "fork", isNamed: () => false })).toBe(1);
    expect(count()).toBe(1);
    expect(core.sweepUnreachableChildRows(db, { isRun: () => false, isNamed: () => false })).toBe(1);
    expect(count()).toBe(0);
  });

  it.each([[1000, 1], [8000, 1], [8000, 3]])("sweeps %i runs of %i children in one pass, in under 2 s", (roots, perRoot) => {
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      const { db, count } = sweepDb(roots, perRoot);
      const started = performance.now();
      const removed = core.sweepUnreachableChildRows(db, { isRun: () => false, isNamed: () => false });
      best = Math.min(best, performance.now() - started);
      expect(removed).toBe(roots * perRoot);
      expect(count()).toBe(0);
      if (best > 5_000) break;
    }
    console.info(`sweep ${roots} x ${perRoot}: best of up to 3 = ${Math.round(best)} ms`);
    expect(best).toBeLessThan(2_000);
  }, 300_000);
});

describe("a saved step with a bad item index, seen by the runner", () => {
  it("tells the caller about each skipped link instead of writing to the console itself", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const skipped: number[] = [];
      const checkpoint = { state: { steps: [{ nodeId: "n", childRuns: [{ runId: "a", index: -1 }, { runId: "b", index: 0 }, { runId: "c", index: 1.5 }] }] } } as unknown as AgentWorkflowCheckpoint;
      const links = checkpointChildLinks(checkpoint, () => skipped.push(skipped.length));
      expect(links.map((link) => link.childRunId)).toEqual(["b"]);
      expect(skipped).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
});

describe("the sweep outside a retention pass", () => {
  it("is atomic: a delete that fails part-way leaves every row where it was", () => {
    const db = new DatabaseSync(":memory:") as unknown as Parameters<typeof core.sweepUnreachableChildRows>[0] & { exec(sql: string): void };
    new exported.SqliteWorkflowChildCheckpointStore(db);
    db.exec(`INSERT INTO omega_child_checkpoint_runs (child_run_id, workflow_id, parent_run_id, node_id, item_index, checkpoints_json) VALUES ('kid-1', 'w', 'root', 'n', NULL, '[]'), ('kid-2', 'w', 'root', 'n', NULL, '[]');
      INSERT INTO omega_child_checkpoint_links (parent_run_id, checkpoint_id, node_id, item_index, child_run_id) VALUES ('root', 'c', 'n', 0, 'kid-1'), ('root', 'c', 'n', 1, 'kid-2');
      CREATE TRIGGER stop_delete BEFORE DELETE ON omega_child_checkpoint_runs WHEN old.child_run_id = 'kid-2' BEGIN SELECT RAISE(ABORT, 'stopped'); END;`);
    expect(() => core.sweepUnreachableChildRows(db, { isRun: () => false, isNamed: () => false })).toThrow(/stopped/);
    const links = (db as unknown as { prepare(sql: string): { get(): { count: number } } }).prepare("SELECT COUNT(*) AS count FROM omega_child_checkpoint_links").get();
    expect(Number(links.count)).toBe(2);
  });

  it("keeps what a kept child holds, which a delete root by root did not: Y is linked from a live run, X hangs under Y", () => {
    // Dead roots A and B, live root L; Y is under A and X under Y; L links Y and B links X. A sweep that took each dead root alone
    // deleted X although its parent Y stays; the sweep in one pass keeps both (safer).
    const db = new DatabaseSync(":memory:") as unknown as Parameters<typeof core.sweepUnreachableChildRows>[0] & { exec(sql: string): void };
    new exported.SqliteWorkflowChildCheckpointStore(db);
    db.exec(`INSERT INTO omega_child_checkpoint_runs (child_run_id, workflow_id, parent_run_id, node_id, item_index, checkpoints_json) VALUES ('Y', 'w', 'A', 'n', NULL, '[]'), ('X', 'w', 'Y', 'n', NULL, '[]');
      INSERT INTO omega_child_checkpoint_links (parent_run_id, checkpoint_id, node_id, item_index, child_run_id) VALUES ('L', 'c', 'n', -1, 'Y'), ('B', 'c', 'n', -1, 'X');`);
    core.sweepUnreachableChildRows(db, { isRun: (id) => id === "L", isNamed: () => false });
    const left = ((db as unknown as { prepare(sql: string): { all(): Array<{ child_run_id: string }> } }).prepare("SELECT child_run_id FROM omega_child_checkpoint_runs ORDER BY child_run_id").all()).map((row) => row.child_run_id);
    expect(left).toEqual(["X", "Y"]);
  });
});
