// The attempt recorder on an async run store: every runner event is stored through the store's promises, in
// order, before the run goes on; a failed write fails the attempt and nothing after it is stored; the SQLite recorder is
// unchanged; and a run on Postgres leaves the rows a run on SQLite does (OMEGA_TEST_POSTGRES_URL, a real PostgreSQL).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowStreamEvent, type JsonObject } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioRunRecorder } from "./checkpoint-persistence.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import type { StudioRunEventStore, StudioRunIndexStore } from "./run-store.js";
import type * as AsyncRecorderModule from "./async-checkpoint-persistence.js";

// Loaded per test rather than imported, so a missing module fails every test by name.
const load = (): Promise<typeof AsyncRecorderModule> => import("./async-checkpoint-persistence.js");

const workflow: AgentWorkflow = {
  id: "async-recorder", name: "Async recorder", outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind: "decision" }, { id: "final", kind: "output", config: { inputFrom: "nodes.input" } }],
  edges: [{ id: "input-mid", source: "input", target: "mid" }, { id: "mid-final", source: "mid", target: "final" }]
};
const input = { input: { value: "v" } };
const owner = (attempt: string) => ({ pid: process.pid, server: "async-recorder-server", attempt });
const url = process.env.OMEGA_TEST_POSTGRES_URL;

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function sqliteStore(): Promise<StudioDevStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-async-recorder-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  stores.push(store);
  return store;
}

/** A store that wraps a real one and delays every event append, noting when each began and ended. */
function tracedEvents(inner: StudioRunEventStore, log: string[], failOn?: number): StudioRunEventStore {
  let calls = 0;
  return {
    ...inner,
    append: async (runId, attempt, event) => {
      const n = (calls += 1);
      log.push(`begin ${n} ${String(event.kind)}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (n === failOn) { log.push(`fail ${n}`); throw new Error("simulated event write failure"); }
      const seq = await inner.append(runId, attempt, event);
      log.push(`end ${n}`);
      return seq;
    },
    completeUnsaved: (runId, events, alongside) => inner.completeUnsaved(runId, events, alongside),
    list: (runId, after) => inner.list(runId, after),
    count: (runId) => inner.count(runId),
    catchUp: (runId, recorded) => inner.catchUp(runId, recorded)
  };
}

async function memoryStore(): Promise<{ index: StudioRunIndexStore; events: StudioRunEventStore }> {
  const dev = await sqliteStore();
  // The SQLite store behind the async seam: every method answers with a promise.
  const { SqliteStudioRunStore } = await import("./sqlite-run-store.js");
  const store = new SqliteStudioRunStore(dev.index, dev.events);
  return { index: store.index, events: store.events };
}

describe("the attempt recorder on an async run store", () => {
  it("a run records every event through an async recorder, in order, before the run ends", async () => {
    const { AsyncStudioRunRecorder } = await load();
    const base = await memoryStore();
    const log: string[] = [];
    const events = tracedEvents(base.events, log);
    const recorder = new AsyncStudioRunRecorder(base.index, events, owner("a1"), { kind: "new", workflow, input }, true);
    const seen: AgentWorkflowStreamEvent[] = [];
    const run = await new AgentWorkflowRunner({
      onEvent: async (event) => { seen.push(event); const recorded = await recorder.record(event); expect(recorded.seq).toBe(seen.length); }
    }).run(workflow, input);
    expect(run.status).toBe("succeeded");
    // Each append ended before the next began: nothing overlapped, and the last one ended before the run returned.
    const marks = log.map((line) => line.split(" ").slice(0, 2).join(" "));
    expect(marks).toEqual(seen.flatMap((_event, i) => [`begin ${i + 1}`, `end ${i + 1}`]));
    const stored = await base.events.list(recorder.runId!);
    expect(stored.map((row) => row.seq)).toEqual(seen.map((_event, i) => i + 1));
    expect(stored.map((row) => row.event.kind)).toEqual(log.filter((line) => line.startsWith("begin")).map((line) => line.split(" ")[2]));
    expect((await base.index.get(recorder.runId!))?.status).toBe("running");
    await recorder.settle(run);
    expect((await base.index.get(recorder.runId!))?.status).toBe("succeeded");
  });

  it("a rejected recorder write fails the run step; no later event is recorded", async () => {
    const { AsyncStudioRunRecorder } = await load();
    const base = await memoryStore();
    const log: string[] = [];
    const recorder = new AsyncStudioRunRecorder(base.index, tracedEvents(base.events, log, 3), owner("a2"), { kind: "new", workflow, input }, true);
    const failures: unknown[] = [];
    const run = await new AgentWorkflowRunner({
      onEvent: async (event) => { try { await recorder.record(event); } catch (error) { failures.push(error); throw error; } }
    }).run(workflow, input).catch((error: unknown) => ({ status: "rejected", error }));
    expect(failures.length).toBeGreaterThan(0);
    expect((failures[0] as Error).message).toBe("simulated event write failure");
    expect(run.status === "succeeded").toBe(false);
    // Two events stored, the third failed, and every later event is refused without a write.
    expect(log.filter((line) => line.startsWith("begin"))).toHaveLength(3);
    expect((await base.events.list(recorder.runId!)).map((row) => row.seq)).toEqual([1, 2]);
    await expect(recorder.record({ kind: "workflow.completed" } as unknown as AgentWorkflowStreamEvent)).rejects.toThrow("simulated event write failure");
    expect(log.filter((line) => line.startsWith("begin"))).toHaveLength(3);
  });

  it("the SQLite recorder still records synchronously: same rows, same order, same turn", async () => {
    const mod = await load();
    const dev = await sqliteStore();
    const chosen = mod.createStudioAttemptRecorder(dev.index, dev.events, owner("s1"), { kind: "new", workflow, input }, true);
    expect(chosen).toBeInstanceOf(StudioRunRecorder);
    const direct = new StudioRunRecorder(dev.index, dev.events, owner("s2"), { kind: "new", workflow, input }, true);
    const kinds: string[] = [];
    let sync = true;
    await new AgentWorkflowRunner({
      onEvent: (event) => {
        const recorded = chosen.record(event);
        // The answer is the event itself, not a promise: the run's first event registers the run in the turn it happened in.
        sync &&= typeof (recorded as { then?: unknown }).then !== "function";
        kinds.push(String((recorded as { json: JsonObject }).json.kind));
        expect((recorded as { seq: number }).seq).toBe(kinds.length);
      }
    }).run(workflow, input);
    expect(sync).toBe(true);
    expect(dev.events.list(chosen.runId!).map((row) => row.event.kind)).toEqual(kinds);
    expect(direct.runId).toBeUndefined();
  });
});

describe.skipIf(url === undefined || url === "")("a run on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  afterAll(async () => { for (const schema of schemas) await dropPostgresStudioRunStoreSchema(url!, schema); });

  it("a run on the Postgres run store records the same rows as on SQLite", async () => {
    const mod = await load();
    const schema = `omega_async_recorder_${process.pid}`;
    schemas.push(schema);
    const pg = await createPostgresStudioRunStore(url!, { schema, max: 4 });
    try {
      const dev = await sqliteStore();
      const sqlite = new StudioRunRecorder(dev.index, dev.events, owner("sq"), { kind: "new", workflow, input }, true);
      await new AgentWorkflowRunner({ onEvent: (event) => { sqlite.record(event); } }).run(workflow, input);
      const sqliteRun = await new AgentWorkflowRunner({}).run(workflow, input);
      sqlite.settle(sqliteRun);

      const chosen = mod.createStudioAttemptRecorder(pg.index, pg.events, owner("pg"), { kind: "new", workflow, input }, true);
      expect(chosen).toBeInstanceOf(mod.AsyncStudioRunRecorder);
      const run = await new AgentWorkflowRunner({ onEvent: async (event) => { await chosen.record(event); } }).run(workflow, input);
      await chosen.settle(run);

      const sqliteEvents = dev.events.list(sqlite.runId!).map((row) => `${row.seq} ${String(row.event.kind)}`);
      const pgEvents = (await pg.events.list(chosen.runId!)).map((row) => `${row.seq} ${String(row.event.kind)}`);
      expect(pgEvents).toEqual(sqliteEvents);
      expect(pgEvents.length).toBeGreaterThan(3);
      const a = dev.index.get(sqlite.runId!)!;
      const b = (await pg.index.get(chosen.runId!))!;
      expect({ status: b.status, steps: b.steps.map((s) => s.nodeId), checkpoints: b.checkpoints.map((c) => c.nextNodeIds), workflow: b.workflow.id, owner: b.owner?.attempt })
        .toEqual({ status: a.status, steps: a.steps.map((s) => s.nodeId), checkpoints: a.checkpoints.map((c) => c.nextNodeIds), workflow: a.workflow.id, owner: a.owner?.attempt });
    } finally { await pg.close(); }
  });
});
