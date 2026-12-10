import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const runtime: RuntimeIdentity = { deploymentId: "round-five-high-water", runtimeId: "observer", revision: 1, incarnation: "boot-1" };
const peer: RuntimeIdentity = { ...runtime, runtimeId: "peer", revision: 2 };
const refused = { status: 503, code: "deployment_stopped" };

it("STOP-STATE-1: refuses admission after restart on a regressed row, and admits after a current read", async () => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "stop-r5-state-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), () => new Date());
  cleanups.push(() => log.close());
  const ledger = store.revisionLedger;
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 0, 1)).toBe(1);
  await ledger.ownership.register(peer, 60_000);
  expect(await ledger.ownership.activate(peer, 1, 1)).toBe(2);
  const open = async (identity: RuntimeIdentity) => {
    const stop = StudioDeploymentStop.open(location, log);
    cleanups.push(() => stop.close());
    await stop.bindShared(ledger, identity);
    return stop;
  };
  const bump = async (expectedVersion: number) => expect(await ledger.writeDeploymentControl({
    runtime: peer, deploymentId: peer.deploymentId, expectedVersion, mode: "running", actor: "peer"
  })).toEqual({ written: true, version: expectedVersion + 1 });
  const before = await open(runtime);
  for (const v of [0, 1, 2]) await bump(v);
  // No local stop to mask the high-water check. The only stopper in this test is the version fence.
  expect(await before.readState()).toEqual({ version: 3, stopped: null });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  store.sqlite.prepare("UPDATE studio_deployment_control SET version = 1 WHERE deployment_id = ?").run(runtime.deploymentId);
  expect(await ledger.readDeploymentControl(runtime.deploymentId)).toMatchObject({ version: 1, mode: "running" });
  await expect(before.readState()).rejects.toMatchObject(refused);
  expect(before.controlRegression()).toEqual({ version: 1, highWater: 3 });
  await before.close();

  const restarted = { ...runtime, incarnation: "boot-2" };
  await ledger.ownership.register(restarted, 60_000);
  const after = await open(restarted);
  const work = vi.fn(() => "admitted");
  await expect(after.withAdmission(work), "reopening must not trust the same regressed row").rejects.toMatchObject(refused);
  await bump(1);
  await expect(after.readState()).rejects.toMatchObject(refused);
  await expect(after.withAdmission(work)).rejects.toMatchObject(refused);
  expect(work).not.toHaveBeenCalled();
  await bump(2);
  expect(await after.readState()).toEqual({ version: 3, stopped: null });
  await expect(after.withAdmission(work)).resolves.toBe("admitted");
  expect(work).toHaveBeenCalledTimes(1);
});
