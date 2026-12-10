// Deterministic routes and two SQLite connections. RED/GREEN expectations are not executed proof.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient, studioOpenApiDocument, validateStudioJsonSchema } from "@omega/studio-protocol";
import * as execution from "../run-execution.js";
import { startStudioServer, type StudioServerOptions } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { registerLiveStudioServer } from "./interrupted-recovery.js";
import { cancelOrphanedQueuedRuns, StudioRunScheduler } from "./schedule.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const AT = "2026-11-16T00:00:00.000Z";
const old: RuntimeIdentity = { deploymentId: "queue-deployment", revision: 1, runtimeId: "old", incarnation: "boot-1" };
const next: RuntimeIdentity = { ...old, revision: 2, runtimeId: "candidate", incarnation: "boot-2" };
const workflow: AgentWorkflow = {
  id: "queue-flow", name: "Queue flow", entryNodeIds: ["input"], outputNodeId: "output",
  nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-output", source: "input", target: "output" }]
};
const fixture = {
  workflow,
  app: {
    async runWorkflow(): Promise<never> { throw new Error("Delayed fixture must not execute"); },
    async resumeWorkflow(): Promise<never> { throw new Error("Delayed fixture must not resume"); }
  }
};
async function pair() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-queue-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const one = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => one.close());
  const two = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
  cleanups.push(() => two.close());
  one.revisionOwnership.register(old, 300_000);
  expect(one.revisionOwnership.activate(old, 0, 1)).toBe(1);
  return { one, two };
}
async function serve(store: StudioDevStore, runtime?: RuntimeIdentity) {
  // These tests pin the cancel-on-restart path; the default resumes (queued-restart.test.ts).
  const options = { fixture, devStore: store, queuedRunsOnRestart: "cancel", ...(runtime === undefined ? {} : { runtime }) };
  const server = await startStudioServer(options as StudioServerOptions);
  cleanups.push(() => server.close());
  return new StudioClient({ baseUrl: server.url, token: server.token });
}
function activate(store: StudioDevStore) {
  store.revisionOwnership.register(next, 300_000);
  expect(store.revisionOwnership.activate(next, 1, 1)).toBe(2);
}
function snapshot(store: StudioDevStore) {
  return ["studio_runs", "studio_run_policies", "studio_run_links", "studio_run_webhooks", "studio_idempotency", "studio_run_notices"]
    .map((table) => store.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}
function seed(store: StudioDevStore, id: string, server: string, runtime: RuntimeIdentity | undefined = old) {
  store.index.queue({ id, workflowId: workflow.id, workflow, input: { input: "later" }, createdAt: AT });
  const queuedBy = { pid: process.pid, server, ...(runtime === undefined ? {} : { runtime }) };
  store.policies.set({ runId: id, queuedBy, createdAt: AT });
}
const delayed = { input: "later", afterSeconds: 3600, webhook: "https://hooks.example.com/finished", webhookContext: { fixture: true } };
/** A queued run with a delay, as a server that has since gone left it (no runtime: a legacy, unowned queue). */
function seedDelayed(store: StudioDevStore, id: string, server: string, runtime: RuntimeIdentity | null = old) {
  store.index.queue({ id, workflowId: workflow.id, workflow, input: { input: "later" }, createdAt: AT });
  const queuedBy = { pid: process.pid, server, ...(runtime === null ? {} : { runtime }) };
  store.policies.set({ runId: id, queuedBy, afterSeconds: 3600, startAfter: "2026-11-16T01:00:00.000Z", createdAt: AT });
}
const document = studioOpenApiDocument();
const valid = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);
const RESTART_REASON = {
  cancellationReason: "studio_restart_before_start",
  cancellationMessage: "Cancelled because Studio restarted before the delayed start"
} as const;
const QUEUED_RESTART_REASON = {
  cancellationReason: "studio_restart_queued",
  cancellationMessage: "Cancelled because the server restarted before this run started."
} as const;

describe("revision-owned queue acceptance and orphan recovery", () => {
  it("queue acceptance persists runtime affinity under current admission", async () => {
    const { one, two } = await pair();
    const client = await serve(one, old);
    const accepted = await client.run(delayed, { background: true });
    expect(accepted.status).toBe("queued");
    expect(two.policies.get(accepted.id)?.queuedBy).toMatchObject({ runtime: old });
    expect(two.policies.webhookOf(accepted.id)).toEqual({ webhook: delayed.webhook, webhookContext: delayed.webhookContext });
    expect(two.sqlite.prepare("SELECT entry_id FROM studio_run_links WHERE run_id = ?").get(accepted.id)).toBeDefined();

    // No metadata is exposed on the other connection before the queue transaction commits.
    const before = snapshot(two);
    let observed: ReturnType<typeof snapshot> | undefined;
    const queue = one.index.queue.bind(one.index);
    const queued = vi.spyOn(one.index, "queue").mockImplementation((run) => {
      observed = snapshot(two);
      queue(run);
    });
    one.sqlite.exec(`CREATE TEMP TRIGGER refuse_queue BEFORE INSERT ON studio_runs
      BEGIN SELECT RAISE(ABORT, 'fixture queue failure'); END;`);
    await expect(client.run(delayed, { background: true, idempotencyKey: "retry-queue" })).rejects.toThrow();
    // begin() may reserve a pending idempotency row, but no accepted resource is visible.
    expect(observed?.slice(0, 4)).toEqual(before.slice(0, 4));
    expect(snapshot(two)).toEqual(before);
    one.sqlite.exec("DROP TRIGGER refuse_queue");
    queued.mockRestore();
    const retried = await client.run(delayed, { background: true, idempotencyKey: "retry-queue" });
    expect(retried.status).toBe("queued");

    // Force the immediate path through enqueue; dispatch must see all writes committed.
    vi.spyOn(StudioRunScheduler.prototype, "mustWait").mockReturnValue(true);
    let dispatched: unknown;
    vi.spyOn(execution, "startStudioExecution").mockImplementation((_context, _request, hooks) => {
      const id = hooks?.queued?.runId;
      dispatched = id === undefined ? undefined : {
        status: two.index.get(id)?.status, policy: two.policies.get(id), webhook: two.policies.webhookOf(id),
        link: two.sqlite.prepare("SELECT run_id FROM studio_run_links WHERE run_id = ?").get(id)
      };
      throw new Error("fixture dispatch stops after observing commit");
    });
    // A fresh server owns a scheduler created after the starter spy was installed.
    const fresh = await serve(one, old);
    await expect(fresh.run({ ...delayed, afterSeconds: 0 }, { background: true }))
      .rejects.toThrow("fixture dispatch stops after observing commit");
    expect(dispatched).toMatchObject({ status: "queued", policy: { queuedBy: { runtime: old } }, webhook: { webhook: delayed.webhook }, link: { run_id: expect.any(String) } });
  });

  it("a draining runtime cannot accept a new delayed run", async () => {
    const { one, two } = await pair();
    const client = await serve(one, old);
    activate(two);
    const before = snapshot(two);
    await expect(client.run(delayed, { background: true, idempotencyKey: "draining-queue" })).rejects.toThrow();
    expect(snapshot(two)).toEqual(before);
  });

  it("candidate activation preserves a live revision queue despite PID collision", async () => {
    const { one, two } = await pair();
    seed(one, "live-queue", "server-from-another-pid-namespace");
    const before = snapshot(one);
    activate(two);
    await serve(two, next); // Real startup runs the orphan sweep with the colliding host PID.
    expect(snapshot(one)).toEqual(before);
    expect(cancelOrphanedQueuedRuns(two)).toEqual([]);
    expect(one.index.get("live-queue")?.status).toBe("queued");
  });

  it("expired revision queue recovery is atomic with its single notice", async () => {
    const { one, two } = await pair();
    const server = "still-registered-queue-server";
    cleanups.push(registerLiveStudioServer(server));
    seed(one, "expired-queue", server);
    activate(two);
    two.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(old));
    const before = snapshot(one);
    const lease = one.sqlite.prepare("SELECT * FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(old));
    two.sqlite.exec(`CREATE TEMP TRIGGER refuse_queue_notice BEFORE INSERT ON studio_run_notices
      BEGIN SELECT RAISE(ABORT, 'fixture notice failure'); END;`);
    expect(() => cancelOrphanedQueuedRuns(two)).toThrow("fixture notice failure");
    expect(snapshot(one)).toEqual(before);
    expect(one.sqlite.prepare("SELECT * FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(old))).toEqual(lease);
    two.sqlite.exec("DROP TRIGGER refuse_queue_notice");
    expect(cancelOrphanedQueuedRuns(two)).toEqual(["expired-queue"]);
    expect(one.index.get("expired-queue")?.status).toBe("cancelled");
    expect(one.notices.forRun("expired-queue")).toHaveLength(1);
    expect(JSON.parse(one.notices.forRun("expired-queue")[0]!.body).run).toMatchObject({ status: "cancelled", revision: 1 });
    expect(cancelOrphanedQueuedRuns(one)).toEqual([]);
    expect(one.notices.forRun("expired-queue")).toHaveLength(1);
  });

  it("CONTROL: legacy policies still use process and server liveness", async () => {
    const { one } = await pair();
    cleanups.push(registerLiveStudioServer("legacy-live"));
    seed(one, "legacy-alive", "legacy-live");
    seed(one, "legacy-gone", "legacy-gone");
    for (const id of ["legacy-alive", "legacy-gone"]) {
      const policy = one.policies.get(id)!;
      one.policies.set({ ...policy, queuedBy: { pid: process.pid, server: id === "legacy-alive" ? "legacy-live" : "legacy-gone" } });
    }
    expect(cancelOrphanedQueuedRuns(one)).toEqual(["legacy-gone"]);
    expect(one.index.get("legacy-alive")?.status).toBe("queued");
  });
});

describe("a delayed run cancelled by a Studio restart says why", () => {
  it("revision-owned: a restart after the owner's lease expired cancels it with the restart reason (API record and run view)", async () => {
    const { one, two } = await pair();
    const accepted = await (await serve(one, old)).run(delayed, { background: true });
    expect(accepted.status).toBe("queued");
    activate(two);
    two.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(old));
    const restarted = await serve(two, next); // Real startup runs the orphan sweep.
    const run = await restarted.getRun(accepted.id);
    expect(run).toMatchObject({ status: "cancelled", steps: [], policy: { afterSeconds: 3600, ...RESTART_REASON } });
    expect(valid("StudioRunView", run)).toEqual([]);
    expect(two.policies.get(accepted.id)?.cancellationReason).toBe("studio_restart_before_start");
    expect(one.notices.forRun(accepted.id)).toHaveLength(1);
  });

  it("revision-owned: the reason is written in the same transaction as the cancel and its single notice", async () => {
    const { one, two } = await pair();
    const server = "still-registered-delayed-server";
    cleanups.push(registerLiveStudioServer(server));
    seedDelayed(one, "expired-delayed", server);
    activate(two);
    two.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(old));
    const before = snapshot(one);
    two.sqlite.exec(`CREATE TEMP TRIGGER refuse_queue_notice BEFORE INSERT ON studio_run_notices
      BEGIN SELECT RAISE(ABORT, 'fixture notice failure'); END;`);
    expect(() => cancelOrphanedQueuedRuns(two)).toThrow("fixture notice failure");
    expect(snapshot(one)).toEqual(before);
    two.sqlite.exec("DROP TRIGGER refuse_queue_notice");
    expect(cancelOrphanedQueuedRuns(two)).toEqual(["expired-delayed"]);
    expect(one.index.get("expired-delayed")?.status).toBe("cancelled");
    expect(one.policies.get("expired-delayed")?.cancellationReason).toBe("studio_restart_before_start");
    expect(one.notices.forRun("expired-delayed")).toHaveLength(1);
  });

  it("unowned (legacy): a restart after its server is gone cancels it with the same reason", async () => {
    const { one } = await pair();
    seedDelayed(one, "legacy-delayed", "legacy-delayed-gone", null);
    const restarted = await serve(one); // Real startup runs the orphan sweep.
    const run = await restarted.getRun("legacy-delayed");
    expect(run).toMatchObject({ status: "cancelled", steps: [], policy: { afterSeconds: 3600, ...RESTART_REASON } });
    expect(valid("StudioRunView", run)).toEqual([]);
    expect(one.policies.get("legacy-delayed")?.cancellationReason).toBe("studio_restart_before_start");
  });

  it("CONTROL: a delayed run a user cancels before its start keeps today's cancel shape, and a later restart leaves it so", async () => {
    const { one, two } = await pair();
    const client = await serve(one, old);
    const accepted = await client.run(delayed, { background: true });
    const cancelled = await client.cancel(accepted.id);
    expect(cancelled).toMatchObject({ status: "cancelled", steps: [], policy: { afterSeconds: 3600 } });
    expect(cancelled.policy).not.toHaveProperty("cancellationReason");
    expect(cancelled.policy).not.toHaveProperty("cancellationMessage");
    expect(valid("StudioRunView", cancelled)).toEqual([]);
    activate(two);
    two.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(old));
    const later = await (await serve(two, next)).getRun(accepted.id);
    expect(later.policy).not.toHaveProperty("cancellationReason");
    expect(later.policy).not.toHaveProperty("cancellationMessage");
  });

  it("an orphaned queued run with no delay is cancelled as today, with the queued-restart reason, not the delayed-start one", async () => {
    const { one } = await pair();
    seed(one, "undelayed-gone", "undelayed-gone");
    one.policies.set({ ...one.policies.get("undelayed-gone")!, queuedBy: { pid: process.pid, server: "undelayed-gone" } });
    expect(cancelOrphanedQueuedRuns(one)).toEqual(["undelayed-gone"]);
    expect(one.index.get("undelayed-gone")?.status).toBe("cancelled");
    expect(one.policies.get("undelayed-gone")?.cancellationReason).toBe("studio_restart_queued");
  });
});

describe("a queued run with no delay cancelled by a Studio restart says why", () => {
  it("revision-owned: same transaction as the cancel and its single notice; the API record and run view say why", async () => {
    const { one, two } = await pair();
    const server = "still-registered-undelayed-server";
    cleanups.push(registerLiveStudioServer(server));
    seed(one, "expired-undelayed", server);
    activate(two);
    two.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(old));
    const before = snapshot(one);
    two.sqlite.exec(`CREATE TEMP TRIGGER refuse_queue_notice BEFORE INSERT ON studio_run_notices
      BEGIN SELECT RAISE(ABORT, 'fixture notice failure'); END;`);
    expect(() => cancelOrphanedQueuedRuns(two)).toThrow("fixture notice failure");
    expect(snapshot(one)).toEqual(before);
    two.sqlite.exec("DROP TRIGGER refuse_queue_notice");
    const restarted = await serve(two, next); // Real startup runs the orphan sweep.
    const run = await restarted.getRun("expired-undelayed");
    expect(run).toMatchObject({ status: "cancelled", steps: [], policy: { afterSeconds: null, startAfter: null, ...QUEUED_RESTART_REASON } });
    expect(valid("StudioRunView", run)).toEqual([]);
    expect(one.policies.get("expired-undelayed")?.cancellationReason).toBe("studio_restart_queued");
    expect(one.notices.forRun("expired-undelayed")).toHaveLength(1);
  });

  it("unowned (legacy): a restart after its server is gone cancels it with the same reason (API record and run view)", async () => {
    const { one } = await pair();
    seed(one, "legacy-undelayed", "legacy-undelayed-gone");
    one.policies.set({ ...one.policies.get("legacy-undelayed")!, queuedBy: { pid: process.pid, server: "legacy-undelayed-gone" } });
    const restarted = await serve(one); // Real startup runs the orphan sweep.
    const run = await restarted.getRun("legacy-undelayed");
    expect(run).toMatchObject({ status: "cancelled", steps: [], policy: { startAfter: null, ...QUEUED_RESTART_REASON } });
    expect(valid("StudioRunView", run)).toEqual([]);
    expect(one.policies.get("legacy-undelayed")?.cancellationReason).toBe("studio_restart_queued");
  });
});
