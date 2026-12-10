import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { reconcileStudioStopCancellations } from "./deployment-stop-effects.js";
import { createDeterministicStudioFixture } from "./fixture.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

function latch() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release };
}

it("joins a pending stop receipt retry issued by a reconcile pass", async () => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = path.resolve(import.meta.dirname, "../../../.omega");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "omega-close-receipt-retry-"));
  const { fixture, store: runs } = createDeterministicStudioFixture();
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runs });
  const runtime = { deploymentId: "close-receipt-retry", revision: 1, runtimeId: "owner", incarnation: "boot-1" };
  await store.revisionLedger.ownership.register(runtime, 60_000);
  expect(await store.revisionLedger.ownership.activate(runtime, 0, 1)).toBe(1);
  vi.spyOn(StudioDevStore, "open").mockResolvedValueOnce(store);
  const server = await startStudioServer({ fixture, store: runs, runtime, orphanSweepIntervalMs: 60_000 });
  const entered = latch(), release = latch(), finished = latch();
  const events: string[] = [];
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  let retryStarted = false;
  let closing: Promise<void> | undefined;
  let reconciling: Promise<number> | undefined;
  try {
    await tick();
    const append = StudioReceiptLog.prototype.append;
    vi.spyOn(StudioReceiptLog.prototype, "append")
      .mockRejectedValueOnce(new Error("audit temporarily unavailable"))
      .mockImplementationOnce(async function (this: StudioReceiptLog, ...args) {
        expect(args[0].action).toBe("deployment.stop");
        retryStarted = true;
        entered.release();
        await release.promise;
        try {
          const receipt = await append.apply(this, args);
          events.push("appended");
          return receipt;
        } catch (error) {
          events.push(String(error));
          throw error;
        } finally { finished.release(); }
      });
    await expect(server.deploymentStop.stop({ by: "operator" })).rejects.toThrow("audit temporarily unavailable");
    reconciling = reconcileStudioStopCancellations(server.deploymentStop);
    await entered.promise;
    closing = server.close().then(() => { events.push("closed"); });
    await tick();
    release.release();
    await Promise.all([closing, finished.promise, reconciling]);
    expect(events).toEqual(["appended", "closed"]);
  } finally {
    release.release();
    await (closing ?? server.close());
    if (retryStarted) await finished.promise;
    await reconciling;
    store.close();
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

it("joins a reconcile evidence read for an unresolved resume reservation", async () => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const { fixture, store: runs } = createDeterministicStudioFixture();
  const store = await StudioDevStore.open({ location: ":memory:", runs });
  const ledger = store.revisionLedger;
  const runtime = { deploymentId: "close-reservation", revision: 1, runtimeId: "owner", incarnation: "boot-1" };
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 0, 1)).toBe(1);
  vi.spyOn(StudioDevStore, "open").mockResolvedValueOnce(store);
  const server = await startStudioServer({ fixture, store: runs, runtime, orphanSweepIntervalMs: 60_000 });
  const entered = latch(), release = latch(), finished = latch();
  const events: string[] = [];
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  let closing: Promise<void> | undefined;
  let reconciling: Promise<number> | undefined;
  try {
    await tick();
    await server.deploymentStop.stop({ by: "operator" });
    const write = vi.spyOn(ledger, "writeDeploymentControl").mockRejectedValueOnce(new Error("control response lost"));
    await expect(server.deploymentStop.resume({ by: "operator" })).rejects.toThrow("control response lost");
    const id = write.mock.calls[0]![0].operationId;
    expect(id).toBeDefined();
    const read = ledger.readDeploymentControlWrite!.bind(ledger);
    vi.spyOn(ledger, "readDeploymentControlWrite").mockImplementationOnce(async (deployment, operation) => {
      entered.release();
      try {
        expect([deployment, operation]).toEqual([runtime.deploymentId, id]);
        await release.promise;
        const result = await read(deployment, operation);
        events.push("read evidence");
        return result;
      } catch {
        events.push("evidence read failed");
        throw new Error("evidence read failed");
      } finally { finished.release(); }
    });
    reconciling = reconcileStudioStopCancellations(server.deploymentStop);
    await entered.promise;
    closing = server.close().then(() => { events.push("closed"); });
    await tick();
    release.release();
    await Promise.all([closing, finished.promise, reconciling]);
    expect(events).toEqual(["read evidence", "closed"]);
  } finally {
    release.release();
    await (closing ?? server.close());
    await reconciling;
    store.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
