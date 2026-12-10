// Thread lookup, delete and prune on PostgresWorkflowRunStore, against real PostgreSQL (PGlite). Local tool steps
// only; no providers or network. Set OMEGA_TEST_PGLITE to a module that exports PGlite, as the other Postgres store
// suites do; without it the suite is skipped. At the base commit every test fails: the store has no thread methods.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createOmega, tool } from "./framework.js";
import { PostgresWorkflowRunStore, type PostgresQueryable } from "./postgres-workflow-run-store.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import { createWorkflowCheckpointer, deleteWorkflowThread, pruneWorkflowThread } from "./workflow-thread-checkpointer.js";
import { InMemoryWorkflowRunStore, type WorkflowRunCreate, type WorkflowRunStore } from "./workflow-runs.js";
import type { AgentWorkflow } from "./workflow.js";

/** input -> note (adds the input word to the `items` append channel) -> final (the state). */
function notes() {
  const note = tool({
    name: "note",
    description: "Add a word to the notes.",
    inputSchema: { word: "string" },
    returnsCommand: true,
    execute: ({ word }: { word: string }) => ({ omegaCommand: { update: { items: [word] } } })
  });
  const graph: AgentWorkflow = {
    id: "notes", name: "Notes", entryNodeIds: ["input"], outputNodeId: "final",
    state: { channels: { items: { reducer: "append" } } },
    nodes: [
      { id: "input", kind: "input" },
      { id: "note", kind: "tool", config: { tool: "note", arguments: { word: "{{input.word}}" } } },
      { id: "final", kind: "output", config: { inputFrom: "state" } }
    ],
    edges: [
      { id: "input-note", source: "input", target: "note" },
      { id: "note-final", source: "note", target: "final" }
    ]
  };
  return { note, graph };
}

/** A run record input with a chosen id, creation time and metadata, taken from one real run of `notes`. */
async function recordInput(id: string, createdAt: string, metadata: WorkflowRunCreate["metadata"]): Promise<WorkflowRunCreate> {
  const { note, graph } = notes();
  const run = await createOmega({ tools: [note] }).runWorkflow(graph, { word: id });
  return { workflow: graph, input: { word: id }, run: { ...run, id, traceId: `trace-${id}` }, createdAt, ...(metadata === undefined ? {} : { metadata }) };
}

interface EmbeddedDatabase extends PostgresQueryable { close(): Promise<void>; }
function isDatabase(value: unknown): value is EmbeddedDatabase {
  return typeof value === "object" && value !== null && "query" in value && typeof value.query === "function"
    && "close" in value && typeof value.close === "function";
}
async function withDatabase(run: (client: PostgresQueryable) => Promise<void>): Promise<void> {
  const module: unknown = await import(process.env.OMEGA_TEST_PGLITE!);
  if (typeof module !== "object" || module === null || !("PGlite" in module) || typeof module.PGlite !== "function") {
    throw new Error("OMEGA_TEST_PGLITE must export a PGlite constructor");
  }
  const PGlite = module.PGlite as new () => unknown;
  const db = new PGlite();
  if (!isDatabase(db)) throw new Error("PGlite must expose query and close");
  try { await run({ query: (text, values) => db.query(text, values) }); }
  finally { await db.close(); }
}

function threadOf(record: { readonly metadata?: { readonly threadId?: unknown } | undefined }): unknown {
  return record.metadata?.threadId;
}

describe.skipIf(!process.env.OMEGA_TEST_PGLITE)("PostgresWorkflowRunStore thread lifecycle (PGlite)", () => {
  it("finds a thread from a second store and checkpointer on the same database, and the next run continues it", async () => {
    await withDatabase(async (client) => {
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const first = createWorkflowCheckpointer({ store: new PostgresWorkflowRunStore({ client }) });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "T", checkpointer: first });
      const second = await app.runWorkflow(graph, { word: "b" }, { threadId: "T", checkpointer: first });
      const before = await app.getWorkflowState("T", { checkpointer: first });
      expect(before?.values).toEqual({ items: ["a", "b"] });

      // A new store and checkpointer stand for another process or replica: none of the first one's memory carries over.
      const otherApp = createOmega({ tools: [note] });
      const other = createWorkflowCheckpointer({ store: new PostgresWorkflowRunStore({ client }) });
      const state = await otherApp.getWorkflowState("T", { checkpointer: other });
      expect(state?.values).toEqual({ items: ["a", "b"] });
      expect(state?.runId).toBe(second.id);
      expect((await otherApp.getWorkflowStateHistory("T", { checkpointer: other })).length).toBeGreaterThan(0);
      const next = await otherApp.runWorkflow(graph, { word: "c" }, { threadId: "T", checkpointer: other });
      expect(next.output).toEqual({ items: ["a", "b", "c"] });
      expect(await otherApp.getWorkflowState("nobody", { checkpointer: other })).toBeUndefined();
    });
  });

  it("listByThread returns the newest runs first, isolates threads, honours limit, and rejects bad arguments", async () => {
    await withDatabase(async (client) => {
      const store = new PostgresWorkflowRunStore({ client });
      await store.save(await recordInput("t-old", "2026-01-01T00:00:00.000Z", { threadId: "T" }));
      await store.save(await recordInput("u-mid", "2026-01-02T00:00:00.000Z", { threadId: "U" }));
      await store.save(await recordInput("t-new", "2026-01-03T00:00:00.000Z", { threadId: "T" }));
      await store.save(await recordInput("t-mid", "2026-01-02T00:00:00.000Z", { threadId: "T" }));
      await store.save(await recordInput("loose", "2026-01-04T00:00:00.000Z", undefined));
      // A thread id of another JSON type is not a match for the same text.
      await store.save(await recordInput("numeric", "2026-01-05T00:00:00.000Z", { threadId: 5 }));
      expect((await store.listByThread("T")).map(({ id }) => id)).toEqual(["t-new", "t-mid", "t-old"]);
      expect((await store.listByThread("U")).map(({ id }) => id)).toEqual(["u-mid"]);
      expect((await store.listByThread("T", { limit: 2 })).map(({ id }) => id)).toEqual(["t-new", "t-mid"]);
      expect(await store.listByThread("5")).toEqual([]);
      expect(await store.listByThread("absent")).toEqual([]);
      await expect(store.listByThread("")).rejects.toBeInstanceOf(TypeError);
      await expect(store.listByThread("T", { limit: 0 })).rejects.toBeInstanceOf(RangeError);
      await expect(store.listByThread("T", { limit: 101 })).rejects.toBeInstanceOf(RangeError);
    });
  });

  it("among runs created in the same millisecond the one saved first later comes first, and a re-save keeps its place", async () => {
    await withDatabase(async (client) => {
      const store = new PostgresWorkflowRunStore({ client });
      const at = "2026-01-01T00:00:00.000Z";
      for (const id of ["m-b", "m-a", "m-c"]) await store.save(await recordInput(id, at, { threadId: "T" }));
      expect((await store.listByThread("T")).map(({ id }) => id)).toEqual(["m-c", "m-a", "m-b"]);
      await store.save(await recordInput("m-b", at, { threadId: "T" }));
      expect((await store.listByThread("T")).map(({ id }) => id)).toEqual(["m-c", "m-a", "m-b"]);
      // The same order as the in-memory store, which the other built-in stores follow.
      const memory = new InMemoryWorkflowRunStore();
      for (const id of ["m-b", "m-a", "m-c"]) await memory.save(await recordInput(id, at, { threadId: "T" }));
      expect((await memory.listByThread("T")).map(({ id }) => id)).toEqual(["m-c", "m-a", "m-b"]);
    });
  });

  it("deleteByThread removes every run of one thread, counts runs and checkpoints, and leaves other threads and loose runs", async () => {
    await withDatabase(async (client) => {
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const store = new PostgresWorkflowRunStore({ client });
      const checkpointer = createWorkflowCheckpointer({ store });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "T", checkpointer });
      await app.runWorkflow(graph, { word: "b" }, { threadId: "T", checkpointer });
      await app.runWorkflow(graph, { word: "c" }, { threadId: "U", checkpointer });
      await app.runWorkflow(graph, { word: "d" }, { checkpointer });
      const before = await store.list();
      const mine = before.filter((record) => threadOf(record) === "T");
      const others = before.filter((record) => threadOf(record) !== "T");
      expect(mine).toHaveLength(2);
      expect(others).toHaveLength(2);
      const checkpoints = mine.reduce((sum, record) => sum + record.run.checkpoints.length, 0);

      // Through a fresh checkpointer: it holds no run ids of its own.
      const other = createWorkflowCheckpointer({ store: new PostgresWorkflowRunStore({ client }) });
      expect(await deleteWorkflowThread(other, "T")).toEqual({ threadId: "T", runsDeleted: 2, checkpointsDeleted: checkpoints });
      expect(await store.list()).toEqual(others);
      expect(await app.getWorkflowState("T", { checkpointer: other })).toBeUndefined();
      expect((await app.getWorkflowState("U", { checkpointer: other }))?.values).toEqual({ items: ["c"] });
      expect(await deleteWorkflowThread(other, "T")).toEqual({ threadId: "T", runsDeleted: 0, checkpointsDeleted: 0 });
      expect(await store.deleteByThread("U")).toEqual({ runs: 1, checkpoints: others.find((record) => threadOf(record) === "U")!.run.checkpoints.length });
      await expect(store.deleteByThread("")).rejects.toBeInstanceOf(TypeError);
    });
  });

  it("deleteByThread removes more than 100 runs: the list cap does not apply", async () => {
    await withDatabase(async (client) => {
      const store = new PostgresWorkflowRunStore({ client });
      const base = await recordInput("bulk", "2026-01-01T00:00:00.000Z", { threadId: "T" });
      for (let index = 0; index < 105; index++) {
        await store.save({ ...base, run: { ...base.run, id: `bulk-${index}` }, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() });
      }
      expect(await store.listByThread("T")).toHaveLength(100);
      expect((await store.deleteByThread("T")).runs).toBe(105);
      expect(await store.list()).toEqual([]);
    });
  });

  it("pruneThread keeps the newest checkpoints of each run of the thread and nothing else changes", async () => {
    await withDatabase(async (client) => {
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const store = new PostgresWorkflowRunStore({ client });
      const checkpointer = createWorkflowCheckpointer({ store });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "T", checkpointer });
      await app.runWorkflow(graph, { word: "b" }, { threadId: "T", checkpointer });
      await app.runWorkflow(graph, { word: "c" }, { threadId: "U", checkpointer });
      const before = await store.listByThread("T");
      const untouched = await store.listByThread("U");
      for (const record of before) expect(record.run.checkpoints.length).toBeGreaterThan(2);
      const expectedRemoved = before.reduce((sum, record) => sum + record.run.checkpoints.length - 2, 0);

      const other = createWorkflowCheckpointer({ store: new PostgresWorkflowRunStore({ client }) });
      expect(await pruneWorkflowThread(other, "T", { keep: 2 })).toEqual({ threadId: "T", runsDeleted: 0, checkpointsDeleted: expectedRemoved });
      const after = await store.listByThread("T");
      expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
      for (const [index, record] of after.entries()) {
        const was = before[index]!;
        expect(record.createdAt).toBe(was.createdAt);
        expect(record.updatedAt).toBe(was.updatedAt);
        expect(record.status).toBe(was.status);
        expect(record.metadata).toEqual(was.metadata);
        expect(record.run.steps).toEqual(was.run.steps);
        expect(record.run.checkpoints.map((checkpoint) => checkpoint.id)).toEqual(was.run.checkpoints.slice(-2).map((checkpoint) => checkpoint.id));
      }
      expect(await store.listByThread("U")).toEqual(untouched);
      expect(await store.pruneThread("T", { keep: 2 })).toBe(0);
      expect(await store.pruneThread("T", { keep: "latest" })).toBe(2);
      expect((await store.listByThread("T")).map((record) => record.run.checkpoints.length)).toEqual([1, 1]);
      expect((await app.getWorkflowState("T", { checkpointer: other }))?.values).toEqual({ items: ["a", "b"] });
      await expect(store.pruneThread("T", { keep: 0 })).rejects.toBeInstanceOf(RangeError);
      await expect(store.pruneThread("T", null as never)).rejects.toBeInstanceOf(TypeError);
      await expect(store.pruneThread("", { keep: "latest" })).rejects.toBeInstanceOf(TypeError);
    });
  });

  it("matches the in-memory and SQLite stores on listing, delete and prune receipts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-postgres-thread-"));
    const sqlite = await SqliteWorkflowRunStore.open(path.join(dir, "runs.sqlite"));
    try {
      await withDatabase(async (client) => {
        const stores: Array<[string, WorkflowRunStore]> = [
          ["memory", new InMemoryWorkflowRunStore()], ["sqlite", sqlite], ["postgres", new PostgresWorkflowRunStore({ client })]
        ];
        const seen: Array<{ order: string[]; counts: number[]; pruned: number; kept: number[]; deleted: unknown }> = [];
        for (const [name, store] of stores) {
          const { note, graph } = notes();
          const app = createOmega({ tools: [note] });
          const checkpointer = createWorkflowCheckpointer({ store });
          for (const word of ["a", "b", "c"]) await app.runWorkflow(graph, { word }, { threadId: "T", checkpointer });
          await app.runWorkflow(graph, { word: "z" }, { threadId: "U", checkpointer });
          const listed = await store.listByThread!("T", { limit: 2 });
          const pruned = await store.pruneThread!("T", { keep: 3 });
          const kept = (await store.listByThread!("T")).map((record) => record.run.checkpoints.length);
          const deleted = await store.deleteByThread!("T");
          expect(await store.listByThread!("T"), name).toEqual([]);
          expect((await store.listByThread!("U")), name).toHaveLength(1);
          seen.push({
            order: listed.map((record) => ((record.run.output as { items?: string[] }).items ?? []).join("")),
            counts: listed.map((record) => record.run.checkpoints.length), pruned, kept, deleted
          });
        }
        expect(seen[0]!.order).toEqual(["abc", "ab"]);
        expect(seen[1]).toEqual(seen[0]);
        expect(seen[2]).toEqual(seen[0]);
      });
    } finally {
      sqlite.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("indexes the thread id so the lookup does not scan the table, and an oversized thread id still saves", async () => {
    await withDatabase(async (client) => {
      const seen: string[] = [];
      const store = new PostgresWorkflowRunStore({ client: { query: (text, values) => { seen.push(text); return client.query(text, values); } } });
      await store.save(await recordInput("one", "2026-01-01T00:00:00.000Z", { threadId: "T" }));
      await store.listByThread("T");
      const { rows } = await client.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'omega_workflow_runs'`);
      expect(rows.map((row) => String(row.indexdef)).some((def) => def.includes("threadId"))).toBe(true);
      // With sequential scans disabled the planner has to use an index for the store's own lookup, and it can only if one fits.
      const lookup = seen.find((text) => text.startsWith("SELECT record FROM") && text.includes("LIMIT"))!;
      await client.query("SET enable_seqscan = off");
      const plan = await client.query(`EXPLAIN ${lookup}`, ["T", 100]);
      const text = plan.rows.map((row) => String(row["QUERY PLAN"])).join("\n");
      expect(text).toContain("Index");
      expect(text).not.toContain("Seq Scan");
      await client.query("SET enable_seqscan = on");
      // Runs whose thread id is too long or not a string stay out of the index: saving them works after the index exists.
      // Incompressible, so the stored value stays above the btree entry limit.
      const huge = Array.from({ length: 150 }, (_, index) => createHash("sha256").update(String(index)).digest("hex")).join("");
      await store.save(await recordInput("huge", "2026-01-02T00:00:00.000Z", { threadId: huge }));
      await store.save(await recordInput("nested", "2026-01-02T00:00:00.000Z", { threadId: { value: huge } }));
      expect((await store.get("huge"))?.id).toBe("huge");
      expect((await store.listByThread("T")).map(({ id }) => id)).toEqual(["one"]);
    });
  });

  it("deleteByThread and pruneThread take the per-run lock of each run of the thread, and only of that thread", async () => {
    await withDatabase(async (client) => {
      const locks: unknown[][] = [];
      const store = new PostgresWorkflowRunStore({
        client: { query: (text, values) => { if (text.startsWith("SELECT pg_advisory_xact_lock")) locks.push(values ?? []); return client.query(text, values); } }
      });
      for (const [id, thread] of [["a1", "A"], ["a2", "A"], ["b1", "B"]] as const) await store.save(await recordInput(id, "2026-01-01T00:00:00.000Z", { threadId: thread }));
      locks.length = 0;
      await store.pruneThread("A", { keep: "latest" });
      expect(locks).toEqual([["omega:workflow-run:a1"], ["omega:workflow-run:a2"]]);
      locks.length = 0;
      await store.deleteByThread("A");
      expect(locks).toEqual([["omega:workflow-run:a1"], ["omega:workflow-run:a2"]]);
      expect((await store.list()).map(({ id }) => id)).toEqual(["b1"]);
    });
  });

  it("schema setup is idempotent and a store with createTable false reads a table another store made", async () => {
    await withDatabase(async (client) => {
      const writer = new PostgresWorkflowRunStore({ client });
      await writer.save(await recordInput("one", "2026-01-01T00:00:00.000Z", { threadId: "T" }));
      await writer.listByThread("T");
      await new PostgresWorkflowRunStore({ client }).listByThread("T");
      const reader = new PostgresWorkflowRunStore({ client, createTable: false });
      expect((await reader.listByThread("T")).map(({ id }) => id)).toEqual(["one"]);
      expect(await reader.deleteByThread("T")).toMatchObject({ runs: 1 });
    });
  });

  it("a thread call on a table that already holds runs from before the change finds them", async () => {
    await withDatabase(async (client) => {
      // The table as an earlier version created it: no sequence column, no thread index.
      await client.query(`CREATE TABLE "public"."omega_workflow_runs" (id text PRIMARY KEY, status text NOT NULL, created_at text NOT NULL, record jsonb NOT NULL)`);
      const input = await recordInput("legacy", "2026-01-01T00:00:00.000Z", { threadId: "T" });
      const { workflowRunRecord } = await import("./workflow-runs.js");
      const record = workflowRunRecord(input);
      await client.query(
        `INSERT INTO "public"."omega_workflow_runs" (id, status, created_at, record) VALUES ($1, $2, $3, $4::jsonb)`,
        [record.id, record.status, record.createdAt, JSON.stringify(record)]
      );
      const store = new PostgresWorkflowRunStore({ client });
      expect((await store.listByThread("T")).map(({ id }) => id)).toEqual(["legacy"]);
      await store.save(await recordInput("fresh", "2026-01-01T00:00:00.000Z", { threadId: "T" }));
      expect((await store.listByThread("T")).map(({ id }) => id)).toEqual(["fresh", "legacy"]);
    });
  });
});
