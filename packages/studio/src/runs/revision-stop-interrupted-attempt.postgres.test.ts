import { afterEach, expect, it, vi } from "vitest";
import { runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { StudioRunRegistry } from "../active-runs.js";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { bindStudioDeploymentStop, reconcileStudioStopCancellations } from "../deployment-stop-effects.js";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import type { StudioServerState } from "../routes/route.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool } from "./postgres-connection.js";
import { PostgresRunEndings } from "./postgres-run-endings.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  try { await runRevisionStopPostgresCleanups(cleanups); }
  finally { vi.unstubAllEnvs(); }
});

it.skipIf(!url)("settles the cancellation obligation of a peer attempt ended by shutdown", async () => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const schema = `omega_stop_interrupted_${process.pid}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const ledger = await openPostgresRevisionLedger(url!, { schema });
  cleanups.push(() => ledger.close());
  const pool = await openPostgresPool(url!, schema, 1);
  cleanups.push(() => pool.end());

  const deploymentId = "interrupted-while-stopping";
  const peer: RuntimeIdentity = { deploymentId, revision: 1, runtimeId: "peer", incarnation: "boot-1" };
  const survivor: RuntimeIdentity = { ...peer, revision: 2, runtimeId: "survivor" };
  const activate = async (runtime: RuntimeIdentity, generation: number) => {
    const sequence = await ledger.ownership.register(runtime, 300_000);
    await ledger.ownership.activate(runtime, generation, sequence);
  };
  await activate(peer, 0);
  await activate(survivor, 1);

  const receipts = await StudioReceiptLog.open(":memory:", () => new Date());
  cleanups.push(() => receipts.close());
  const stop = StudioDeploymentStop.open(":memory:", receipts);
  cleanups.push(() => stop.close());
  await stop.bindShared(ledger, survivor);
  const state = { reads: { registry: new StudioRunRegistry() }, controls: { deploymentStop: stop, receipts } };
  const cancel = vi.fn(async () => { throw new Error("this server does not own the attempt"); });
  bindStudioDeploymentStop(state as unknown as StudioServerState, cancel);

  const owner = { runtime: peer, pid: process.pid, server: "peer", attempt: "attempt" };
  const runId = "peer-run", at = new Date().toISOString();
  await pool.query(`INSERT INTO studio_runs (id, workflow_id, status, owner_pid, owner_server, owner_attempt, attempt,
    trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json, owner_runtime)
    VALUES ($1, 'workflow', 'running', $2, $3, $4, 1, 'trace', $5, $5, $5, '{}', '{}', '[]', '[]', $6)`,
  [runId, owner.pid, owner.server, owner.attempt, at, runtimeKey(peer)]);
  expect(await ledger.writeDeploymentControl({ deploymentId, runtime: survivor, expectedVersion: 0, mode: "emergency", actor: "operator" })).toMatchObject({ written: true });
  await ledger.enrollStopCancellation({ deploymentId, runtime: survivor, runId, attemptId: owner.attempt, receiptId: "cancel-receipt" });
  expect(await reconcileStudioStopCancellations(stop)).toBe(1);

  // Shutdown wins before the peer receives the cancel, ending its attempt but retaining its runtime stamp.
  expect(await new PostgresRunEndings(pool).endOwnedRevision(runId, owner, at, false)).toBe("interrupted");
  expect(await ledger.stopRuns.runState(runId)).toMatchObject({ status: "interrupted", ownerRuntime: runtimeKey(peer) });
  expect(await reconcileStudioStopCancellations(stop)).toBe(0);
  expect(await ledger.pendingStopCancellations(deploymentId)).toEqual([]);
  expect(cancel).not.toHaveBeenCalled();
}, 15_000);
