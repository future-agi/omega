// How a run store keeps the checkpoints of a long run (src/runs/checkpoint-rows.ts), the same for SQLite and Postgres: every
// read gives each checkpoint as it was written, a step writes only what is new, a release from before the rows can go on
// with the run and give it back, and what that release removed stays removed.
import { describe, expect, it } from "vitest";
import type { AgentWorkflowCheckpoint, AgentWorkflowStepResult } from "@omega/core";
import { CHECKPOINTS_IN_ROW_MAX } from "../src/runs/checkpoint-rows.js";
import { StudioRunOwnershipLost } from "../src/runs/run-index.js";
import type { StudioRunRecordsStore } from "../src/runs/run-store-records.js";
import { AT, checkpoint, owner, started } from "./run-store-contract-support.js";

/** The store under test, opened twice on one location, and its tables as another release's statements reach them. */
export interface CheckpointRowsStore {
  readonly a: StudioRunRecordsStore;
  readonly b: StudioRunRecordsStore;
  /** The run row's `checkpoints_json` and `last_checkpoint_id`, read without the earlier checkpoints: all an older release sees. */
  inRow(runId: string): Promise<{ readonly checkpoints: AgentWorkflowCheckpoint[]; readonly lastCheckpointId: string | null }>;
  /** What an older release's checkpoint, settle and prune write: the list it holds, whole, in the row. */
  writeRow(runId: string, checkpoints: readonly AgentWorkflowCheckpoint[]): Promise<void>;
  /** Puts a text that is no JSON into the run's steps. */
  damage(runId: string): Promise<void>;
  /** An older release's delete of a run's row: it does not know the earlier checkpoints' table. */
  deleteRow(runId: string): Promise<void>;
  rows(runId: string): Promise<{ readonly seq: number; readonly json: string }[]>;
  close(): Promise<void>;
}

const PAGE = "page ".repeat(6_000);

const step = (at: number): AgentWorkflowStepResult => ({
  nodeId: "loop", kind: "tool", status: "succeeded", superstep: at, startedAt: AT, endedAt: AT, input: { at }, output: `${at} ${PAGE}`
});

/** Checkpoint `at` of a loop, as core makes one: every step so far is in its state. */
export function loopCheckpoint(at: number, change: Record<string, unknown> = {}): AgentWorkflowCheckpoint {
  const steps = Array.from({ length: at }, (_, index) => step(index + 1));
  return { ...checkpoint(`c${at}`), superstep: at, state: { input: "start", nodes: { loop: `${at} ${PAGE}` }, steps: steps as never, ...change } } as AgentWorkflowCheckpoint;
}

export const loopCheckpoints = (count: number): AgentWorkflowCheckpoint[] => Array.from({ length: count }, (_, index) => loopCheckpoint(index + 1));

const text = (value: unknown) => JSON.stringify(value);
const ids = (checkpoints: readonly { readonly id: string }[]) => checkpoints.map((item) => item.id);

export function runCheckpointRowsContract(name: string, open: () => Promise<CheckpointRowsStore>): void {
  const withStore = async (body: (store: CheckpointRowsStore) => Promise<void>) => {
    const store = await open();
    try { await body(store); } finally { await store.close(); }
  };
  const progress = (checkpoints: readonly AgentWorkflowCheckpoint[]) => ({ steps: [step(checkpoints.length)], checkpoints, at: AT });
  /** A run whose attempt a1 has written `count` checkpoints, one after the other. */
  const grown = async (store: CheckpointRowsStore, runId: string, count: number) => {
    const checkpoints = loopCheckpoints(count);
    await store.a.index.start(started(runId, { checkpoints: [] }), owner("a1"));
    for (let at = 1; at <= count; at += 1) await store.a.index.checkpoint(runId, owner("a1"), progress(checkpoints.slice(0, at)));
    return checkpoints;
  };

  describe(`checkpoint rows: ${name}`, () => {
    it("a small run stays whole in its row, with no row beside it", () => withStore(async (store) => {
      const checkpoints = await grown(store, "small", 5);
      expect(text(checkpoints).length).toBeLessThan(CHECKPOINTS_IN_ROW_MAX);
      expect(text((await store.inRow("small")).checkpoints)).toBe(text(checkpoints));
      await store.a.index.settle("small", owner("a1"), "succeeded", progress(checkpoints));
      expect(text((await store.inRow("small")).checkpoints)).toBe(text(checkpoints));
      expect(await store.rows("small")).toEqual([]);
    }));

    it("a long run reads back every checkpoint after each step, and a step writes only what is new", () => withStore(async (store) => {
      const checkpoints = loopCheckpoints(24);
      await store.a.index.start(started("long", { checkpoints: [] }), owner("a1"));
      for (let at = 1; at <= checkpoints.length; at += 1) {
        await store.a.index.checkpoint("long", owner("a1"), progress(checkpoints.slice(0, at)));
        expect(text((await store.b.index.get("long"))!.checkpoints)).toBe(text(checkpoints.slice(0, at)));
      }
      expect(ids((await store.inRow("long")).checkpoints)).toEqual(["c1", "c24"]);
      const rows = await store.rows("long");
      expect(rows.map((row) => row.seq)).toEqual(Array.from({ length: 23 }, (_, at) => at));
      // One page is about 30 KB: a stored checkpoint holds its new step and node output, not the steps before it.
      for (const row of rows.slice(1)) expect(row.json.length).toBeLessThan(4 * PAGE.length);
      // A list says how each run is: it never reads what a long one holds.
      for (const listed of [(await store.b.index.list())[0]!, (await store.b.index.running())[0]!]) {
        expect(ids(listed.checkpoints)).toEqual(["c1", "c24"]);
        expect(listed.lastCheckpointId).toBe("c24");
      }
      expect((await store.b.index.get("long"))!.lastCheckpointId).toBe("c24");
    }));

    it("a run that cannot be read fails alone: the list and the running runs have it and every other one", () => withStore(async (store) => {
      await grown(store, "damaged", 14);
      const checkpoints = await grown(store, "sound", 14);
      await store.damage("damaged");
      await expect(store.b.index.get("damaged")).rejects.toThrow();
      for (const listed of [await store.b.index.list(), await store.b.index.running()]) {
        expect(listed.map((entry) => entry.id).sort()).toEqual(["damaged", "sound"]);
        expect(listed.find((entry) => entry.id === "damaged")).toMatchObject({ status: "running", owner: { attempt: "a1" }, lastCheckpointId: "c14", steps: [], checkpoints: [] });
      }
      expect(text((await store.b.index.get("sound"))!.checkpoints)).toBe(text(checkpoints));
    }));

    it("a settle stores the checkpoints it is given, whatever was stored before", () => withStore(async (store) => {
      const checkpoints = await grown(store, "settled", 14);
      const other = checkpoints.map((item, at) => at === 6 ? loopCheckpoint(7, { childRuns: [{ runId: "child" }] }) : item);
      await store.a.index.settle("settled", owner("a1"), "succeeded", progress(other));
      const entry = (await store.b.index.get("settled"))!;
      expect(entry.status).toBe("succeeded");
      expect(text(entry.checkpoints)).toBe(text(other));
    }));

    it("a settle or a start with few checkpoints leaves no row beside the run", () => withStore(async (store) => {
      const checkpoints = await grown(store, "shorter", 14);
      await store.a.index.settle("shorter", owner("a1"), "succeeded", progress(checkpoints.slice(0, 2)));
      expect(await store.rows("shorter")).toEqual([]);
      expect(text((await store.a.index.get("shorter"))!.checkpoints)).toBe(text(checkpoints.slice(0, 2)));
      await store.a.index.start(started("shorter", { checkpoints }), owner("a2"));
      expect(text((await store.b.index.get("shorter"))!.checkpoints)).toBe(text(checkpoints));
      expect(await store.rows("shorter")).toHaveLength(13);
      await store.a.index.start(started("shorter", { checkpoints: checkpoints.slice(0, 1) }), owner("a3"));
      expect(await store.rows("shorter")).toEqual([]);
    }));

    it("a write of an attempt that lost the run changes neither the row nor the rows", () => withStore(async (store) => {
      const checkpoints = await grown(store, "lost", 14);
      const rows = await store.rows("lost");
      await store.b.index.interrupt("lost", "a1", AT);
      await expect(store.a.index.checkpoint("lost", owner("a1"), progress(loopCheckpoints(15)))).rejects.toBeInstanceOf(StudioRunOwnershipLost);
      await expect(store.a.index.settle("lost", owner("a1"), "succeeded", progress([]))).rejects.toBeInstanceOf(StudioRunOwnershipLost);
      expect(await store.rows("lost")).toEqual(rows);
      expect(text((await store.b.index.get("lost"))!.checkpoints)).toBe(text(checkpoints));
    }));

    it("checkpoints an older release added come after the stored ones, and the next write goes on from there", () => withStore(async (store) => {
      const checkpoints = await grown(store, "back", 14);
      const seen = (await store.inRow("back")).checkpoints;
      expect(ids(seen)).toEqual(["c1", "c14"]);
      await store.writeRow("back", [...seen, loopCheckpoint(15), loopCheckpoint(16)]);
      const joined = [...checkpoints, loopCheckpoint(15), loopCheckpoint(16)];
      expect(text((await store.b.index.get("back"))!.checkpoints)).toBe(text(joined));
      const all = [...joined, loopCheckpoint(17)];
      await store.a.index.checkpoint("back", owner("a1"), progress(all));
      expect(ids((await store.inRow("back")).checkpoints)).toEqual(["c1", "c17"]);
      expect(text((await store.b.index.get("back"))!.checkpoints)).toBe(text(all));
    }));

    it("a run an older release wrote whole reads the same, and its next checkpoint takes it over", () => withStore(async (store) => {
      const checkpoints = loopCheckpoints(14);
      await store.a.index.start(started("old", { checkpoints: [] }), owner("a1"));
      await store.writeRow("old", checkpoints);
      expect(text((await store.b.index.get("old"))!.checkpoints)).toBe(text(checkpoints));
      const all = loopCheckpoints(15);
      await store.a.index.checkpoint("old", owner("a1"), progress(all));
      expect(ids((await store.inRow("old")).checkpoints)).toEqual(["c1", "c15"]);
      expect(text((await store.b.index.get("old"))!.checkpoints)).toBe(text(all));
    }));

    it("what an older release pruned stays gone, also after the next write", () => withStore(async (store) => {
      await grown(store, "pruned", 14);
      const seen = (await store.inRow("pruned")).checkpoints;
      await store.writeRow("pruned", seen.slice(-1));
      expect(ids((await store.b.index.get("pruned"))!.checkpoints)).toEqual(["c14"]);
      await store.a.index.checkpoint("pruned", owner("a1"), progress([loopCheckpoint(14), loopCheckpoint(15)]));
      expect(ids((await store.b.index.get("pruned"))!.checkpoints)).toEqual(["c14", "c15"]);
      expect(await store.rows("pruned")).toEqual([]);
    }));

    it("a run an older release stored whole again, or cut short, is read from its row alone", () => withStore(async (store) => {
      const checkpoints = await grown(store, "whole", 14);
      await store.writeRow("whole", checkpoints.slice(0, 9));
      expect(text((await store.b.index.get("whole"))!.checkpoints)).toBe(text(checkpoints.slice(0, 9)));
      await store.writeRow("whole", checkpoints.slice(0, 1));
      expect(ids((await store.b.index.get("whole"))!.checkpoints)).toEqual(["c1"]);
      await store.writeRow("whole", []);
      expect((await store.b.index.get("whole"))!.checkpoints).toEqual([]);
    }));

    it("deleting the run's row deletes its earlier checkpoints, so a new run of that id has none of them", () => withStore(async (store) => {
      await grown(store, "deleted", 14);
      expect(await store.rows("deleted")).toHaveLength(13);
      await store.deleteRow("deleted");
      expect(await store.rows("deleted")).toEqual([]);
      await store.a.index.start(started("deleted"), owner("a1"));
      expect(ids((await store.b.index.get("deleted"))!.checkpoints)).toEqual(["c1"]);
    }));

    it("a run's read during its writes is always of one moment", () => withStore(async (store) => {
      const checkpoints = loopCheckpoints(40);
      await store.a.index.start(started("racing", { checkpoints: checkpoints.slice(0, 12) }), owner("a1"));
      let writing = true;
      const writes = (async () => {
        for (let at = 13; at <= checkpoints.length; at += 1) {
          await store.a.index.checkpoint("racing", owner("a1"), progress(checkpoints.slice(0, at)));
          await new Promise((resolve) => setImmediate(resolve));
        }
        writing = false;
      })();
      let reads = 0;
      while (writing) {
        const entry = (await store.b.index.get("racing"))!;
        expect(ids(entry.checkpoints)).toEqual(ids(checkpoints.slice(0, entry.checkpoints.length)));
        expect(entry.checkpoints.at(-1)!.id).toBe(entry.lastCheckpointId);
        reads += 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
      await writes;
      expect(reads).toBeGreaterThan(3);
    }), 60_000);
  });
}
