// Interrupted-run recovery against core's saved record, through the dev store's own API (a real SQLite file holding both
// Studio's run index and core's run records, no server, no model). A process can die after core saved an attempt's result
// and before Studio's index settled it. Recovery then reads core's saved record: a succeeded or failed record settles the
// run with that status and queues exactly one notice of that outcome, in the same write. No record, a waiting record (a
// breakpoint pause is one) or a record that has not reached the run's last checkpoint leaves the run interrupted, as
// before. Every recovery entry behaves the same, and recovering again queues nothing more.
//
// The same holds in the process that ran the attempt: when core saved its result and Studio's write that settles it
// fails once (the write's BEGIN, or its notice's insert), the run ends as core saved it, with one notice of that outcome,
// and a Continue of it is refused before it claims anything.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, workflowRunBreakpointPause,
  type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput, type AgentWorkflowStepResult, type JsonValue, type WorkflowRunRecord,
  type WorkflowRunStore
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioRunRegistry } from "../active-runs.js";
import { startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import type { StudioWorkflowFixture } from "../server.js";
import { StudioDevStore, type StudioRunEventsOptions } from "../store/dev-store.js";
import type { SqliteConnection, SqliteValue } from "../store/sqlite.js";
import { cancelStudioRun } from "./cancel.js";
import { claimStudioContinuation } from "./continue.js";
import { recoverInterruptedRun, recoverInterruptedRuns, registerLiveStudioServer } from "./interrupted-recovery.js";
import { StudioRunIndex, StudioRunNotices, type StudioRunOwner, type StudioRunStart } from "./run-index.js";
import { listStudioRuns, studioRunView } from "./run-view.js";
import { SqliteStudioRunIndexStore } from "./sqlite-run-store.js";

const RUN_EVENTS: StudioRunEventsOptions = { environment: "production", revision: 3 };
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const CORE_ENDED_AT = "2026-10-13T00:00:04.000Z";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(runEvents?: StudioRunEventsOptions, runs?: InMemoryWorkflowRunStore): Promise<StudioDevStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-recovery-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({
    location: path.join(dir, "studio.sqlite"), ...(runEvents === undefined ? {} : { runEvents }), ...(runs === undefined ? {} : { runs })
  });
  stores.push(store);
  return store;
}

const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const checkpoint = (id: string, superstep: number): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep, createdAt: "2026-10-13T00:00:01.000Z",
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["next"], state: {}
});
const step = (nodeId: string, superstep: number) => ({ nodeId, superstep, status: "succeeded", output: null }) as unknown as AgentWorkflowStepResult;
const start = (id: string, checkpoints: AgentWorkflowCheckpoint[] = []): StudioRunStart => ({
  id, workflowId: "flow", traceId: TRACE, executionId: id, createdAt: "2026-10-13T00:00:00.000Z",
  startedAt: "2026-10-13T00:00:00.100Z", workflow, input: { input: "hi" }, steps: [], checkpoints
});
/** An owner whose server is not alive in this process (it was never registered): a process that died. */
const owner = (attempt: string): StudioRunOwner => ({ pid: process.pid, server: "server-that-stopped", attempt });

/** What core saves when an attempt's runner returns: the run with this status, steps, checkpoints and output. */
async function saveCore(
  runs: WorkflowRunStore, id: string, status: AgentWorkflowRunOutput["status"],
  checkpoints: AgentWorkflowCheckpoint[], output: JsonValue = null
): Promise<WorkflowRunRecord> {
  return runs.save({
    workflow, input: { input: "hi" }, createdAt: "2026-10-13T00:00:00.000Z",
    run: {
      id, workflowId: "flow", traceId: TRACE, status, startedAt: "2026-10-13T00:00:00.100Z", endedAt: CORE_ENDED_AT,
      supersteps: checkpoints.length, output, steps: checkpoints.map((item) => step(`node-${item.superstep}`, item.superstep)), checkpoints
    }
  });
}

/** The run's notices, oldest attempt first, as [attempt, status, event]. */
function notices(store: StudioDevStore, runId: string): Array<[number, string, string]> {
  return store.notices.forRun(runId).map((row) => {
    const body = JSON.parse(row.body) as { event: string; run: { attempt: number; status: string } };
    return [body.run.attempt, body.run.status, body.event];
  });
}

function body(store: StudioDevStore, runId: string, attempt = 1): Record<string, any> {
  const row = store.notices.forRun(runId).find((item) => item.attempt === attempt);
  return JSON.parse(row!.body) as Record<string, any>;
}

/** Each way Studio recovers a run whose owner is gone. */
const ENTRIES: ReadonlyArray<{ readonly name: string; recover(store: StudioDevStore, runId: string): Promise<void> }> = [
  { name: "a server's start (recoverInterruptedRuns)", recover: async (store) => { await recoverInterruptedRuns(store.runStore.index); } },
  {
    name: "a read of the run's index row (recoverInterruptedRun)",
    recover: async (store, runId) => { const entry = await store.runStore.index.get(runId); if (entry !== undefined) await recoverInterruptedRun(store.runStore.index, entry); }
  },
  { name: "the run's view (studioRunView)", recover: async (store, runId) => { await studioRunView(store.runStore.index, runId, await store.runs.get(runId)); } },
  { name: "the run list (listStudioRuns)", recover: async (store) => { await listStudioRuns({ runs: store.runs, index: store.runStore.index }); } }
];

async function everyEntry(store: StudioDevStore, runId: string): Promise<void> {
  for (const entry of ENTRIES) await entry.recover(store, runId);
}

describe("a run whose process died after core saved its attempt's result", () => {
  for (const entry of ENTRIES) {
    it(`succeeded: ${entry.name} settles it succeeded with one run.completed notice, and recovering again adds none`, async () => {
      const store = await open(RUN_EVENTS);
      store.index.start(start("a", [checkpoint("c1", 0)]), owner("a1"));
      await saveCore(store.runs, "a", "succeeded", [checkpoint("c1", 0), checkpoint("c2", 1)], { answer: "done" });
      await entry.recover(store, "a");
      expect(notices(store, "a")).toEqual([[1, "succeeded", "run.completed"]]);
      expect(body(store, "a").run).toMatchObject({ status: "succeeded", error: null, supersteps: 2, ended_at: CORE_ENDED_AT });
      expect(store.index.get("a")).toMatchObject({ status: "succeeded", lastCheckpointId: "c2" });
      expect(store.index.get("a")?.owner).toBeUndefined();
      await everyEntry(store, "a");
      await everyEntry(store, "a");
      expect(notices(store, "a")).toEqual([[1, "succeeded", "run.completed"]]);
      expect((await studioRunView(store.runStore.index, "a", await store.runs.get("a")))?.run.status).toBe("succeeded");
    });

    it(`failed: ${entry.name} settles it failed with one run.failed notice of code internal, and recovering again adds none`, async () => {
      const store = await open(RUN_EVENTS);
      store.index.start(start("f", [checkpoint("c1", 0)]), owner("f1"));
      await saveCore(store.runs, "f", "failed", [checkpoint("c1", 0)], { error: "the model refused" });
      await entry.recover(store, "f");
      expect(notices(store, "f")).toEqual([[1, "failed", "run.failed"]]);
      expect(body(store, "f").run).toMatchObject({ status: "failed", error: { type: "RunFailed", code: "internal" }, ended_at: CORE_ENDED_AT });
      expect(JSON.stringify(body(store, "f"))).not.toContain("the model refused");
      expect(store.index.get("f")?.status).toBe("failed");
      await everyEntry(store, "f");
      expect(notices(store, "f")).toEqual([[1, "failed", "run.failed"]]);
    });
  }

  it("a run that saves its checkpoints only at its end (no checkpoint in the index) settles with core's record too", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("e"), owner("e1"));
    await saveCore(store.runs, "e", "succeeded", [checkpoint("c1", 0), checkpoint("c2", 1)]);
    expect(await recoverInterruptedRuns(store.runStore.index)).toEqual([]);
    expect(notices(store, "e")).toEqual([[1, "succeeded", "run.completed"]]);
    expect(store.index.get("e")).toMatchObject({ status: "succeeded", lastCheckpointId: "c2" });
  });

  it("a later attempt keeps its number: an interruption with nothing saved is attempt 1, the Continue that core saved is attempt 2", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("r", [checkpoint("c1", 0)]), owner("r1"));
    expect(await recoverInterruptedRuns(store.runStore.index)).toEqual(["r"]);
    expect(store.index.claim("r", owner("r2"), { from: ["interrupted"], lastCheckpointId: "c1", at: "2026-10-13T00:00:03.000Z" })).toBe(true);
    await saveCore(store.runs, "r", "succeeded", [checkpoint("c1", 0), checkpoint("c2", 1)]);
    expect(await recoverInterruptedRuns(store.runStore.index)).toEqual([]);
    expect(notices(store, "r")).toEqual([[1, "interrupted", "run.failed"], [2, "succeeded", "run.completed"]]);
  });

  it("without run events the run settles with core's record as well, and nothing is queued", async () => {
    const store = await open();
    store.index.start(start("p", [checkpoint("c1", 0)]), owner("p1"));
    await saveCore(store.runs, "p", "succeeded", [checkpoint("c1", 0), checkpoint("c2", 1)]);
    expect(await recoverInterruptedRuns(store.runStore.index)).toEqual([]);
    expect(store.index.get("p")?.status).toBe("succeeded");
    expect(store.notices.forRun("p")).toEqual([]);
  });
});

describe("a cancel and a process that died after core saved the attempt's result", () => {
  it("a cancel that died before \"cancelled\" was saved is reported as core's record says: core kept the runner's failed result", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("k", [checkpoint("c1", 0)]), owner("k1"));
    // The cancel stopped the runner, which returned failed; core saved that, and the process died before Studio's index
    // could say cancelled. Nothing durable says cancelled, so the saved record decides.
    await saveCore(store.runs, "k", "failed", [checkpoint("c1", 0)], { error: "cancelled by the caller" });
    expect(await recoverInterruptedRuns(store.runStore.index)).toEqual([]);
    expect(notices(store, "k")).toEqual([[1, "failed", "run.failed"]]);
    expect(body(store, "k").run.error).toEqual({ type: "RunFailed", code: "internal" });
  });

  it("a cancel that finds the run's owner gone and core's record succeeded reports succeeded, and refuses as already ended", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("s", [checkpoint("c1", 0)]), owner("s1"));
    await saveCore(store.runs, "s", "succeeded", [checkpoint("c1", 0), checkpoint("c2", 1)]);
    const cancel = cancelStudioRun({ registry: new StudioRunRegistry(), index: store.runStore.index, runs: store.runs }, "s");
    await expect(cancel).rejects.toMatchObject({ code: "run_not_cancellable", status: 409 });
    expect(store.index.get("s")?.status).toBe("succeeded");
    expect(notices(store, "s")).toEqual([[1, "succeeded", "run.completed"]]);
  });
});

describe("a run with no terminal record in core stays interrupted (the controls)", () => {
  for (const entry of ENTRIES) {
    it(`${entry.name}: no record, a waiting record, a breakpoint pause, and a record short of the last checkpoint`, async () => {
      const store = await open(RUN_EVENTS);
      for (const id of ["none", "waiting", "paused", "behind"]) store.index.start(start(id, [checkpoint("c1", 0), checkpoint("c2", 1)]), owner(`${id}1`));
      await saveCore(store.runs, "waiting", "waiting", [checkpoint("c1", 0), checkpoint("c2", 1)]);
      const paused = await saveCore(store.runs, "paused", "waiting", [checkpoint("c1", 0), checkpoint("c2", 1)], {
        waiting: { kind: "breakpoint", checkpointId: "c2", before: ["next"], after: [], nextNodeIds: ["next"], reason: "Paused before next." }
      });
      expect(workflowRunBreakpointPause(paused.run)).toBeDefined();
      await saveCore(store.runs, "behind", "succeeded", [checkpoint("c1", 0)]);
      for (const id of ["none", "waiting", "paused", "behind"]) {
        await entry.recover(store, id);
        expect(store.index.get(id)?.status, id).toBe("interrupted");
        expect(notices(store, id), id).toEqual([[1, "interrupted", "run.failed"]]);
        expect(body(store, id).run.error, id).toEqual({ type: "RunInterrupted", code: "interrupted" });
      }
      await everyEntry(store, "none");
      expect(notices(store, "none")).toEqual([[1, "interrupted", "run.failed"]]);
    });
  }

  it("a store whose core records are not in its own file cannot read them, so its run is interrupted as before", async () => {
    const runs = new InMemoryWorkflowRunStore();
    const store = await open(RUN_EVENTS, runs);
    store.index.start(start("m", [checkpoint("c1", 0)]), owner("m1"));
    await saveCore(runs, "m", "succeeded", [checkpoint("c1", 0), checkpoint("c2", 1)]);
    expect(await recoverInterruptedRuns(store.runStore.index)).toEqual(["m"]);
    expect(notices(store, "m")).toEqual([[1, "interrupted", "run.failed"]]);
  });
});

/** input -> answer (one agent) -> final, on a function model (deterministic). */
const answering: AgentWorkflow = {
  id: "answering", name: "Answer", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "answer", kind: "agent", config: { agentId: "agent" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.answer.content" } }
  ],
  edges: [
    { id: "input-answer", source: "input", target: "answer" },
    { id: "answer-final", source: "answer", target: "final" }
  ]
};

function answeringFixture(): StudioWorkflowFixture {
  const model = functionModel({ id: "in-process-settle-function-deterministic", respond: async () => "done" });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: answering, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}

type FailAt = "the BEGIN of its final write" | "the insert of its notice";

/**
 * Studio's own connection, failing exactly once at `at`: the first BEGIN, or the first insert of a run notice. At that
 * moment it notes the status of every core record in the file, which shows that core had already saved the result.
 */
function failingOnce(db: SqliteConnection, at: FailAt): { readonly db: SqliteConnection; readonly coreAtFailure: string[][] } {
  const coreAtFailure: string[][] = [];
  let armed = true;
  const fail = (): never => {
    armed = false;
    coreAtFailure.push(db.prepare("SELECT status FROM omega_workflow_runs ORDER BY id").all().map((row) => String(row.status)));
    throw new Error(`injected one-time failure at ${at}`);
  };
  return {
    coreAtFailure,
    db: {
      exec(sql: string) {
        if (armed && at === "the BEGIN of its final write" && /^\s*BEGIN\b/i.test(sql)) fail();
        db.exec(sql);
      },
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (at !== "the insert of its notice" || !/INSERT INTO studio_run_notices/.test(sql)) return statement;
        return {
          run: (...params: SqliteValue[]) => { if (armed) fail(); return statement.run(...params); },
          get: (...params: SqliteValue[]) => statement.get(...params),
          all: (...params: SqliteValue[]) => statement.all(...params)
        };
      },
      close: () => db.close()
    }
  };
}

describe("an attempt core saved, when Studio's write that settles it fails once in the process that ran it", () => {
  const live: Array<() => void> = [];
  afterEach(() => { for (const unregister of live.splice(0)) unregister(); });

  /**
   * Runs one attempt to its end in this process, through Studio's run index and notice queue as the dev store builds
   * them, over a connection that fails once at `at`. Core's save resolves first; then Studio's settle fails.
   */
  async function settleFailingOnce(at: FailAt) {
    const store = await open(RUN_EVENTS);
    const failing = failingOnce(store.sqlite, at);
    const index = new StudioRunIndex(failing.db, new StudioRunNotices(failing.db, RUN_EVENTS), { coreRecords: true });
    const server = `in-process-${live.length}-${String(Date.now())}`;
    live.push(registerLiveStudioServer(server));
    const ctx: StudioExecutionContext = {
      fixture: answeringFixture(), runs: store.runs, index: new SqliteStudioRunIndexStore(index), events: store.runStore.events, registry: new StudioRunRegistry(), server
    };
    const execution = startStudioExecution(ctx, { kind: "run", request: { input: "hi" } });
    const runId = (await execution.started).id;
    await expect(execution.completed).rejects.toThrow(/injected one-time failure/);
    return { store, index, ctx, failing, runId };
  }

  for (const at of ["the BEGIN of its final write", "the insert of its notice"] as const) {
    it(`fails at ${at}: the run ends as core saved it, with one notice of that outcome and none of "interrupted"`, async () => {
      const { store, index, failing, runId } = await settleFailingOnce(at);
      expect(failing.coreAtFailure).toEqual([["succeeded"]]);
      expect((await store.runs.get(runId))?.status).toBe("succeeded");
      expect(notices(store, runId)).toEqual([[1, "succeeded", "run.completed"]]);
      expect(body(store, runId).run.error).toBeNull();
      expect(index.get(runId)).toMatchObject({ status: "succeeded", attempt: 1 });
      expect(index.get(runId)?.owner).toBeUndefined();
      // Every recovery entry finds nothing left to end, and the run's view shows the same outcome.
      await everyEntry(store, runId);
      expect(notices(store, runId)).toEqual([[1, "succeeded", "run.completed"]]);
      expect((await studioRunView(store.runStore.index, runId, await store.runs.get(runId)))?.run.status).toBe("succeeded");
    }, 30_000);
  }

  it("a Continue of such a run is refused before it claims anything, so no attempt that never ran is notified", async () => {
    const { store, index, ctx, runId } = await settleFailingOnce("the BEGIN of its final write");
    await expect(claimStudioContinuation(ctx, runId, {}, { pid: process.pid, server: ctx.server, attempt: "continue-1" }))
      .rejects.toMatchObject({ code: "invalid_run", status: 409 });
    // The window between a Continue's claim and its refusal: the claim it takes, and its process gone before it gave the
    // claim back. Recovery then ends what the claim started.
    const last = index.get(runId)?.lastCheckpointId;
    expect(typeof last).toBe("string");
    const claimed = index.claim(runId, owner("continue-2"), { from: ["interrupted", "paused"], lastCheckpointId: last!, at: new Date().toISOString() });
    await everyEntry(store, runId);
    expect(notices(store, runId)).toEqual([[1, "succeeded", "run.completed"]]);
    expect(claimed).toBe(false);
    expect(index.get(runId)).toMatchObject({ status: "succeeded", attempt: 1 });
  }, 30_000);
});
