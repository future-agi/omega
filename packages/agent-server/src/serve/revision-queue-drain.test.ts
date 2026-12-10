// Row 41 / S5d: deterministic shared-SQLite and real managed-server cases; cloud execution only.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteWorkflowRunStore, type AgentWorkflow, type AgentWorkflowStreamEvent, type WorkflowRunRecord } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "@omega/studio";
import { runtimeKey, StudioRunRecorder, StudioRunRegistry, StudioRunScheduler, type RuntimeIdentity, type StudioExecutionContext, type StudioExecutionStarter, type StudioServerState } from "@omega/studio/testing";
import { startAgentServer } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const AT = "2026-11-16T00:00:00.000Z";
const old: RuntimeIdentity = { deploymentId: "queue-drain-fixture", revision: 1, runtimeId: "runtime", incarnation: "boot-1" };
const next: RuntimeIdentity = { ...old, incarnation: "boot-2" };
const workflow: AgentWorkflow = {
  id: "queue-flow", name: "Queue flow", nodes: [{ id: "input", kind: "input" }], edges: []
};
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.restoreAllMocks();
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function location() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "queue-drain-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "studio.sqlite");
}
async function observe(file: string) {
  const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  return store;
}
async function pair() {
  const file = await location();
  const one = await observe(file), two = await observe(file);
  one.revisionOwnership.register(old, 300_000);
  one.revisionOwnership.activate(old, 0, 1);
  return { one, two };
}
function activate(store: StudioDevStore) {
  store.revisionOwnership.register(next, 300_000);
  store.revisionOwnership.activate(next, 1, 1);
}
function seed(store: StudioDevStore, id: string, runtime = old) {
  store.index.queue({ id, workflowId: workflow.id, workflow, input: { input: "fixture" }, createdAt: AT });
  affinity(store, id, runtime);
}
function affinity(store: StudioDevStore, id: string, runtime: RuntimeIdentity) {
  store.policies.set({ runId: id, createdAt: AT, queuedBy: { pid: process.pid, server: "same-server", runtime } });
}
function recorder(store: StudioDevStore, runtime: RuntimeIdentity, id?: string) {
  return new StudioRunRecorder(store.index, store.events, { pid: process.pid, server: "same-server", attempt: "attempt", runtime }, {
    kind: "new", workflow, input: { input: "fixture" }, ...(id === undefined ? {} : { runId: id, createdAt: AT })
  });
}
function event(id = "execution"): AgentWorkflowStreamEvent {
  return { kind: "workflow.started", timestamp: AT, workflowId: workflow.id, workflowRunId: id, traceId: "4bf92f3577b34da6a3ce929d0e0e4736" };
}
function snapshot(store: StudioDevStore, id: string) {
  return { row: store.index.get(id), events: store.events.list(id), policy: store.policies.get(id), notices: store.notices.forRun(id) };
}
function scheduler(store: StudioDevStore, start: StudioExecutionStarter) {
  const registry = new StudioRunRegistry();
  cleanups.push(() => { registry.closing = true; });
  const execution = { fixture: { workflow }, runs: store.runs, index: store.index, events: store.events,
    registry, server: "same-server", runtime: old } as StudioExecutionContext;
  // A running deployment (next's scheduler consults deploymentStop before each start); no stop is exercised here.
  const state = { devStore: store, reads: { registry }, controls: { deploymentStop: { state: () => ({ stopped: null }), assertRunning: () => undefined, captureAdmission: () => undefined, outsideAdmission: <T>(fn: () => T) => fn(), sharedBinding: () => undefined } } } as unknown as StudioServerState;
  const queue = new StudioRunScheduler(state, start, undefined);
  const enqueue = (id: string, delayed = false) => queue.enqueue({
    runId: id, threadId: null, createdAt: AT, execution, request: { input: "fixture" }, afterThread: false,
    ...(delayed ? { startAfter: Date.now() + 3_600_000 } : {})
  });
  return { queue, registry, enqueue };
}
async function boot(file: string, graceMs: number) {
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath: FIXTURE, storePath: file, host: "127.0.0.1", port: 0, token, graceMs,
    env: { OMEGA_DEPLOY_NAME: old.deploymentId, OMEGA_DEPLOY_REVISION: "1" },
    managedRuntime: { expectedAdmissionGeneration: 0, leaseMs: 1_000 }
  });
  cleanups.push(() => handle.close());
  return { handle, client: new StudioClient({ baseUrl: handle.url, token }) };
}

describe("owned queued transfer and managed drain", () => {
  it("a draining revision starts only its own previously accepted queue", async () => {
    const { one, two } = await pair();
    seed(one, "accepted");
    seed(one, "foreign", next);
    activate(two);
    const accepted = recorder(one, old, "accepted");
    // A failed append must roll back both the transfer and recorder's in-memory first-event state.
    one.sqlite.exec(`CREATE TEMP TRIGGER refuse_first_event BEFORE INSERT ON studio_run_events
      BEGIN SELECT RAISE(ABORT, 'fixture event refusal'); END;`);
    const before = snapshot(two, "accepted");
    expect(() => accepted.record(event())).toThrow("fixture event refusal");
    expect(snapshot(two, "accepted")).toEqual(before);
    one.sqlite.exec("DROP TRIGGER refuse_first_event");
    expect(accepted.record(event())).toMatchObject({ runId: "accepted", seq: 1 });
    expect(two.index.get("accepted")).toMatchObject({ status: "running", attempt: 1, owner: { runtime: old } });
    expect(() => recorder(one, old).record(event("fresh"))).toThrow("Revision ownership lost");
    expect(() => recorder(one, old, "missing").record(event())).toThrow("Revision ownership lost");
    const foreign = snapshot(two, "foreign");
    expect(() => recorder(one, old, "foreign").record(event())).toThrow("Revision ownership lost");
    expect(snapshot(two, "foreign")).toEqual(foreign);
    expect(two.index.get("fresh")).toBeUndefined();
    expect(two.index.get("missing")).toBeUndefined();
    // After transfer the existing attempt fence, including lease expiry, must still apply.
    two.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(old));
    const running = snapshot(two, "accepted");
    expect(() => accepted.record(event())).toThrow("Revision ownership lost");
    expect(snapshot(two, "accepted")).toEqual(running);
  });

  it("a competing incarnation cannot claim or fail another revision's queued run", async () => {
    const { one, two } = await pair();
    const started = deferred<never>(), completed = deferred<WorkflowRunRecord>();
    const owned = scheduler(one, () => ({ started: started.promise, completed: completed.promise }));
    owned.enqueue("late-failure");
    owned.enqueue("cancel", true);
    seed(one, "claim");
    activate(two);
    const claim = snapshot(two, "claim");
    expect.soft(() => recorder(two, next, "claim").record(event())).toThrow("Revision ownership lost");
    expect.soft(snapshot(one, "claim")).toEqual(claim);
    // Same pid/server and same revision/runtimeId, but a different persisted boot owns these rows now.
    affinity(two, "late-failure", next);
    affinity(two, "cancel", next);
    const failed = snapshot(two, "late-failure"), cancelled = snapshot(two, "cancel");
    started.reject(new Error("fixture failed before first event"));
    completed.reject(new Error("fixture failed before first event"));
    await Promise.allSettled([started.promise, completed.promise]);
    await Promise.resolve();
    expect.soft(snapshot(two, "late-failure")).toEqual(failed);
    expect.soft(owned.registry.failures.has("late-failure")).toBe(false);
    await expect.soft(owned.queue.cancel("cancel", AT)).rejects.toThrow("Revision ownership lost");
    expect.soft(snapshot(two, "cancel")).toEqual(cancelled);

    // Matching ownership is still insufficient after revocation; do not turn it into an unfenced failure.
    affinity(two, "cancel", old);
    two.revisionOwnership.revoke(old, 1);
    await expect(owned.queue.cancel("cancel", AT)).rejects.toThrow("Revision ownership lost");
    expect(two.index.get("cancel")?.status).toBe("queued");
  });

  it("managed drain waits for queued start and final core persistence", async () => {
    const file = await location();
    const peer = await observe(file);
    const entered = deferred<void>(), release = deferred<void>();
    const save = SqliteWorkflowRunStore.prototype.saveIfOwned;
    vi.spyOn(SqliteWorkflowRunStore.prototype, "saveIfOwned").mockImplementation(async function (this: SqliteWorkflowRunStore, ...args) {
      entered.resolve();
      await release.promise;
      return save.apply(this, args);
    });
    const { handle, client } = await boot(file, 8_000);
    const runtime = peer.revisionOwnership.activeRuntime(old.deploymentId, 1)!;
    let drained = false;
    try {
      const queued = await client.run({ entry: "greet", input: "queue", afterSeconds: 1 }, { background: true });
      expect(queued.status).toBe("queued");
      expect(handle.worker.inFlight).toBe(0);
      const drain = handle.drain().then((report) => { drained = true; return report; });
      await Promise.resolve();
      expect(drained).toBe(false); // BASE returns immediately while the scheduler still waits.
      expect((await fetch(`${handle.url}/health`)).status).toBe(503);
      await entered.promise;
      await expect.poll(() => handle.worker.inFlight, { timeout: 3_000 }).toBe(0);
      expect(peer.index.get(queued.id)).toMatchObject({ status: "running", owner: { runtime } });
      expect(await peer.runs.get(queued.id)).toBeUndefined();
      const lease = () => peer.sqlite.prepare("SELECT sequence, phase FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(runtime));
      const sequence = Number(lease()!.sequence);
      await expect.poll(() => Number(lease()?.sequence), { timeout: 3_000, interval: 25 }).toBeGreaterThanOrEqual(sequence + 4);
      expect(drained).toBe(false); // Completion persists after worker.inFlight has already reached zero.
      expect(lease()?.phase).toBe("active");
      release.resolve();
      expect(await drain).toMatchObject({ unfinished: 0, queued: 0 });
      expect(peer.index.get(queued.id)?.status).toBe("succeeded");
      expect((await peer.runs.get(queued.id))?.run.status).toBe("succeeded");
      await handle.close();
      expect(lease()?.phase).toBe("revoked");
    } finally { release.resolve(); }
  });

  it("a queue beyond the grace deadline remains reported unfinished", async () => {
    const file = await location();
    const peer = await observe(file);
    const graceMs = 200;
    const { handle, client } = await boot(file, graceMs);
    const queued = await client.run({ entry: "greet", input: "later", afterSeconds: 3_600 }, { background: true });
    expect(queued.status).toBe("queued");
    const report = await handle.drain();
    expect(report).toMatchObject({ unfinished: 1, queued: 1 });
    expect(report.waitedMs).toBeGreaterThanOrEqual(graceMs);
    expect(peer.index.get(queued.id)?.status).toBe("queued");
    expect(peer.events.list(queued.id)).toEqual([]);
    expect(await handle.close()).toEqual(report);
    expect(peer.index.get(queued.id)?.status).toBe("queued");
    expect(await peer.runs.get(queued.id)).toBeUndefined();
  });
});
