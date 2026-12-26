// The earlier checkpoints of a long run on the SQLite store (fixtures/run-checkpoint-rows-contract.ts), and what only that
// store has: a file from before the table opened read-only, and the thread prune's own statement.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentWorkflowCheckpoint } from "@omega/core";
import {
  loopCheckpoints,
  runCheckpointRowsContract,
  type CheckpointRowsStore,
} from "../../fixtures/run-checkpoint-rows-contract.js";
import { AT, owner, started } from "../../fixtures/run-store-contract-support.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioSqlite } from "../store/sqlite.js";
import {
  applyDifference,
  differenceBetween,
  sameJson,
  sharingParts,
} from "./checkpoint-difference.js";
import {
  checkpointsFromTexts,
  checkpointsInRow,
  checkpointTexts,
  StoredCheckpointsReader,
  StoredCheckpointsTooLarge,
} from "./checkpoint-rows.js";
import { StudioRunIndex } from "./run-index.js";

async function open(): Promise<
  CheckpointRowsStore & { readonly location: string; readonly first: StudioDevStore }
> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-checkpoint-rows-"));
  const location = path.join(dir, "studio.sqlite");
  const first = await StudioDevStore.open({ location });
  const second = await StudioDevStore.open({ location });
  const db = first.sqlite;
  return {
    location,
    first,
    a: first.records,
    b: second.records,
    inRow: async (runId) => {
      const row = db
        .prepare("SELECT checkpoints_json, last_checkpoint_id FROM studio_runs WHERE id = ?")
        .get(runId)!;
      return {
        checkpoints: JSON.parse(String(row.checkpoints_json)) as AgentWorkflowCheckpoint[],
        lastCheckpointId: row.last_checkpoint_id as string | null,
      };
    },
    writeRow: async (runId, checkpoints) => {
      db.prepare(
        "UPDATE studio_runs SET checkpoints_json = ?, last_checkpoint_id = ? WHERE id = ?",
      ).run(JSON.stringify(checkpoints), checkpoints.at(-1)?.id ?? null, runId);
    },
    damage: async (runId) => {
      db.prepare("UPDATE studio_runs SET steps_json = '[{' WHERE id = ?").run(runId);
    },
    deleteRow: async (runId) => {
      db.prepare("DELETE FROM studio_runs WHERE id = ?").run(runId);
    },
    rows: async (runId) =>
      db
        .prepare(
          "SELECT seq, checkpoint_json FROM studio_run_checkpoints WHERE run_id = ? ORDER BY seq",
        )
        .all(runId)
        .map((row) => ({ seq: Number(row.seq), json: String(row.checkpoint_json) })),
    close: async () => {
      second.close();
      first.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

runCheckpointRowsContract("sqlite", open);

describe("checkpoint rows on SQLite only", () => {
  it("a prune to the newest checkpoint removes the earlier ones for good", async () => {
    const store = await open();
    try {
      const checkpoints = loopCheckpoints(14);
      await store.a.index.start(started("pruned", { checkpoints }), owner("a1"));
      expect(store.first.index.keepLatestCheckpoint("pruned")).toBe(false);
      await store.a.index.settle("pruned", owner("a1"), "succeeded", {
        steps: [],
        checkpoints,
        at: AT,
      });
      expect(await store.rows("pruned")).toHaveLength(13);
      expect(store.first.index.keepLatestCheckpoint("pruned")).toBe(true);
      expect(await store.rows("pruned")).toEqual([]);
      expect((await store.b.index.get("pruned"))!.checkpoints.map((item) => item.id)).toEqual([
        "c14",
      ]);
    } finally {
      await store.close();
    }
  });

  it("a checkpoint whose row cannot be written changes nothing at all", async () => {
    const store = await open();
    try {
      const checkpoints = loopCheckpoints(16),
        progress = (count: number) => ({
          steps: [],
          checkpoints: checkpoints.slice(0, count),
          at: AT,
        });
      await store.a.index.start(started("torn", { checkpoints: [] }), owner("a1"));
      await store.a.index.checkpoint("torn", owner("a1"), progress(14));
      const rows = await store.rows("torn");
      // The settle writes every row again: it fails in the middle, after the run's row and the first rows were written.
      store.first.sqlite.exec(
        "CREATE TRIGGER torn BEFORE INSERT ON studio_run_checkpoints WHEN NEW.seq = 9 BEGIN SELECT RAISE(ABORT, 'disk'); END",
      );
      await expect(
        store.a.index.settle("torn", owner("a1"), "succeeded", progress(16)),
      ).rejects.toThrow("disk");
      expect(await store.rows("torn")).toEqual(rows);
      expect(await store.b.index.get("torn")).toMatchObject({
        status: "running",
        lastCheckpointId: "c14",
      });
      expect(JSON.stringify((await store.b.index.get("torn"))!.checkpoints)).toBe(
        JSON.stringify(checkpoints.slice(0, 14)),
      );
      store.first.sqlite.exec("DROP TRIGGER torn");
      await store.a.index.settle("torn", owner("a1"), "succeeded", progress(16));
      expect(JSON.stringify((await store.b.index.get("torn"))!.checkpoints)).toBe(
        JSON.stringify(checkpoints),
      );
    } finally {
      await store.close();
    }
  });

  it("a file from before the table is read as it is, and a write on it keeps every checkpoint in the row", async () => {
    const store = await open();
    try {
      const checkpoints = loopCheckpoints(14);
      await store.a.index.start(started("old", { checkpoints: [] }), owner("a1"));
      await store.writeRow("old", checkpoints);
      store.first.sqlite.exec("DROP TABLE studio_run_checkpoints");
      const db = await openStudioSqlite(store.location);
      try {
        const index = new StudioRunIndex(db);
        expect(JSON.stringify(index.get("old")!.checkpoints)).toBe(JSON.stringify(checkpoints));
        expect(index.list()).toHaveLength(1);
        index.checkpoint("old", owner("a1"), {
          steps: [],
          checkpoints: loopCheckpoints(15),
          at: AT,
        });
        expect((await store.inRow("old")).checkpoints).toHaveLength(15);
      } finally {
        db.close();
      }
    } finally {
      await store.close();
    }
  });
});

describe("the difference between two checkpoints", () => {
  const same = (before: unknown, after: unknown) => {
    const difference = differenceBetween(before, after);
    const back =
      difference === undefined
        ? before
        : applyDifference(
            before,
            JSON.parse(JSON.stringify(difference)) as NonNullable<typeof difference>,
          );
    expect(JSON.stringify(back)).toBe(JSON.stringify(after));
    return difference;
  };

  it("gives back the same JSON text, key order and odd keys included", () => {
    same({ a: 1, b: 2 }, { b: 2, a: 1 });
    same({ a: 1, b: 2, c: 3 }, { c: 3, d: 4, a: 1 });
    same({ 10: "x", a: 1 }, { 2: "y", 10: "x", a: 1 });
    same(
      JSON.parse('{"__proto__":{"x":1},"constructor":1}'),
      JSON.parse('{"constructor":1,"__proto__":{"x":2},"toString":null}'),
    );
    same({ list: [1, 2, 3] }, { list: [1, 2] });
    same({ list: [] }, { list: {} });
    same({ v: null }, { v: {} });
    same([1, [2, { a: "\u0000\ud800" }]], [1, [2, { a: "\u2028" }], undefined]);
    expect(same({ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 2 }] } })).toBeUndefined();
  });

  it("holds for made-up values of every shape", () => {
    let seed = 7;
    const next = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % below;
    };
    const keys = ["nodes", "steps", "input", "0", "7", "__proto__", "constructor", "ä", ""];
    const value = (depth: number): unknown => {
      const kind = next(depth > 5 ? 5 : 8);
      if (kind === 0) return null;
      if (kind === 1) return next(3) === 0;
      if (kind === 2) return next(1000) / 8;
      if (kind < 5) return "text".repeat(next(3)) + String(next(4));
      if (kind === 5) return Array.from({ length: next(5) }, () => value(depth + 1));
      return Object.fromEntries(
        Array.from({ length: next(6) }, () => [keys[next(keys.length)]!, value(depth + 1)]),
      );
    };
    // A value close to the one before it, as a checkpoint is.
    const changed = (given: unknown, depth: number): unknown => {
      if (next(4) === 0) return value(depth);
      if (Array.isArray(given))
        return next(2) === 0
          ? [...given, value(depth + 1)]
          : given.map((item) => (next(3) === 0 ? changed(item, depth + 1) : item));
      if (typeof given === "object" && given !== null) {
        const entries = Object.entries(given)
          .filter(() => next(5) !== 0)
          .map(([key, item]) => [key, next(3) === 0 ? changed(item, depth + 1) : item] as const);
        return Object.fromEntries(
          next(4) === 0
            ? [...entries, [keys[next(keys.length)]!, value(depth + 1)] as const]
            : next(6) === 0
              ? entries.reverse()
              : entries,
        );
      }
      return given;
    };
    for (let round = 0; round < 4_000; round += 1) {
      const before = value(0),
        after = changed(before, 0);
      const difference = same(before, after);
      expect(difference === undefined).toBe(JSON.stringify(before) === JSON.stringify(after));
      expect(sameJson(before, after)).toBe(JSON.stringify(before) === JSON.stringify(after));
      const apart = JSON.parse(JSON.stringify(after)) as unknown,
        shared = sharingParts(before, apart);
      expect(JSON.stringify(shared)).toBe(JSON.stringify(after));
      expect(shared === before).toBe(JSON.stringify(before) === JSON.stringify(after));
    }
  });

  it("a stored difference that does not fit is an error, never a wrong checkpoint", () => {
    expect(() => applyDifference([1], { a: 3, t: [] })).toThrow("does not fit");
    expect(() => applyDifference("text", { o: {} })).toThrow("does not fit");
    const [first, , third] = loopCheckpoints(3);
    const reader = new StoredCheckpointsReader([first!, third!]);
    reader.take({ seq: 0, id: "c1", nextId: "c2", json: JSON.stringify({ w: first }) });
    expect(() => reader.take({ seq: 1, id: "c2", nextId: "c3", json: "{}" })).toThrow(
      "cannot be read",
    );
  });

  it("stored checkpoints are read up to those that fit the row, and not past the limit", () => {
    const checkpoints = loopCheckpoints(6),
      texts = checkpointTexts(checkpoints);
    const rows = texts.slice(0, 5).map((json, seq) => ({
      seq,
      id: checkpoints[seq]!.id,
      nextId: checkpoints[seq + 1]!.id,
      json,
    }));
    const read = (inRow: readonly AgentWorkflowCheckpoint[], limit?: number) => {
      const reader = new StoredCheckpointsReader(inRow, limit);
      let taken = 0;
      for (
        let seq = reader.wants;
        seq !== undefined && rows[seq] !== undefined;
        seq = reader.wants, taken += 1
      )
        reader.take(rows[seq]!);
      return { taken, ids: reader.result()?.map((item) => item.id) };
    };
    expect(read([checkpoints[0]!, checkpoints[5]!])).toEqual({
      taken: 5,
      ids: ["c1", "c2", "c3", "c4", "c5", "c6"],
    });
    // Two steps came after the row was read: their rows are not of it.
    expect(read([checkpoints[0]!, checkpoints[3]!])).toEqual({
      taken: 3,
      ids: ["c1", "c2", "c3", "c4"],
    });
    expect(read([checkpoints[3]!, checkpoints[5]!])).toEqual({ taken: 1, ids: undefined });
    expect(read([checkpoints[5]!])).toEqual({ taken: 0, ids: undefined });
    expect(() => read([checkpoints[0]!, checkpoints[5]!], texts[0]!.length + 10)).toThrow(
      StoredCheckpointsTooLarge,
    );
  });

  it("a state that JSON does not hold as it is, is stored as JSON writes it, never refused", () => {
    const given = (value: unknown, at: number) =>
      ({
        ...loopCheckpoints(1)[0]!,
        id: `c${at}`,
        state: { value },
      }) as unknown as AgentWorkflowCheckpoint;
    for (const value of [
      undefined,
      () => 1,
      { toJSON: () => "own" },
      new Date(0),
      { inner: undefined },
      [undefined],
      Number.NaN,
      Symbol("s"),
    ]) {
      const list = [given("before", 1), given(value, 2), given(value, 3), given("after", 4)];
      expect(JSON.stringify(checkpointsFromTexts(checkpointTexts(list)))).toBe(
        JSON.stringify(list),
      );
    }
  });

  it("steps that core makes when they are read are stored like any others", () => {
    const plain = loopCheckpoints(6);
    const late = plain.map((checkpoint) => ({ ...checkpoint, state: Object.defineProperty({ ...checkpoint.state }, "steps", { enumerable: true, configurable: true, get: () => [...checkpoint.state.steps as []] }) }));
    expect(checkpointTexts(late)).toEqual(checkpointTexts(plain));
    expect(JSON.stringify(checkpointsFromTexts(checkpointTexts(late)))).toBe(JSON.stringify(plain));
    expect(JSON.stringify(sharingParts(late[4], late[5]))).toBe(JSON.stringify(plain[5]));
  });

  it("a list sent as one text each comes back the same, in far less", () => {
    const checkpoints = loopCheckpoints(30),
      texts = checkpointTexts(checkpoints);
    expect(
      JSON.stringify(checkpointsFromTexts(JSON.parse(JSON.stringify(texts)) as string[])),
    ).toBe(JSON.stringify(checkpoints));
    expect(JSON.stringify(texts).length * 5).toBeLessThan(JSON.stringify(checkpoints).length);
    expect(checkpointsFromTexts([])).toEqual([]);
  });

  it("a list just within the limit is one text, equal to its JSON; one past it is none", () => {
    const checkpoints = loopCheckpoints(4),
      json = JSON.stringify(checkpoints);
    expect(checkpointsInRow(checkpoints, json.length)).toBe(json);
    expect(checkpointsInRow(checkpoints, json.length - 1)).toBeUndefined();
    expect(checkpointsInRow(checkpoints.slice(0, 2), 1)).toBe(
      JSON.stringify(checkpoints.slice(0, 2)),
    );
  });
});
