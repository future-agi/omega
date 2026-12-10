// A nested workflow's descendants keep their checkpoints in Studio's own SQLite store file, so deleting a run removes them in
// the same transaction, and a store file from before the table existed opens with it created on first use. No model, no network.
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { sqliteTransaction } from "./sqlite.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function open(file?: string) {
  const dir = file === undefined ? await mkdtemp(path.join(tmpdir(), "omega-studio-child-checkpoints-")) : path.dirname(file);
  if (file === undefined) dirs.push(dir);
  const location = file ?? path.join(dir, "studio.sqlite");
  return { dir, location, store: await StudioDevStore.open({ location }) };
}

/** A parent run with a child, and the child's own child: two entries and the links that reach them. */
async function seed(store: StudioDevStore, parent = "run-parent") {
  await store.childCheckpoints.recordChild({ childRunId: `${parent}-mid`, workflowId: "mid", parentRunId: parent, nodeId: "mid", checkpoints: [] });
  await store.childCheckpoints.recordChild({ childRunId: `${parent}-leaf`, workflowId: "leaf", parentRunId: `${parent}-mid`, nodeId: "leaf", checkpoints: [] });
  await store.childCheckpoints.linkCheckpoints(parent, [{ checkpointId: "cp-1", links: [{ nodeId: "mid", childRunId: `${parent}-mid` }] }]);
  await store.childCheckpoints.linkCheckpoints(`${parent}-mid`, [{ checkpointId: "cp-2", links: [{ nodeId: "leaf", childRunId: `${parent}-leaf` }] }]);
}

describe("the child checkpoint store in Studio's SQLite file", () => {
  it("keeps entries in the store file itself: no side file, and a reopened store reads them", async () => {
    const { dir, location, store } = await open();
    await seed(store);
    store.close();
    expect((await readdir(dir)).filter((name) => name.includes("child-checkpoints"))).toEqual([]);
    expect(existsSync(`${location}.child-checkpoints.json`)).toBe(false);
    const again = await StudioDevStore.open({ location });
    try {
      expect(await again.childCheckpoints.size()).toBe(2);
      expect(await again.childCheckpoints.childRunId("run-parent", "cp-1", "mid")).toBe("run-parent-mid");
    } finally { again.close(); }
  });

  it("deletes a run's descendants with the run, and leaves another run's", async () => {
    const { store } = await open();
    try {
      await seed(store, "run-a");
      await seed(store, "run-b");
      expect(store.deleteRuns(["run-a"]).deleted).toEqual(["run-a"]);
      expect(await store.childCheckpoints.size()).toBe(2);
      expect(await store.childCheckpoints.childRunId("run-a", "cp-1", "mid")).toBeUndefined();
      expect(await store.childCheckpoints.childRunId("run-b", "cp-1", "mid")).toBe("run-b-mid");
    } finally { store.close(); }
  });

  it("deletes them in the run deletion's own transaction: a rollback keeps both", async () => {
    const { store } = await open();
    try {
      await seed(store);
      expect(() => sqliteTransaction(store.sqlite, () => {
        store.deleteRuns(["run-parent"], true);
        throw new Error("stop before the commit");
      })).toThrow("stop before the commit");
      expect(await store.childCheckpoints.size()).toBe(2);
      sqliteTransaction(store.sqlite, () => { store.deleteRuns(["run-parent"], true); });
      expect(await store.childCheckpoints.size()).toBe(0);
    } finally { store.close(); }
  });

  it("opens a store file from before the child checkpoint tables, and creates them on first use", async () => {
    const first = await open();
    first.store.close();
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(first.location);
    try {
      for (const row of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'omega_child_checkpoint%'").all() as Array<{ name: string }>) {
        raw.exec(`DROP TABLE ${row.name}`);
      }
    } finally { raw.close(); }
    const { store } = await open(first.location);
    try {
      expect(await store.childCheckpoints.size()).toBe(0);
      await seed(store);
      expect(await store.childCheckpoints.size()).toBe(2);
      expect(store.deleteRuns(["run-parent"]).deleted).toEqual(["run-parent"]);
      expect(await store.childCheckpoints.size()).toBe(0);
    } finally { store.close(); }
  });
});
