import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as clock from "./id.js";
import * as stores from "./workflow-runs.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import type { AgentWorkflowRunStatus } from "./workflow.js";
import type { WorkflowRunCandidate, WorkflowRunCreate, WorkflowRunListQuery, WorkflowRunStore } from "./workflow-runs.js";

const AT = "2026-01-02T03:04:05.123456789Z";
const NEWER = "2026-01-02T03:04:06Z";
const OLDER = "2026-01-02T03:04:04Z";

function input(id: string, status: AgentWorkflowRunStatus = "succeeded"): WorkflowRunCreate {
  return {
    workflow: { id: "synthetic-workflow", name: "Synthetic workflow", nodes: [], edges: [] },
    input: { input: null },
    run: {
      id, workflowId: "synthetic-workflow", traceId: `synthetic-${id}`, status,
      startedAt: OLDER, endedAt: OLDER, supersteps: 0, output: null, steps: [], checkpoints: []
    }
  };
}

// Configured stores deliberately expose only the pre-existing contract. No native listOrdered.
for (const kind of ["memory", "file", "sqlite", "configured"] as const) {
  describe(`ordered workflow candidates (${kind})`, () => {
    let dir: string;
    let store: WorkflowRunStore;
    let sqlite: SqliteWorkflowRunStore | undefined;
    let now: { mockReturnValue(value: string): unknown };

    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), "omega-ordered-candidates-"));
      now = vi.spyOn(clock, "nowIso").mockReturnValue(AT);
      if (kind === "sqlite") store = sqlite = await SqliteWorkflowRunStore.open(path.join(dir, "runs.sqlite"));
      else if (kind === "file") store = new stores.FileWorkflowRunStore(path.join(dir, "runs.json"));
      else {
        const memory = new stores.InMemoryWorkflowRunStore();
        store = kind === "memory" ? memory : {
          save: memory.save.bind(memory), get: memory.get.bind(memory), list: memory.list.bind(memory)
        };
      }
    });

    afterEach(async () => {
      sqlite?.close();
      sqlite = undefined;
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    });

    async function save(id: string, at = AT, status: AgentWorkflowRunStatus = "succeeded") {
      now.mockReturnValue(at);
      await store.save(input(id, status));
    }

    async function query(options: WorkflowRunListQuery): Promise<WorkflowRunCandidate[]> {
      if (kind === "configured") return stores.listWorkflowRunsOrdered(store, options);
      expect(typeof store.listOrdered).toBe("function");
      return store.listOrdered!(options);
    }

    it("orders persisted update instants descending and tied ids by code units", async () => {
      await save("z", OLDER);
      await save("a", NEWER);
      await save("A", NEWER);
      await save("_", NEWER);
      const rows = await query({ runIds: ["z", "a", "_", "A"] });
      expect(rows.map((row) => row.id)).toEqual(["A", "_", "a", "z"]);
    });

    it("returns every unchanged candidate once across tied keyset pages", async () => {
      for (const id of ["c", "a", "b"]) await save(id);
      await save("old", OLDER);
      const runIds = ["old", "c", "a", "b"];
      const seen: string[] = [];
      let after: WorkflowRunCandidate | undefined;
      for (let page = 0; page < 5; page++) {
        const rows = await query({ runIds, limit: 1, ...(after === undefined ? {} : { after }) });
        if (rows.length === 0) break;
        seen.push(rows[0]!.id);
        after = rows[0]!;
      }
      expect(seen).toEqual(["a", "b", "c", "old"]);
      expect(new Set(seen).size).toBe(seen.length);
      expect(await query({ runIds, after: after! })).toEqual([]);
    });

    it("uses a tuple boundary even when its run no longer exists", async () => {
      await save("a");
      await save("c");
      await save("old", OLDER);
      const rows = await query({ runIds: ["a", "c", "old"], after: { id: "b", updatedAt: AT } });
      expect(rows.map((row) => row.id)).toEqual(["c", "old"]);
    });

    it("restricts candidates to the supplied link batch and omits missing ids", async () => {
      await save("included");
      await save("other-entry", NEWER);
      expect(await query({ runIds: ["missing", "included"] })).toEqual([
        { id: "included", status: "succeeded", updatedAt: AT }
      ]);
    });

    it("compares inclusive lower bounds without truncating fractional precision", async () => {
      await save("below", "2026-01-02T03:04:05.123456788999Z");
      await save("equal", "2026-01-02T04:04:05.123456789000+01:00");
      await save("above", "2026-01-01T22:04:05.123456789001-05:00");
      const rows = await query({ runIds: ["below", "equal", "above"], updatedAtGte: AT });
      expect(rows.map((row) => row.id)).toEqual(["above", "equal"]);
      expect(rows[1]!.updatedAt).toBe("2026-01-02T04:04:05.123456789000+01:00");
    });

    it("continues through equal instants represented with different offsets and scales", async () => {
      await save("a", "2026-01-02T04:04:05.100000+01:00");
      await save("b", "2026-01-02T03:04:05.1Z");
      await save("c", "2026-01-02T03:04:05.100000000001Z");
      const runIds = ["b", "a", "c"];
      const first = await query({ runIds, limit: 2 });
      expect(first.map((row) => row.id)).toEqual(["c", "a"]);
      expect((await query({ runIds, after: first[1]! })).map((row) => row.id)).toEqual(["b"]);
    });

    it.each(["succeeded", "failed", "waiting"] as const)("filters core status %s conjunctively", async (status) => {
      for (const state of ["succeeded", "failed", "waiting"] as const) await save(state, AT, state);
      await save("too-old", OLDER, status);
      const rows = await query({ runIds: ["succeeded", "failed", "waiting", "too-old"], statuses: [status], updatedAtGte: AT });
      expect(rows.map((row) => row.id)).toEqual([status]);
    });

    it("treats an empty statuses filter as no matches", async () => {
      await save("a");
      expect(await query({ runIds: ["a"], statuses: [] })).toEqual([]);
    });

    it("supports status alternatives without duplicate candidates", async () => {
      await save("a", AT, "waiting");
      await save("b", AT, "failed");
      await save("c", AT, "succeeded");
      expect((await query({ runIds: ["c", "b", "a"], statuses: ["failed", "waiting"] })).map((row) => row.id)).toEqual(["a", "b"]);
    });

    it("defaults to fifty and permits the explicit maximum of one hundred", async () => {
      const runIds = Array.from({ length: 100 }, (_, index) => `run-${String(index).padStart(3, "0")}`);
      for (const id of runIds) await save(id);
      const first = await query({ runIds });
      expect(first.map((row) => row.id)).toEqual(runIds.slice(0, 50));
      expect((await query({ runIds, after: first[49]! })).map((row) => row.id)).toEqual(runIds.slice(50));
      expect(await query({ runIds, limit: 100 })).toHaveLength(100);
    });

    it.each([0, -1, 101, 1.5, NaN, Infinity])("rejects limit %s rather than clamping", async (limit) => {
      const get = vi.spyOn(store, "get");
      await expect(query({ runIds: ["a"], limit })).rejects.toThrow(RangeError);
      expect(get).not.toHaveBeenCalled();
    });

    it("rejects more than one hundred supplied ids before reads, even duplicates", async () => {
      const get = vi.spyOn(store, "get");
      await expect(query({ runIds: Array(101).fill("a") })).rejects.toThrow(RangeError);
      expect(get).not.toHaveBeenCalled();
    });

    it("returns an empty batch without accessing get or list", async () => {
      const get = vi.spyOn(store, "get");
      const list = vi.spyOn(store, "list").mockRejectedValue(new Error("unbounded list forbidden"));
      expect(await query({ runIds: [] })).toEqual([]);
      expect(get).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });

    it("deduplicates supplied ids without ever using unbounded list", async () => {
      await save("a");
      const get = vi.spyOn(store, "get");
      const list = vi.spyOn(store, "list").mockRejectedValue(new Error("unbounded list forbidden"));
      expect((await query({ runIds: ["a", "a", "missing"] })).map((row) => row.id)).toEqual(["a"]);
      expect(list).not.toHaveBeenCalled();
      if (kind === "configured") expect(get.mock.calls.map(([id]) => id)).toEqual(["a", "missing"]);
      if (kind === "sqlite") expect(get).not.toHaveBeenCalled(); // Native path reads lean columns only.
    });

    it.each([
      "not-a-time", "2026-02-30T00:00:00Z", "2026-01-02T24:00:00Z",
      "2026-01-02T00:00:00", "2026-01-02T00:00:00+24:00", "2026-01-02T00:00:60Z"
    ])("rejects invalid filter and continuation timestamp %s", async (timestamp) => {
      const get = vi.spyOn(store, "get");
      await expect(query({ runIds: [], updatedAtGte: timestamp })).rejects.toThrow(RangeError);
      await expect(query({ runIds: [], after: { id: "a", updatedAt: timestamp } })).rejects.toThrow(RangeError);
      expect(get).not.toHaveBeenCalled();
    });

    it("rejects invalid ids and statuses before reading", async () => {
      const get = vi.spyOn(store, "get");
      await expect(query({ runIds: [""] })).rejects.toThrow(RangeError);
      await expect(query({ runIds: [], statuses: ["running" as AgentWorkflowRunStatus] })).rejects.toThrow(RangeError);
      await expect(query({ runIds: [], after: { id: "", updatedAt: AT } })).rejects.toThrow(RangeError);
      expect(get).not.toHaveBeenCalled();
    });

    it("returns lean snapshots and leaves existing get and list behavior unchanged", async () => {
      await save("first", OLDER, "waiting");
      await save("second", AT, "failed");
      const first = (await store.get("first"))!;
      now.mockReturnValue(NEWER);
      await store.save({ ...input("first", "waiting"), createdAt: first.createdAt });
      const rows = await query({ runIds: ["first", "second"] });
      expect(rows).toEqual([
        { id: "first", status: "waiting", updatedAt: NEWER },
        { id: "second", status: "failed", updatedAt: AT }
      ]);
      expect((await store.get("first"))!.createdAt).toBe(OLDER);
      expect((await store.list()).map((record) => record.id)).toEqual(["first", "second"]);
      expect((await store.list("failed")).map((record) => record.id)).toEqual(["second"]);
      expect(await store.get("missing")).toBeUndefined();
      await save("first", OLDER);
      expect(rows[0]!.updatedAt).toBe(NEWER);
    });
  });
}

describe("configured store bounded fallback", () => {
  it("propagates point-read failures instead of returning partial candidates", async () => {
    const get = vi.fn(async (id: string) => {
      if (id === "b") throw new Error("synthetic storage failure");
      return { id, status: "succeeded" as const, updatedAt: AT };
    });
    await expect(stores.listWorkflowRunsOrdered({ get }, { runIds: ["a", "b", "c"] })).rejects.toThrow("synthetic storage failure");
    expect(get.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it("captures query arrays and continuation before asynchronous reads", async () => {
    const runIds = ["a", "b"];
    const statuses: AgentWorkflowRunStatus[] = ["succeeded"];
    const after = { id: "0", updatedAt: AT };
    const get = vi.fn(async (id: string) => {
      runIds.push("unrequested");
      statuses[0] = "failed";
      after.id = "z";
      return { id, status: "succeeded" as const, updatedAt: AT };
    });
    expect((await stores.listWorkflowRunsOrdered({ get }, { runIds, statuses, after })).map((row) => row.id)).toEqual(["a", "b"]);
    expect(get.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it("exports the same exact comparator for merging bounded batches", () => {
    const rows = [
      { id: "b", updatedAt: "2026-01-02T04:04:05.1000+01:00" },
      { id: "a", updatedAt: "2026-01-02T03:04:05.1Z" },
      { id: "c", updatedAt: "2026-01-02T03:04:05.100000000001Z" }
    ];
    expect(rows.sort(stores.compareWorkflowRunKeys).map((row) => row.id)).toEqual(["c", "a", "b"]);
  });
});
