import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { closeRevisionStopPostgresServer, runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { StudioRunRegistry } from "../active-runs.js";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import { startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { admitOnThread, startsWaitingOn } from "../threads/thread-admission.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => void | Promise<unknown>> = [];

afterEach(async () => {
  try { await runRevisionStopPostgresCleanups(cleanups); }
  finally { vi.unstubAllEnvs(); }
});

it.skipIf(!url)("refuses Continue on a paused run when a peer emergency is observed during thread admission (Postgres)", async () => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const schema = `omega_stop_continue_${randomUUID().replaceAll("-", "")}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const external = await openStudioRunStoreUrl(url!, { schema });
  cleanups.push(() => external.close());
  const ledger = await openPostgresRevisionLedger(url!, { schema });
  cleanups.push(() => ledger.close());
  const store = await StudioDevStore.open({ location: ":memory:", runs: external.runs,
    runStore: { ...external.store, crons: options => external.store.crons(options), revisionLedger: ledger, close: () => external.close() }
  });
  cleanups.push(() => closeRevisionStopPostgresServer(store, external, ledger));
  const receipts = await StudioReceiptLog.open(":memory:", () => new Date());
  cleanups.push(() => receipts.close());
  const stop = StudioDeploymentStop.open(":memory:", receipts);
  cleanups.push(() => stop.close());

  const runtime: RuntimeIdentity = { deploymentId: "stop-continue", runtimeId: "current", revision: 2, incarnation: "boot-1" };
  const peer: RuntimeIdentity = { ...runtime, runtimeId: "peer", revision: 1 };
  expect(await ledger.ownership.activate(peer, 0, await ledger.ownership.register(peer, 60_000))).toBe(1);
  expect(await ledger.ownership.activate(runtime, 1, await ledger.ownership.register(runtime, 60_000))).toBe(2);
  await stop.bindShared(ledger, runtime);

  const { index, events } = store.runStore;
  const context: StudioExecutionContext = {
    fixture: { workflow: { id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
      edges: [{ id: "input-final", source: "input", target: "final" }] } },
    registry: new StudioRunRegistry(), runs: store.runs, index, events, server: runtime.runtimeId, runtime, deploymentStop: stop
  };
  const paused = await startStudioExecution(context, { kind: "run", request: { input: "echo", breakpoints: { before: ["final"] } } }).completed;
  const runId = paused.id;
  const before = await index.get(runId);
  expect(before).toMatchObject({ status: "paused", lastCheckpointId: expect.any(String) });
  const priorEvents = await events.count(runId);
  expect(priorEvents).toBeGreaterThan(0);

  const threadId = "held-thread";
  const release = await admitOnThread(store, threadId);
  const continuing = stop.withAdmission(() => startStudioExecution({ ...context,
    admitContinuation: () => admitOnThread(store, threadId)
  }, { kind: "continue", runId, request: { breakpoints: { before: [], after: [] } } }).completed);
  // Handle either outcome before the assertions so a setup failure can release the thread and drain Continue.
  const outcome = continuing.then(record => ({ status: record.status }), (error: unknown) => ({ error }));
  try {
    await vi.waitFor(() => expect(startsWaitingOn(store, threadId)).toBe(1));
    expect(await ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: 0,
      mode: "emergency", actor: "peer" })).toEqual({ written: true, version: 1 });
    await stop.refresh();
    const control = await ledger.readDeploymentControl(runtime.deploymentId);
    expect(control).toMatchObject({ version: 1, mode: "emergency" });
    expect(stop.isCurrentSharedObservation(control)).toBe(true);

    release();
    expect(await outcome).toEqual({ error: expect.objectContaining({ status: 503, code: "deployment_stopped" }) });
    expect(await index.get(runId)).toEqual(before);
    expect(await events.count(runId)).toBe(priorEvents);
  } finally {
    release();
    await outcome;
  }
}, 30_000);
