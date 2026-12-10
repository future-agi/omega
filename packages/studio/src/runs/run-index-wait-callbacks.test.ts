// SOURCE_ONLY_UNRUN: direct wait callbacks through the real file-backed dev store.
// Central notices remain terminal-only; a direct wait must not consume the attempt's end identity.
import { Buffer } from "node:buffer";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowStepResult } from "@omega/core";
import { buildStudioRunNotice, isStudioRunNoticeStatus, serializeStudioRunNotice } from "@omega/studio-protocol";
import { StudioDevStore, type StudioRunEventsOptions } from "../store/dev-store.js";
import { StudioRunOwnershipLost, type StudioRunOwner, type StudioRunStart } from "./run-index.js";

const CENTRAL: StudioRunEventsOptions = { environment: "production", revision: 3 };
const DIRECT: StudioRunEventsOptions = { ...CENTRAL, directOrigins: ["https://hooks.example.com"] };
const WEBHOOK = "https://hooks.example.com/wait";
const CONTEXT = { ticket: "T-1042", priority: 2 };
const CREATED = "2026-10-13T00:00:00.000Z";
const STARTED = "2026-10-13T00:00:00.100Z";
const WAITED = "2026-10-13T00:00:05.000Z";
const ENDED = "2026-10-13T00:00:09.000Z";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WAIT_STATUSES = ["waiting", "paused"] as const;
const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const stores: StudioDevStore[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-wait-callbacks-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

async function open(runEvents: StudioRunEventsOptions = DIRECT, at?: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location: at ?? await location(), runEvents });
  stores.push(store);
  return store;
}

const checkpoint = (id: string, superstep: number, state: AgentWorkflowCheckpoint["state"] = {}): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep, createdAt: "2026-10-13T00:00:01.000Z",
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["next"], state
});
const step = (nodeId: string, superstep: number) => ({
  nodeId, superstep, status: "succeeded", output: { not_the_run_output: true }
}) as unknown as AgentWorkflowStepResult;
const owner = (attempt: string): StudioRunOwner => ({ pid: process.pid, server: "wait-test-server", attempt });
const start = (id: string, checkpoints: AgentWorkflowCheckpoint[] = []): StudioRunStart => ({
  id, workflowId: workflow.id, traceId: TRACE, executionId: id, createdAt: CREATED, startedAt: STARTED,
  workflow, input: { input: "hi" }, steps: [], checkpoints
});
const progress = (checkpoints: AgentWorkflowCheckpoint[] = [checkpoint("c1", 0), checkpoint("c2", 1)], at = WAITED) => ({
  steps: [step("input", 0), step("next", 1)], checkpoints, at
});

function prepare(store: StudioDevStore, id: string): void {
  store.threads.link({ runId: id, threadId: "thread_wait", entryId: workflow.id, createdAt: CREATED });
  store.policies.setWebhook(id, { webhook: WEBHOOK, webhookContext: CONTEXT });
  store.index.start(start(id, [checkpoint("stale-start", 0, { stale: true })]), owner(`${id}-1`));
}

/** Make two attempts that each wait and then end without incrementing their attempt on cancellation. */
function waitAndCancelTwice(store: StudioDevStore, id: string): void {
  prepare(store, id);
  store.index.settle(id, owner(`${id}-1`), "waiting", progress());
  expect(store.index.cancelUnowned(id, ["waiting"], ENDED)).toBe(true);
  expect(store.index.claim(id, owner(`${id}-2`), {
    from: ["cancelled"], lastCheckpointId: "c2", at: "2026-10-13T00:00:10.000Z"
  })).toBe(true);
  store.index.settle(id, owner(`${id}-2`), "paused", progress(undefined, "2026-10-13T00:00:15.000Z"));
  expect(store.index.cancelUnowned(id, ["paused"], "2026-10-13T00:00:19.000Z")).toBe(true);
}

describe("direct wait callbacks", () => {
  it.each(WAIT_STATUSES)("queues one %s callback with the last checkpoint and terminal identity fields", async (status) => {
    const store = await open();
    const id = `body-${status}`;
    prepare(store, id);
    const last = checkpoint("last-checkpoint", 1, { decision: { approved: false }, text: "café" });
    store.index.settle(id, owner(`${id}-1`), status, progress([checkpoint("first-checkpoint", 0, { old: true }), last]));
    const rows = store.notices.forRun(id);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      runId: id, attempt: 1, kind: "wait", environment: "production", state: "pending", tries: 0,
      nextTryAt: WAITED, createdAt: WAITED, settledAt: null, lastStatus: null, lastCode: null
    });
    expect(row.noticeId).toMatch(UUID_V7);
    const body = JSON.parse(row.body);
    expect(body).toMatchObject({
      protocol: "omega-run-callback/v1", notice_id: row.noticeId, event: "run.waiting", usage: null,
      run: {
        id, thread_id: "thread_wait", assistant_id: null, workflow_id: workflow.id, revision: 3, environment: "production",
        status, attempt: 1, trigger: { kind: "api", cron_id: null }, created_at: CREATED, started_at: STARTED,
        ended_at: WAITED, error: null, output: null, trace_id: TRACE, webhook: WEBHOOK, webhook_context: CONTEXT
      }
    });
    expect(body.run.checkpoint).toEqual({ id: last.id, superstep: last.superstep, state: last.state });
    expect(store.index.get(id)).toMatchObject({ status, attempt: 1, lastCheckpointId: last.id });
    expect(store.index.get(id)?.owner).toBeUndefined();
  });

  it("uses a null checkpoint when the waiting attempt saved none", async () => {
    const store = await open();
    prepare(store, "no-checkpoint");
    store.index.settle("no-checkpoint", owner("no-checkpoint-1"), "waiting", progress([]));
    const rows = store.notices.forRun("no-checkpoint");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.body).run).toMatchObject({ status: "waiting", checkpoint: null, error: null, output: null });
  });

  it("keeps checkpoint state at the 65536-byte UTF-8 limit", async () => {
    const store = await open();
    prepare(store, "at-limit");
    const state = { value: "é".repeat(32_762) };
    expect(Buffer.byteLength(JSON.stringify(state), "utf8")).toBe(65_536);
    const last = checkpoint("at-limit-checkpoint", 1, state);
    store.index.settle("at-limit", owner("at-limit-1"), "waiting", progress([last]));
    const rows = store.notices.forRun("at-limit");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.body).run.checkpoint).toEqual({ id: last.id, superstep: 1, state });
  });

  it("measures the state callers read, not a goto's scheduling fields: a public state under the limit is kept", async () => {
    const store = await open();
    prepare(store, "goto-limit");
    const rawState = { value: "a".repeat(60_000), gotoRuns: ["b".repeat(10_000)], gotoRun: { note: "c".repeat(10_000) } };
    expect(Buffer.byteLength(JSON.stringify(rawState), "utf8")).toBeGreaterThan(65_536);
    const last = checkpoint("goto-limit-checkpoint", 1, rawState);
    store.index.settle("goto-limit", owner("goto-limit-1"), "waiting", progress([last]));
    const rows = store.notices.forRun("goto-limit");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.body).run.checkpoint).toEqual({ id: last.id, superstep: 1, state: { value: "a".repeat(60_000) } });
  });

  it("omits checkpoint state above the 65536-byte UTF-8 limit", async () => {
    const store = await open();
    prepare(store, "over-limit");
    const state = { value: "é".repeat(32_762) + "a" };
    expect(Buffer.byteLength(JSON.stringify(state), "utf8")).toBe(65_537);
    expect(JSON.stringify(state).length).toBeLessThan(65_536);
    const last = checkpoint("over-limit-checkpoint", 1, state);
    store.index.settle("over-limit", owner("over-limit-1"), "paused", progress([last]));
    const rows = store.notices.forRun("over-limit");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.body).run.checkpoint).toEqual({ id: last.id, superstep: 1, state: null, state_omitted: "too_large" });
  });

  it.each(WAIT_STATUSES)("queues nothing for %s without a webhook", async (status) => {
    const store = await open();
    store.index.start(start("plain"), owner("plain-1"));
    store.index.settle("plain", owner("plain-1"), status, progress());
    expect(store.index.get("plain")?.status).toBe(status);
    expect(store.notices.forRun("plain")).toEqual([]);
    expect(store.notices.pendingCount()).toBe(0);
  });

  it.each(WAIT_STATUSES)("leaves central %s silent and central succeeded bytes unchanged", async (status) => {
    const store = await open(CENTRAL);
    prepare(store, "central");
    store.index.settle("central", owner("central-1"), status, progress());
    expect(store.notices.forRun("central")).toEqual([]);
    expect(isStudioRunNoticeStatus(status)).toBe(false);
    expect(store.index.claim("central", owner("central-2"), { from: [status], lastCheckpointId: "c2", at: "2026-10-13T00:00:06.000Z" })).toBe(true);
    store.index.settle("central", owner("central-2"), "succeeded", progress(undefined, ENDED));
    const rows = store.notices.forRun("central");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    const canonical = serializeStudioRunNotice(buildStudioRunNotice({
      noticeId: row.noticeId, runId: "central", threadId: "thread_wait", workflowId: "flow", revision: 3, environment: "production",
      status: "succeeded", attempt: 2, trigger: { kind: "api", cronId: null }, createdAt: CREATED, startedAt: STARTED,
      endedAt: ENDED, supersteps: 2, traceId: TRACE, webhook: WEBHOOK, webhookContext: CONTEXT
    }));
    // Frozen base serialization also catches a coordinated change to both the builder and the queue.
    const frozen = `{"protocol":"omega-deploy-run-event/v1","notice_id":"${row.noticeId}","event":"run.completed","run":{"id":"central","thread_id":"thread_wait","assistant_id":null,"preset":null,"workflow_id":"flow","revision":3,"environment":"production","status":"succeeded","attempt":2,"trigger":{"kind":"api","cron_id":null},"created_at":"2026-10-13T00:00:00.000Z","started_at":"2026-10-13T00:00:00.100Z","ended_at":"2026-10-13T00:00:09.000Z","supersteps":2,"error":null,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","webhook":"https://hooks.example.com/wait","webhook_context":{"ticket":"T-1042","priority":2}},"usage":null}`;
    expect(canonical).toBe(frozen);
    expect(row.body).toBe(frozen);
  });

  it.each(WAIT_STATUSES)("keeps the %s wait and cancelled end for the same attempt", async (status) => {
    const store = await open();
    prepare(store, "cancel");
    store.index.settle("cancel", owner("cancel-1"), status, progress());
    const before = store.notices.forRun("cancel");
    expect(store.index.cancelUnowned("cancel", [status], ENDED)).toBe(true);
    expect(store.index.get("cancel")).toMatchObject({ status: "cancelled", attempt: 1 });
    const rows = store.notices.forRun("cancel");
    expect(rows).toMatchObject([{ runId: "cancel", attempt: 1, kind: "wait" }, { runId: "cancel", attempt: 1, kind: "end" }]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.body).toBe(before[0]!.body);
    expect(rows[1]!.noticeId).toMatch(UUID_V7);
    expect(rows[1]!.noticeId).not.toBe(rows[0]!.noticeId);
    expect(JSON.parse(rows[0]!.body)).toMatchObject({ event: "run.waiting", run: { status, attempt: 1, ended_at: WAITED } });
    expect(JSON.parse(rows[1]!.body)).toMatchObject({
      protocol: "omega-run-callback/v1", event: "run.failed", notice_id: rows[1]!.noticeId,
      run: { status: "cancelled", attempt: 1, ended_at: ENDED, error: { type: "RunCancelled", code: "cancelled" }, output: null }
    });
  });

  it.each(WAIT_STATUSES)("Continue from %s queues an attempt 2 end without replacing the wait", async (status) => {
    const store = await open();
    prepare(store, "continue");
    store.index.settle("continue", owner("continue-1"), status, progress());
    const before = store.notices.forRun("continue");
    expect(store.index.claim("continue", owner("continue-2"), { from: [status], lastCheckpointId: "c2", at: "2026-10-13T00:00:06.000Z" })).toBe(true);
    store.index.settle("continue", owner("continue-2"), "succeeded", progress(undefined, ENDED));
    const rows = store.notices.forRun("continue");
    expect(rows).toMatchObject([{ attempt: 1, kind: "wait" }, { attempt: 2, kind: "end" }]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.body).toBe(before[0]!.body);
    expect(rows[1]!.noticeId).not.toBe(rows[0]!.noticeId);
    expect(JSON.parse(rows[1]!.body)).toMatchObject({ event: "run.completed", run: { status: "succeeded", attempt: 2, ended_at: ENDED } });
  });

  it("a repeated waiting settle and queue attempt keep exactly one wait row", async () => {
    const store = await open();
    prepare(store, "repeat");
    store.index.settle("repeat", owner("repeat-1"), "waiting", progress());
    const before = store.notices.forRun("repeat");
    // Settlement clears ownership. A duplicate delivery must not bypass the existing owner fence.
    expect(() => store.index.settle("repeat", owner("repeat-1"), "waiting", progress())).toThrow(StudioRunOwnershipLost);
    // Exercise per-kind queue deduplication too, rather than testing only the owner fence.
    expect(store.notices.queueFor("repeat", "2026-10-13T00:00:06.000Z")).toBeUndefined();
    expect(before).toHaveLength(1);
    expect(store.notices.forRun("repeat")).toEqual(before);
    expect(before[0]).toMatchObject({ attempt: 1, kind: "wait" });
  });

  it("adopting a stored paused record without an owner queues nothing", async () => {
    const store = await open();
    store.policies.setWebhook("adopted", { webhook: WEBHOOK, webhookContext: CONTEXT });
    store.index.start({ ...start("adopted", [checkpoint("c1", 0)]), status: "paused" }, undefined);
    expect(store.index.get("adopted")).toMatchObject({ status: "paused", attempt: 1 });
    expect(store.index.get("adopted")?.owner).toBeUndefined();
    expect(store.notices.forRun("adopted")).toEqual([]);
  });

  it("releasing a claim that never ran queues nothing", async () => {
    const store = await open();
    store.policies.setWebhook("released", { webhook: WEBHOOK, webhookContext: CONTEXT });
    store.index.start({ ...start("released", [checkpoint("c1", 0)]), status: "paused" }, undefined);
    expect(store.index.claim("released", owner("released-2"), { from: ["paused"], lastCheckpointId: "c1", at: WAITED })).toBe(true);
    store.index.release("released", owner("released-2"), "paused");
    expect(store.index.get("released")).toMatchObject({ status: "paused", attempt: 1 });
    expect(store.index.get("released")?.owner).toBeUndefined();
    expect(store.notices.forRun("released")).toEqual([]);
  });

  it("forRun orders attempts first and wait before end within each attempt", async () => {
    const store = await open();
    waitAndCancelTwice(store, "ordered-rows");
    const rows = store.notices.forRun("ordered-rows");
    expect(rows).toHaveLength(4);
    expect(rows).toMatchObject([
      { attempt: 1, kind: "wait" }, { attempt: 1, kind: "end" },
      { attempt: 2, kind: "wait" }, { attempt: 2, kind: "end" }
    ]);
    expect(rows.map((row) => JSON.parse(row.body).run.status)).toEqual(["waiting", "cancelled", "paused", "cancelled"]);
    expect(new Set(rows.map((row) => row.noticeId)).size).toBe(4);
  });

  it("viewsOf shows run.waiting and orders wait before end for each attempt", async () => {
    const store = await open();
    waitAndCancelTwice(store, "ordered-views");
    const rows = store.notices.forRun("ordered-views");
    const views = store.notices.viewsOf("ordered-views");
    expect(views.map((view) => [view.attempt, view.event])).toEqual([
      [1, "run.waiting"], [1, "run.failed"], [2, "run.waiting"], [2, "run.failed"]
    ]);
    expect(views.map((view) => view.noticeId)).toEqual(rows.map((row) => row.noticeId));
    for (const view of views) {
      expect(view).not.toHaveProperty("body");
      expect(view).toMatchObject({ state: "pending", code: null, webhookStatus: null });
    }
  });

  it("reopen retains wait body bytes after retry and a same-attempt end", async () => {
    const file = await location();
    const store = await open(DIRECT, file);
    prepare(store, "reopened");
    store.index.settle("reopened", owner("reopened-1"), "waiting", progress([checkpoint("saved", 1, { answer: "original" })]));
    const rows = store.notices.forRun("reopened");
    expect(rows).toHaveLength(1);
    const wait = rows[0]!;
    store.notices.retryLater(wait.noticeId, "2026-10-13T00:01:00.000Z", 503, "http_503");
    expect(store.index.cancelUnowned("reopened", ["waiting"], ENDED)).toBe(true);
    const both = store.notices.forRun("reopened");
    expect(both).toHaveLength(2);
    store.close();
    const reopened = await open({ ...DIRECT, revision: 9 }, file);
    expect(reopened.notices.forRun("reopened")).toEqual(both);
    expect(reopened.notices.get(wait.noticeId)).toMatchObject({
      body: wait.body, tries: 1, state: "pending", nextTryAt: "2026-10-13T00:01:00.000Z", lastStatus: 503, lastCode: "http_503"
    });
    expect(JSON.parse(reopened.notices.get(wait.noticeId)!.body).run).toMatchObject({
      status: "waiting", revision: 3, ended_at: WAITED, checkpoint: { id: "saved", superstep: 1, state: { answer: "original" } }
    });
  });

  it("rolls back a waiting settlement when its callback insert fails", async () => {
    const store = await open();
    prepare(store, "atomic-wait");
    store.sqlite.exec("CREATE TRIGGER refuse_wait_notice BEFORE INSERT ON studio_run_notices BEGIN SELECT RAISE(ABORT, 'wait notice refused'); END;");
    expect(() => store.index.settle("atomic-wait", owner("atomic-wait-1"), "waiting", progress())).toThrow(/wait notice refused/);
    expect(store.index.get("atomic-wait")).toMatchObject({ status: "running", attempt: 1, owner: owner("atomic-wait-1"), lastCheckpointId: "stale-start" });
    expect(store.notices.forRun("atomic-wait")).toEqual([]);
    store.sqlite.exec("DROP TRIGGER refuse_wait_notice;");
    store.index.settle("atomic-wait", owner("atomic-wait-1"), "waiting", progress());
    expect(store.notices.forRun("atomic-wait")).toMatchObject([{ attempt: 1, kind: "wait" }]);
  });

  it("a sent wait still leaves a webhook-named waiting run waiting on its end notice", async () => {
    const held = "Callback delivery is paused for this test.";
    const store = await open({ ...DIRECT, held });
    prepare(store, "held-wait");
    store.index.settle("held-wait", owner("held-wait-1"), "waiting", progress());
    const rows = store.notices.forRun("held-wait");
    expect(rows).toHaveLength(1);
    store.notices.sent(rows[0]!.noticeId, "2026-10-13T00:00:06.000Z", { eventId: null, webhookStatus: null }, 204);
    expect(store.policies.get("held-wait")).toMatchObject({
      createdAt: CREATED, webhook: true, runEventsHeld: held, runEvents: [{ attempt: 1, event: "run.waiting", state: "sent" }]
    });
    expect(store.index.cancelUnowned("held-wait", ["waiting"], ENDED)).toBe(true);
    const both = store.notices.forRun("held-wait");
    expect(both).toHaveLength(2);
    expect(store.policies.get("held-wait")?.runEventsHeld).toBe(held);
    store.notices.sent(both[1]!.noticeId, "2026-10-13T00:00:10.000Z", { eventId: null, webhookStatus: null }, 204);
    expect(store.policies.get("held-wait")?.runEventsHeld).toBeUndefined();
    expect(store.deleteRuns(["held-wait"]).deleted).toEqual(["held-wait"]);
    // With the index gone, the synthetic policy still dates from the first notice, not the later end.
    expect(store.policies.get("held-wait")?.createdAt).toBe(WAITED);
  });
});
