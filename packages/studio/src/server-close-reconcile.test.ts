import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { reconcileStudioStopCancellations } from "./deployment-stop-effects.js";
import { createDeterministicStudioFixture } from "./fixture.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const deploymentId = "close-reconcile";
const runtime: RuntimeIdentity = { deploymentId, revision: 1, runtimeId: "studio", incarnation: "boot-1" };
const obligation = { deploymentId, runId: "run-1", attemptId: "attempt-1", receiptId: "receipt-1" };
const eventLoopTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const cleanups: Array<() => void | Promise<void>> = [];

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = path.resolve(import.meta.dirname, "../../../.omega");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "studio-close-reconcile-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { fixture, store: runs } = createDeterministicStudioFixture();
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runs });
  cleanups.push(() => store.close());
  store.revisionOwnership.register(runtime, 300_000);
  expect(store.revisionOwnership.activate(runtime, 0, 1)).toBe(1);
  vi.spyOn(StudioDevStore, "open").mockResolvedValueOnce(store);
  // Give Studio ownership of this store so successful shutdown closes it.
  const serve = () => startStudioServer({ fixture, store: runs, runtime, orphanSweepIntervalMs: 60_000 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return { fixture, store, ledger: store.revisionLedger, serve };
}

function parkRunState(store: StudioDevStore, events: string[]) {
  const entered = deferred(), held = deferred(), finished = deferred();
  const runs = store.revisionLedger.stopRuns, read = runs.runState.bind(runs);
  const query = vi.spyOn(runs, "runState").mockImplementationOnce(async (id) => {
    entered.release();
    await held.promise;
    try {
      const row = await read(id);
      events.push("query used open store");
      return row;
    } catch (error) {
      events.push("query used closed store");
      throw error;
    } finally { finished.release(); }
  });
  return { entered, held, finished, query };
}

it.each(["active", "expired"])("close joins a query from an %s reconcile pass", async (phase) => {
  const { store, ledger, serve } = await setup();
  await ledger.enrollStopCancellation({ ...obligation, runtime });
  const settle = vi.spyOn(ledger, "settleStopCancellation");
  const events: string[] = [];
  const { entered, held, finished, query } = parkRunState(store, events);
  const handle = await serve();
  let closed: Promise<void> | undefined;
  try {
    await entered.promise;
    if (phase === "expired") await vi.advanceTimersByTimeAsync(10_000);
    const followUp = phase === "active" ? reconcileStudioStopCancellations(handle.deploymentStop) : undefined;
    closed = handle.close().then(() => { events.push("close resolved"); });
    await eventLoopTurn();
    held.release();
    await Promise.all([closed, finished.promise]);
    expect(events).toEqual(["query used open store", "close resolved"]);
    if (followUp !== undefined) await expect(followUp).resolves.toBe(-1);
    await expect(reconcileStudioStopCancellations(handle.deploymentStop)).resolves.toBe(-1);
    expect(query).toHaveBeenCalledOnce();
    expect(settle).not.toHaveBeenCalled();
    expect(() => store.sqlite.prepare("SELECT 1").get()).toThrow();
  } finally {
    held.release();
    await (closed ?? handle.close());
  }
});

it("close joins a detached cancel through its receipt append", async () => {
  const { fixture, store, ledger, serve } = await setup();
  const handle = await serve();
  const entered = deferred(), held = deferred(), finished = deferred();
  const events: string[] = [];
  const append = StudioReceiptLog.prototype.append;
  const appendReceipt = vi.spyOn(StudioReceiptLog.prototype, "append").mockImplementationOnce(async function (this: StudioReceiptLog, ...args) {
    entered.release();
    await held.promise;
    try {
      const receipt = await append.apply(this, args);
      events.push("receipt appended");
      return receipt;
    } catch (error) {
      events.push("receipt append failed");
      throw error;
    } finally { finished.release(); }
  });
  let closed: Promise<void> | undefined;
  try {
    await eventLoopTurn(); // Let the startup pass finish before seeding a peer stop.
    const at = store.clock().toISOString();
    const owner = { pid: process.pid, server: "previous-server", attempt: obligation.attemptId, runtime };
    store.index.start({ id: obligation.runId, workflowId: fixture.workflow.id, workflow: fixture.workflow, input: { input: "work" },
      traceId: "trace-1", executionId: "execution-1", createdAt: at, startedAt: at, steps: [], checkpoints: [] }, owner);
    await ledger.enrollStopCancellation({ ...obligation, runtime });
    store.index.settle(obligation.runId, owner, "paused", { at, steps: [], checkpoints: [] });
    await ledger.writeDeploymentControl({ deploymentId, runtime, expectedVersion: 0, mode: "emergency", actor: "operator" });
    await expect(reconcileStudioStopCancellations(handle.deploymentStop)).resolves.toBe(1);
    await eventLoopTurn();
    expect(appendReceipt).toHaveBeenCalledWith(expect.objectContaining({ action: "run.cancel", runId: obligation.runId }));
    await entered.promise;
    expect(store.index.get(obligation.runId)?.status).toBe("cancelled");
    closed = handle.close().then(() => { events.push("close resolved"); });
    await eventLoopTurn();
    held.release();
    await Promise.all([closed, finished.promise]);
    expect(events).toEqual(["receipt appended", "close resolved"]);
    expect(handle.deploymentStop.pendingCancellations()).toEqual([]);
  } finally {
    held.release();
    await (closed ?? handle.close());
  }
});

it("close reports a reconcile timeout and preserves the pending obligation", async () => {
  const { store, ledger, serve } = await setup();
  await ledger.enrollStopCancellation({ ...obligation, runtime });
  const settle = vi.spyOn(ledger, "settleStopCancellation");
  const events: string[] = [];
  const { entered, held, finished } = parkRunState(store, events);
  const handle = await serve();
  let outcome: unknown;
  let closed: Promise<void> | undefined;
  try {
    await entered.promise;
    closed = handle.close().then(() => { outcome = "resolved"; }, (error: unknown) => { outcome = error; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome).toMatchObject({ errors: [expect.objectContaining({ message: "Studio stop reconciliation did not settle within 2000 ms" })] });
    expect(await ledger.pendingStopCancellations(deploymentId)).toEqual([obligation]);
    held.release();
    await finished.promise;
    await eventLoopTurn();
    expect(events).toEqual(["query used open store"]);
    expect(settle).not.toHaveBeenCalled();
    expect(await ledger.pendingStopCancellations(deploymentId)).toEqual([obligation]);
  } finally {
    held.release();
    await (closed ?? handle.close());
  }
});
