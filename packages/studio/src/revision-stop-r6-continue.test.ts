import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { StudioRunRegistry } from "./active-runs.js";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { startStudioExecution, type StudioExecutionContext } from "./run-execution.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";
import { admitOnThread, startsWaitingOn } from "./threads/thread-admission.js";

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.unstubAllEnvs(); }
});

it("refuses Continue on a paused run when a peer emergency is observed during thread admission (SQLite)", async () => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "stop-r6-continue-sqlite-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  const receipts = await StudioReceiptLog.open(":memory:", () => new Date());
  cleanups.push(() => receipts.close());
  const stop = StudioDeploymentStop.open(location, receipts);
  cleanups.push(() => stop.close());

  const ledger = store.revisionLedger;
  const runtime: RuntimeIdentity = { deploymentId: "stop-continue", runtimeId: "current", revision: 2, incarnation: "boot-1" };
  const peer: RuntimeIdentity = { ...runtime, runtimeId: "peer", revision: 1 };
  expect(await ledger.ownership.activate(peer, 0, await ledger.ownership.register(peer, 60_000))).toBe(1);
  expect(await ledger.ownership.activate(runtime, 1, await ledger.ownership.register(runtime, 60_000))).toBe(2);
  await stop.bindShared(ledger, runtime);

  const { index, events } = store;
  const context: StudioExecutionContext = {
    fixture: { workflow: { id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
      edges: [{ id: "input-final", source: "input", target: "final" }] } },
    registry: new StudioRunRegistry(), runs: store.runs, index, events, server: runtime.runtimeId, runtime, deploymentStop: stop
  };
  const paused = await startStudioExecution(context, { kind: "run", request: { input: "echo", breakpoints: { before: ["final"] } } }).completed;
  const runId = paused.id;
  const before = index.get(runId);
  expect(before).toMatchObject({ status: "paused", lastCheckpointId: expect.any(String) });
  const priorEvents = events.count(runId);
  expect(priorEvents).toBeGreaterThan(0);

  const threadId = "held-thread";
  const release = await admitOnThread(store, threadId);
  const continuing = stop.withAdmission(() => startStudioExecution({ ...context,
    admitContinuation: () => admitOnThread(store, threadId)
  }, { kind: "continue", runId, request: { breakpoints: { before: [], after: [] } } }).completed);
  const outcome = continuing.then(record => ({ status: record.status }), (error: unknown) => ({ error }));
  try {
    expect(startsWaitingOn(store, threadId)).toBe(1);
    expect(await ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: 0,
      mode: "emergency", actor: "peer" })).toEqual({ written: true, version: 1 });
    // SQLite refreshes synchronously on admission checks; readState explicitly observes the stop first.
    expect(await stop.readState()).toMatchObject({ version: 1, stopped: { by: "peer", cancelInFlight: true } });

    release();
    expect(await outcome).toEqual({ error: expect.objectContaining({ status: 503, code: "deployment_stopped" }) });
    expect(index.get(runId)).toEqual(before);
    expect(events.count(runId)).toBe(priorEvents);
  } finally {
    release();
    await outcome;
  }
});
