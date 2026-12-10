// Run notices through the dev store's own API (a real SQLite file, no server, no model). On a store opened with run
// events, every write that gives an attempt of a run its final state (succeeded, failed, cancelled, interrupted)
// queues that attempt's notice in the same write: no final state is ever visible without its notice, and no notice
// exists without its final state. A pause or a wait queues nothing. A Continue is a new attempt and notifies again.
// The notice's bytes are written once and never rebuilt. Without run events nothing changes.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowStepResult } from "@omega/core";
import { StudioDevStore, type StudioRunEventsOptions } from "../store/dev-store.js";
import { sqliteTransaction, type SqliteConnection } from "../store/sqlite.js";
import { runPolicyView } from "./durability.js";
import { StudioRunIndex, StudioRunNotices, type StudioRunOwner, type StudioRunStart } from "./run-index.js";

const ENDPOINT = "whep_01M5FFQV9R5CY4TQKFE20S58XM";
const RUN_EVENTS: StudioRunEventsOptions = { environment: "production", revision: 3 };
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-notices-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

async function open(runEvents?: StudioRunEventsOptions, at?: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location: at ?? await location(), ...(runEvents === undefined ? {} : { runEvents }) });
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
  id, workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: id, createdAt: "2026-10-13T00:00:00.000Z",
  startedAt: "2026-10-13T00:00:00.100Z", workflow, input: { input: "hi" }, steps: [], checkpoints
});
const owner = (attempt: string): StudioRunOwner => ({ pid: process.pid, server: "live-server", attempt });
const done = (at = "2026-10-13T00:00:05.000Z") => ({ steps: [step("input", 0), step("next", 1)], checkpoints: [checkpoint("c1", 0), checkpoint("c2", 1)], at });

/** The notices of a run, parsed, oldest attempt first. */
function notices(store: StudioDevStore, runId: string): Array<Record<string, any>> {
  return store.notices.forRun(runId).map((row) => ({ row, body: JSON.parse(row.body) as Record<string, any> }));
}

describe("direct callback output snapshots", () => {
  const direct = { ...RUN_EVENTS, directOrigins: ["https://hooks.example.com"] };
  it("captures core run output once per attempt and retains it after retry, resume, deletion and reopen", async () => {
    const file = await location();
    const store = await open(direct, file);
    store.policies.setWebhook("snapshot", { webhook: "https://hooks.example.com/done", webhookContext: null });
    const save = async (output: { answer: string }) => store.runs.save({
      workflow, input: { input: "hi" }, createdAt: start("snapshot").createdAt,
      run: { id: "snapshot", workflowId: workflow.id, traceId: "", status: "succeeded", startedAt: start("snapshot").startedAt,
        endedAt: done().at, supersteps: 2, output, steps: done().steps, checkpoints: done().checkpoints }
    });
    store.index.start(start("snapshot"), owner("first"));
    await save({ answer: "first run output, not the last step" });
    store.index.settle("snapshot", owner("first"), "succeeded", done());
    const first = store.notices.forRun("snapshot")[0]!;
    expect(JSON.parse(first.body)).toMatchObject({ protocol: "omega-run-callback/v1", run: { status: "succeeded", output: { answer: "first run output, not the last step" } } });
    store.notices.retryLater(first.noticeId, done().at, 503, "http_503");
    store.index.start(start("snapshot"), owner("second"));
    await save({ answer: "second run output" });
    store.index.settle("snapshot", owner("second"), "succeeded", done());
    const second = store.notices.forRun("snapshot")[1]!;
    expect(JSON.parse(second.body).run.output).toEqual({ answer: "second run output" });
    expect(second.noticeId).not.toBe(first.noticeId);
    expect(store.deleteRuns(["snapshot"]).deleted).toEqual(["snapshot"]);
    store.close();
    const reopened = await open(direct, file);
    expect(reopened.notices.get(first.noticeId)?.body).toBe(first.body);
    expect(reopened.notices.get(second.noticeId)?.body).toBe(second.body);
    expect(reopened.notices.get(first.noticeId)?.tries).toBe(1);
  });

  it("queues no direct notice for a run without a destination and snapshots null for interruption", async () => {
    const store = await open(direct);
    store.index.start(start("plain"), owner("plain1"));
    store.index.settle("plain", owner("plain1"), "succeeded", done());
    expect(store.notices.forRun("plain")).toEqual([]);
    store.policies.setWebhook("stopped", { webhook: "https://hooks.example.com/done", webhookContext: null });
    store.index.start(start("stopped"), owner("stop1"));
    store.index.interrupt("stopped", "stop1", done().at);
    expect(JSON.parse(store.notices.forRun("stopped")[0]!.body)).toMatchObject({
      protocol: "omega-run-callback/v1", run: { status: "interrupted", output: null }
    });
  });
});

describe("a run's final state and its notice are one write", () => {
  it("a succeeded attempt queues exactly one pending notice, with the run's webhook and the deployment's revision and environment", async () => {
    const store = await open(RUN_EVENTS);
    store.threads.link({ runId: "a", threadId: "thread_a", entryId: "flow", createdAt: "2026-10-13T00:00:00.000Z" });
    store.policies.setWebhook("a", { webhook: ENDPOINT, webhookContext: { ticket: "T-1042", priority: 2 } });
    store.index.start(start("a"), owner("a1"));
    expect(store.notices.forRun("a")).toEqual([]);
    store.index.settle("a", owner("a1"), "succeeded", done());
    const [only, ...rest] = notices(store, "a");
    expect(rest).toEqual([]);
    expect(only!.row).toMatchObject({ runId: "a", attempt: 1, environment: "production", state: "pending", tries: 0, lastStatus: null, lastCode: null });
    expect(only!.row.noticeId).toMatch(UUID_V7);
    expect(only!.body).toEqual({
      protocol: "omega-deploy-run-event/v1", notice_id: only!.row.noticeId, event: "run.completed",
      run: {
        id: "a", thread_id: "thread_a", assistant_id: null, preset: null, workflow_id: "flow", revision: 3, environment: "production", status: "succeeded",
        attempt: 1, trigger: { kind: "api", cron_id: null }, created_at: "2026-10-13T00:00:00.000Z", started_at: "2026-10-13T00:00:00.100Z",
        ended_at: "2026-10-13T00:00:05.000Z", supersteps: 2, error: null, trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        webhook: ENDPOINT, webhook_context: { ticket: "T-1042", priority: 2 }
      },
      usage: null
    });
  });

  it("a run started with a preset names its id and version in the notice; a run without one carries null, and no name or metadata leaks", async () => {
    const store = await open(RUN_EVENTS);
    const metadata = { studioPreset: { id: "preset_fast", name: "Secret name", version: 3, agents: { support: { model: "m" } } }, tenant: "acme" };
    store.index.start({ ...start("with"), input: { input: "hi", metadata } } as StudioRunStart, owner("w1"));
    store.index.settle("with", owner("w1"), "succeeded", done());
    store.index.start(start("without"), owner("n1"));
    store.index.settle("without", owner("n1"), "succeeded", done());
    const [withPreset] = notices(store, "with");
    expect(withPreset!.body.run).toMatchObject({ assistant_id: "preset_fast", preset: { id: "preset_fast", version: 3 } });
    expect(withPreset!.row.body).not.toContain("Secret name");
    expect(withPreset!.row.body).not.toContain("acme");
    const [plain] = notices(store, "without");
    expect(plain!.body.run).toMatchObject({ assistant_id: null, preset: null });
  });

  it("a preset version that is not a safe integer from 1 (0, 1e21, 2**53) gives preset null and assistant_id null, and the notice is still queued", async () => {
    const store = await open(RUN_EVENTS);
    const versions: Array<[string, number]> = [["zero", 0], ["huge", 1e21], ["unsafe", 2 ** 53]];
    for (const [id, version] of versions) {
      store.index.start({ ...start(id), input: { input: "hi", metadata: { studioPreset: { id: "preset_fast", name: "N", version, agents: {} } } } } as StudioRunStart, owner(id));
      store.index.settle(id, owner(id), "succeeded", done());
      const [only] = notices(store, id);
      expect(only!.body.run).toMatchObject({ assistant_id: null, preset: null });
    }
  });

  it("a polluted Object.prototype.studioPreset gives a run without start metadata no preset", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("clean"), owner("c1"));
    const proto = Object.prototype as Record<string, unknown>;
    proto.studioPreset = { id: "polluted", name: "N", version: 9, agents: {} };
    try {
      store.index.settle("clean", owner("c1"), "succeeded", done());
    } finally { delete proto.studioPreset; }
    const [only] = notices(store, "clean");
    expect(only!.body.run).toMatchObject({ assistant_id: null, preset: null });
  });

  it("an old row with no start metadata (the column NULL) builds a notice with preset null", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("old"), owner("o1"));
    (store.index as unknown as { db: { exec(sql: string): void } }).db.exec("UPDATE studio_runs SET start_metadata_json = NULL WHERE id = 'old'");
    store.index.settle("old", owner("o1"), "succeeded", done());
    const [only] = notices(store, "old");
    expect(only!.body.run).toMatchObject({ assistant_id: null, preset: null });
  });

  it("every final attempt is notified on a server that sends run events, a run without a webhook too (webhook null)", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("plain"), owner("p1"));
    store.index.settle("plain", owner("p1"), "failed", done());
    const [notice] = notices(store, "plain");
    expect(notice!.body.event).toBe("run.failed");
    expect(notice!.body.run).toMatchObject({ status: "failed", error: { type: "RunFailed", code: "internal" }, webhook: null, webhook_context: null, thread_id: null });
  });

  it("a pause or a wait queues nothing; the run's later end does", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("p"), owner("p1"));
    store.index.settle("p", owner("p1"), "paused", done());
    store.index.start(start("w"), owner("w1"));
    store.index.settle("w", owner("w1"), "waiting", done());
    expect([...store.notices.forRun("p"), ...store.notices.forRun("w")]).toEqual([]);
    expect(store.index.cancelUnowned("p", ["paused"], "2026-10-13T00:00:09.000Z")).toBe(true);
    const [cancelled] = notices(store, "p");
    expect(cancelled!.body.run).toMatchObject({ status: "cancelled", attempt: 1, error: { type: "RunCancelled", code: "cancelled" }, ended_at: "2026-10-13T00:00:09.000Z" });
  });

  it("cancelled while owned, interrupted, and interrupted by the server's shutdown each queue their notice", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("c"), owner("c1"));
    expect(store.index.cancelOwned("c", "c1", "2026-10-13T00:00:02.000Z")).toBe(true);
    store.index.start(start("i"), owner("i1"));
    expect(store.index.interrupt("i", "i1", "2026-10-13T00:00:03.000Z")).toBe(true);
    store.notices.shutdown();
    store.index.start(start("s"), owner("s1"));
    expect(store.index.interrupt("s", "s1", "2026-10-13T00:00:04.000Z")).toBe(true);
    expect(notices(store, "c")[0]!.body.run).toMatchObject({ status: "cancelled", error: { code: "cancelled" } });
    expect(notices(store, "i")[0]!.body.run).toMatchObject({ status: "interrupted", error: { type: "RunInterrupted", code: "interrupted" } });
    expect(notices(store, "s")[0]!.body.run).toMatchObject({ status: "interrupted", error: { type: "RunInterrupted", code: "shutdown" } });
    for (const id of ["c", "i", "s"]) expect(notices(store, id)[0]!.body.event).toBe("run.failed");
  });

  it("a queued run that never started is attempt 1 with no start time, cancelled or failed", async () => {
    const store = await open(RUN_EVENTS);
    store.index.queue({ id: "q1", workflowId: "flow", createdAt: "2026-10-13T00:00:00.000Z", workflow, input: { input: "hi" } });
    store.index.queue({ id: "q2", workflowId: "flow", createdAt: "2026-10-13T00:00:00.000Z", workflow, input: { input: "hi" } });
    expect(store.index.cancelUnowned("q1", ["queued"], "2026-10-13T00:00:30.000Z")).toBe(true);
    expect(store.index.failQueued("q2", "2026-10-13T00:00:31.000Z")).toBe(true);
    expect(notices(store, "q1")[0]!.body.run).toMatchObject({ status: "cancelled", attempt: 1, started_at: null, supersteps: 0, trace_id: null });
    expect(notices(store, "q2")[0]!.body.run).toMatchObject({ status: "failed", attempt: 1, started_at: null, supersteps: 0 });
  });

  it("one notice per attempt: a Continue is a new attempt with its own notice id; a cancel after an interruption adds none", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("r", [checkpoint("c1", 0)]), owner("r1"));
    expect(store.index.interrupt("r", "r1", "2026-10-13T00:00:02.000Z")).toBe(true);
    expect(store.index.claim("r", owner("r2"), { from: ["interrupted"], lastCheckpointId: "c1", at: "2026-10-13T00:00:03.000Z" })).toBe(true);
    store.index.settle("r", owner("r2"), "succeeded", done("2026-10-13T00:00:06.000Z"));
    const [first, second] = notices(store, "r");
    expect(first!.body.run).toMatchObject({ attempt: 1, status: "interrupted" });
    expect(second!.body.run).toMatchObject({ attempt: 2, status: "succeeded", ended_at: "2026-10-13T00:00:06.000Z" });
    expect(second!.row.noticeId).not.toBe(first!.row.noticeId);

    store.index.start(start("x", [checkpoint("c1", 0)]), owner("x1"));
    expect(store.index.interrupt("x", "x1", "2026-10-13T00:00:02.000Z")).toBe(true);
    expect(store.index.cancelUnowned("x", ["interrupted"], "2026-10-13T00:00:04.000Z")).toBe(true);
    expect(store.index.get("x")?.status).toBe("cancelled");
    expect(notices(store, "x").map((notice) => [notice.body.run.attempt, notice.body.run.status])).toEqual([[1, "interrupted"]]);
  });

  it("never shows a final state without its notice: when the notice cannot be written, the final state is not written either", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("a"), owner("a1"));
    store.sqlite.exec("CREATE TRIGGER refuse_notice BEFORE INSERT ON studio_run_notices BEGIN SELECT RAISE(ABORT, 'notice refused'); END;");
    expect(() => store.index.settle("a", owner("a1"), "succeeded", done())).toThrow(/notice refused/);
    expect(() => store.index.interrupt("a", "a1", "2026-10-13T00:00:03.000Z")).toThrow(/notice refused/);
    expect(store.index.get("a")).toMatchObject({ status: "running", owner: owner("a1") });
    store.sqlite.exec("DROP TRIGGER refuse_notice;");
    store.index.settle("a", owner("a1"), "succeeded", done());
    expect(store.index.get("a")?.status).toBe("succeeded");
    expect(store.notices.forRun("a")).toHaveLength(1);
  });

  it("works inside a transaction the caller already holds (a run whose checkpoints are saved only at its end)", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("e"), owner("e1"));
    sqliteTransaction(store.sqlite, () => { store.index.settle("e", owner("e1"), "succeeded", done()); });
    expect(store.index.get("e")?.status).toBe("succeeded");
    expect(store.notices.forRun("e")).toHaveLength(1);
    // And a failing notice inside that transaction rolls back the caller's whole write.
    store.index.start(start("f"), owner("f1"));
    store.sqlite.exec("CREATE TRIGGER refuse_notice BEFORE INSERT ON studio_run_notices BEGIN SELECT RAISE(ABORT, 'notice refused'); END;");
    expect(() => sqliteTransaction(store.sqlite, () => { store.index.settle("f", owner("f1"), "succeeded", done()); })).toThrow(/notice refused/);
    expect(store.index.get("f")?.status).toBe("running");
  });

  it("writes the notice's bytes once: a reopened store and every later state change keep them byte for byte", async () => {
    const file = await location();
    const first = await open(RUN_EVENTS, file);
    first.policies.setWebhook("a", { webhook: ENDPOINT, webhookContext: null });
    first.index.start(start("a"), owner("a1"));
    first.index.settle("a", owner("a1"), "succeeded", done());
    const [row] = first.notices.forRun("a");
    first.close();
    const second = await open({ environment: "production", revision: 9 }, file);
    expect(second.notices.get(row!.noticeId)?.body).toBe(row!.body);
    second.notices.retryLater(row!.noticeId, "2026-10-13T00:01:00.000Z", 503, "relay_unavailable");
    second.notices.retryLater(row!.noticeId, "2026-10-13T00:02:00.000Z", null, "network");
    expect(second.notices.get(row!.noticeId)).toMatchObject({ body: row!.body, state: "pending", tries: 2, lastStatus: null, lastCode: "network" });
    second.notices.sent(row!.noticeId, "2026-10-13T00:02:01.000Z", { eventId: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", webhookStatus: "targeted" });
    expect(second.notices.get(row!.noticeId)).toMatchObject({
      body: row!.body, state: "sent", tries: 3, lastStatus: 202, eventId: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", webhookStatus: "targeted",
      settledAt: "2026-10-13T00:02:01.000Z"
    });
  });

  it("a Continue given back before it ran leaves the attempt number as it was: a later cancel adds no notice", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("r", [checkpoint("c1", 0)]), owner("r1"));
    expect(store.index.interrupt("r", "r1", "2026-10-13T00:00:02.000Z")).toBe(true);
    expect(store.index.claim("r", owner("r2"), { from: ["interrupted", "paused"], lastCheckpointId: "c1", at: "2026-10-13T00:00:03.000Z" })).toBe(true);
    expect(store.index.get("r")?.attempt).toBe(2);
    store.index.release("r", owner("r2"), "interrupted", "2026-10-13T00:00:02.000Z");
    expect(store.index.get("r")).toMatchObject({ status: "interrupted", attempt: 1, interruptedAt: "2026-10-13T00:00:02.000Z" });
    expect(store.index.cancelUnowned("r", ["interrupted"], "2026-10-13T00:00:04.000Z")).toBe(true);
    expect(store.index.get("r")?.status).toBe("cancelled");
    expect(notices(store, "r").map((notice) => [notice.body.run.attempt, notice.body.run.status])).toEqual([[1, "interrupted"]]);
  });

  it("a Continue given back before it ran leaves no gap: the next Continue that runs is the next attempt", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("g", [checkpoint("c1", 0)]), owner("g1"));
    expect(store.index.interrupt("g", "g1", "2026-10-13T00:00:02.000Z")).toBe(true);
    const claim = { from: ["interrupted", "paused"] as const, lastCheckpointId: "c1", at: "2026-10-13T00:00:03.000Z" };
    expect(store.index.claim("g", owner("g2"), claim)).toBe(true);
    store.index.release("g", owner("g2"), "interrupted", "2026-10-13T00:00:02.000Z");
    expect(store.index.claim("g", owner("g3"), claim)).toBe(true);
    expect(store.index.get("g")?.attempt).toBe(2);
    store.index.settle("g", owner("g3"), "succeeded", done("2026-10-13T00:00:06.000Z"));
    expect(notices(store, "g").map((notice) => [notice.body.run.attempt, notice.body.run.status])).toEqual([[1, "interrupted"], [2, "succeeded"]]);
  });

  it("without run events nothing is queued, and the final writes behave as before", async () => {
    const store = await open();
    expect(store.notices.enabled).toBe(false);
    store.policies.setWebhook("a", { webhook: ENDPOINT, webhookContext: null });
    store.index.start(start("a"), owner("a1"));
    store.index.settle("a", owner("a1"), "succeeded", done());
    store.index.start(start("b"), owner("b1"));
    expect(store.index.interrupt("b", "b1", "2026-10-13T00:00:03.000Z")).toBe(true);
    expect([...store.notices.forRun("a"), ...store.notices.forRun("b")]).toEqual([]);
    expect(store.index.get("a")?.status).toBe("succeeded");
  });
});

/**
 * A connection over the store's own that says whether it is in a transaction (as node:sqlite's `isTransaction` does),
 * and whose refusal of a BEGIN inside a transaction is worded differently from node:sqlite's.
 */
function sayingConnection(db: SqliteConnection): SqliteConnection & { readonly isTransaction: boolean } {
  let open = false;
  return {
    get isTransaction() { return open; },
    exec(sql: string) {
      const statement = sql.trim().replace(/;$/, "").trim().toUpperCase();
      if (statement.startsWith("BEGIN")) {
        if (open) throw new Error("cannot open a transaction: one is already open");
        db.exec(sql);
        open = true;
        return;
      }
      db.exec(sql);
      if (statement === "COMMIT" || statement === "END" || statement === "ROLLBACK") open = false;
    },
    prepare: (sql: string) => db.prepare(sql),
    close: () => db.close()
  };
}

/** A connection over the store's own that cannot say whether it is in a transaction. */
function silentConnection(db: SqliteConnection): SqliteConnection {
  return { exec: (sql: string) => db.exec(sql), prepare: (sql: string) => db.prepare(sql), close: () => db.close() };
}

describe("a final write inside a transaction the caller already holds", () => {
  it("asks the connection whether it is in one, when it can say, instead of reading the wording of its refusal", async () => {
    const store = await open(RUN_EVENTS);
    const db = sayingConnection(store.sqlite);
    const index = new StudioRunIndex(db, new StudioRunNotices(db, RUN_EVENTS));
    index.start(start("t"), owner("t1"));
    db.exec("BEGIN IMMEDIATE;");
    index.settle("t", owner("t1"), "succeeded", done());
    db.exec("COMMIT;");
    expect(index.get("t")?.status).toBe("succeeded");
    expect(store.notices.forRun("t")).toHaveLength(1);
    // With no transaction held, the write is its own.
    index.start(start("u"), owner("u1"));
    index.settle("u", owner("u1"), "failed", done());
    expect(db.isTransaction).toBe(false);
    expect(store.notices.forRun("u")).toHaveLength(1);
    // A notice that cannot be written still undoes the caller's whole write.
    index.start(start("v"), owner("v1"));
    store.sqlite.exec("CREATE TRIGGER refuse_notice BEFORE INSERT ON studio_run_notices BEGIN SELECT RAISE(ABORT, 'notice refused'); END;");
    db.exec("BEGIN IMMEDIATE;");
    expect(() => index.settle("v", owner("v1"), "succeeded", done())).toThrow(/notice refused/);
    db.exec("ROLLBACK;");
    expect(index.get("v")?.status).toBe("running");
    expect(store.notices.forRun("v")).toEqual([]);
  });

  it("on a connection that cannot say, reads SQLite's refusal of a nested BEGIN", async () => {
    const store = await open(RUN_EVENTS);
    const db = silentConnection(store.sqlite);
    const index = new StudioRunIndex(db, new StudioRunNotices(db, RUN_EVENTS));
    index.start(start("p"), owner("p1"));
    sqliteTransaction(db, () => { index.settle("p", owner("p1"), "succeeded", done()); });
    expect(index.get("p")?.status).toBe("succeeded");
    expect(store.notices.forRun("p")).toHaveLength(1);
  });
});

describe("what a run shows about its notices", () => {
  it("a run with no policy row of its own (a fork) shows its notices too; one with neither shows no policy", async () => {
    const store = await open(RUN_EVENTS);
    store.index.start(start("f"), owner("f1"));
    store.index.settle("f", owner("f1"), "succeeded", done());
    const [row] = store.notices.forRun("f");
    const view = runPolicyView(store.policies.get("f"));
    expect(view).toMatchObject({ runEvents: [{ noticeId: row!.noticeId, attempt: 1, event: "run.completed", state: "pending", code: null }] });
    expect(view).not.toHaveProperty("webhook");
    const plain = await open();
    plain.index.start(start("n"), owner("n1"));
    plain.index.settle("n", owner("n1"), "succeeded", done());
    expect(plain.policies.get("n")).toBeUndefined();
  });

  it("its policy view says it names a webhook and lists its notices' states, never the webhook or its context", async () => {
    const store = await open(RUN_EVENTS);
    store.policies.set({ runId: "a", createdAt: "2026-10-13T00:00:00.000Z" });
    store.policies.setWebhook("a", { webhook: ENDPOINT, webhookContext: { secretish: "context-value" } });
    store.index.start(start("a"), owner("a1"));
    store.index.settle("a", owner("a1"), "succeeded", done());
    const [row] = store.notices.forRun("a");
    const pending = runPolicyView(store.policies.get("a"));
    expect(pending).toMatchObject({ webhook: true, runEvents: [{ noticeId: row!.noticeId, attempt: 1, event: "run.completed", state: "pending", code: null, webhookStatus: null }] });
    store.notices.sent(row!.noticeId, "2026-10-13T00:00:06.000Z", { eventId: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", webhookStatus: "unmatched" });
    expect(runPolicyView(store.policies.get("a"))?.runEvents).toEqual([
      { noticeId: row!.noticeId, attempt: 1, event: "run.completed", state: "sent", code: null, webhookStatus: "unmatched" }
    ]);
    const text = JSON.stringify(runPolicyView(store.policies.get("a")));
    expect(text).not.toContain(ENDPOINT);
    expect(text).not.toContain("context-value");
    expect(store.policies.webhookOf("a")).toEqual({ webhook: ENDPOINT, webhookContext: { secretish: "context-value" } });
  });

  it("a run with no webhook and no notices shows the policy view it always did", async () => {
    const store = await open();
    store.policies.set({ runId: "a", durability: "exit", createdAt: "2026-10-13T00:00:00.000Z" });
    expect(runPolicyView(store.policies.get("a"))).toEqual({
      multitaskStrategy: null, onDisconnect: "continue", afterSeconds: null, durability: "exit", startAfter: null, rerunOf: null
    });
    expect(store.policies.webhookOf("a")).toBeUndefined();
  });

  it("on a server that holds its notices, a run says so only while a notice of it is waiting or still to come", async () => {
    const held = "Run events are held: the sentence this server was given.";
    const store = await open({ ...RUN_EVENTS, held });
    const shows = (runId: string) => runPolicyView(store.policies.get(runId))?.runEventsHeld;
    for (const id of ["sent", "rejected", "expired", "paused", "running"]) store.policies.setWebhook(id, { webhook: ENDPOINT, webhookContext: null });
    // Notices still to come: the run names a webhook and has not ended (not started yet, running, paused).
    expect(shows("running")).toBe(held);
    store.index.start(start("running"), owner("running1"));
    store.index.start(start("paused"), owner("paused1"));
    store.index.settle("paused", owner("paused1"), "paused", done());
    // A notice waiting: each of these runs ended, and its notice is pending.
    for (const id of ["sent", "rejected", "expired"]) {
      store.index.start(start(id), owner(`${id}1`));
      store.index.settle(id, owner(`${id}1`), "succeeded", done());
      expect(shows(id), id).toBe(held);
    }
    const noticeOf = (runId: string) => store.notices.forRun(runId)[0]!.noticeId;
    store.notices.sent(noticeOf("sent"), "2026-10-13T00:00:06.000Z", { eventId: null, webhookStatus: "targeted" });
    store.notices.rejected(noticeOf("rejected"), "2026-10-13T00:00:06.000Z", 400, "invalid_field");
    expect(store.notices.expire("2026-10-13T00:00:05.001Z", "2026-10-16T00:00:06.000Z")).toBe(1);
    // Every notice of these runs went out, was refused or expired, and none is to come: nothing is held for them.
    for (const id of ["sent", "rejected", "expired"]) {
      expect(store.notices.forRun(id).map((row) => row.state), id).not.toContain("pending");
      expect(shows(id), id).toBeUndefined();
      expect(runPolicyView(store.policies.get(id)), id).toMatchObject({ webhook: true, runEvents: [{ attempt: 1 }] });
    }
    expect(shows("running")).toBe(held);
    expect(shows("paused")).toBe(held);
  });

  it("deleting a run whole deletes its webhook and keeps its notice for delivery", async () => {
    const store = await open(RUN_EVENTS);
    store.policies.setWebhook("a", { webhook: ENDPOINT, webhookContext: null });
    store.index.start(start("a"), owner("a1"));
    store.index.settle("a", owner("a1"), "succeeded", done());
    expect(store.deleteRuns(["a"]).deleted).toEqual(["a"]);
    expect(store.policies.webhookOf("a")).toBeUndefined();
    expect(store.notices.forRun("a")).toHaveLength(1);
  });
});

describe("the notice queue", () => {
  async function three(): Promise<{ store: StudioDevStore; ids: string[] }> {
    const store = await open(RUN_EVENTS);
    const ids: string[] = [];
    for (const [index, id] of ["a", "b", "c"].entries()) {
      store.index.start(start(id), owner(`${id}1`));
      store.index.settle(id, owner(`${id}1`), "succeeded", done(`2026-10-13T00:00:0${index + 1}.000Z`));
      ids.push(store.notices.forRun(id)[0]!.noticeId);
    }
    return { store, ids };
  }

  it("gives due notices of its own environment, oldest first, and holds one retried later until its time", async () => {
    const { store, ids } = await three();
    expect(store.notices.due("2026-10-13T01:00:00.000Z", 10).map((row) => row.noticeId)).toEqual(ids);
    expect(store.notices.due("2026-10-13T01:00:00.000Z", 2).map((row) => row.noticeId)).toEqual(ids.slice(0, 2));
    store.notices.retryLater(ids[0]!, "2026-10-13T02:00:00.000Z", 429, "rate_limited");
    expect(store.notices.due("2026-10-13T01:00:00.000Z", 10).map((row) => row.noticeId)).toEqual(ids.slice(1));
    // Oldest notice first: the one retried later keeps its place once it is due again.
    expect(store.notices.due("2026-10-13T02:00:00.000Z", 10).map((row) => row.noticeId)).toEqual(ids);
    expect(store.notices.pendingCount()).toBe(3);
    const preview = await open({ environment: "preview", revision: 3 }, store.location);
    expect(preview.notices.due("2026-10-13T03:00:00.000Z", 10)).toEqual([]);
  });

  it("marks a notice rejected, expires old pending ones, caps the queue and purges settled ones", async () => {
    const { store, ids } = await three();
    store.notices.rejected(ids[0]!, "2026-10-13T00:10:00.000Z", 400, "invalid_field");
    expect(store.notices.get(ids[0]!)).toMatchObject({ state: "rejected", lastStatus: 400, lastCode: "invalid_field", tries: 1, settledAt: "2026-10-13T00:10:00.000Z" });
    expect(store.notices.capPending(1, "2026-10-13T00:11:00.000Z")).toBe(1);
    expect(store.notices.get(ids[1]!)).toMatchObject({ state: "expired", lastCode: "queue_cap" });
    expect(store.notices.get(ids[2]!)?.state).toBe("pending");
    // The queue's clock is the notice's creation time (its run's end): 72 hours later it expires.
    const created = store.notices.get(ids[2]!)!.createdAt;
    expect(store.notices.expire(created, "2026-10-16T00:00:00.000Z")).toBe(0);
    expect(store.notices.expire(new Date(Date.parse(created) + 1).toISOString(), "2026-10-16T00:00:04.000Z")).toBe(1);
    expect(store.notices.get(ids[2]!)).toMatchObject({ state: "expired", lastCode: "expired" });
    expect(store.notices.pendingCount()).toBe(0);
    expect(store.notices.purge("2026-10-13T00:10:00.000Z")).toBe(0);
    expect(store.notices.purge("2026-10-20T00:00:00.000Z")).toBe(3);
    expect(store.notices.forRun("a")).toEqual([]);
  });
});
