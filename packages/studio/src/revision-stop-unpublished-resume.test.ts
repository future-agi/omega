import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const operator = { by: "operator" };
const interrupted = new Error("interrupted control write");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function boot() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-stop-unpublished-resume-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  const clock = () => new Date("2025-06-01T00:00:00Z");
  const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
  cleanups.push(() => log.close());
  const stop = StudioDeploymentStop.open(location, log, clock), ledger = store.revisionLedger;
  const runtime: RuntimeIdentity = { deploymentId: "unpublished-resume", runtimeId: "owner", incarnation: "boot-1", revision: 1 };
  const hash = createHash("sha256").update(JSON.stringify([runtime.deploymentId, runtime.runtimeId])).digest("hex").slice(0, 32);
  const file = `${location}.deployment-stop.runtime-${hash}.json`;
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 0, 1)).toBe(1);
  await stop.bindShared(ledger, runtime);
  return {
    stop, ledger, runtime,
    snapshot: async () => JSON.parse(await readFile(file, "utf8")) as { stopReceipt?: { id: string }; version?: number },
    row: () => ledger.readDeploymentControl(runtime.deploymentId),
    evidence: (id: string) => ledger.readDeploymentControlWrite!(runtime.deploymentId, id),
    receipts: async () => (await log.list()).receipts.map(({ id, action }) => ({ id, action })).reverse()
  };
}

it.each(["interrupted", "refused"] as const)("audits an unpublished stop on same-runtime resume when its control write was %s", async fault => {
  const a = await boot();
  const write = vi.spyOn(a.ledger, "writeDeploymentControl");
  if (fault === "interrupted") {
    write.mockRejectedValueOnce(interrupted);
    await expect(a.stop.stop(operator)).rejects.toBe(interrupted);
  } else {
    write.mockResolvedValue({ written: false, reason: "version", version: 0 });
    await expect(a.stop.stop(operator)).rejects.toMatchObject({ status: 409 });
  }
  write.mockRestore();
  const reserved = await a.snapshot(), stopId = reserved.stopReceipt!.id;
  expect(reserved.version).toBeUndefined();
  expect(await a.row()).toBeUndefined();
  expect(await a.evidence(stopId)).toBeUndefined();
  expect(await a.receipts()).toEqual([]);

  if (fault === "refused") {
    // The same actor and mode on the row do not prove this reservation was written.
    const { runtime } = a;
    expect(await a.ledger.writeDeploymentControl({ runtime, deploymentId: runtime.deploymentId, expectedVersion: 0,
      mode: "stopped", actor: operator.by, operationId: "other-stop" })).toEqual({ written: true, version: 1 });
  }
  const before = await a.row(), version = before?.version ?? 0;
  const resumeWrite = vi.spyOn(a.ledger, "writeDeploymentControl");
  resumeWrite.mockResolvedValueOnce({ written: false, reason: "version", version });
  await expect(a.stop.resume({ ...operator, version })).rejects.toMatchObject({ status: 409 });
  const missedId = resumeWrite.mock.calls[0]![0].operationId!;
  expect(await a.row()).toEqual(before);
  expect(await a.evidence(missedId)).toBeUndefined();
  expect(await a.receipts()).toEqual([]);
  expect((await a.snapshot()).stopReceipt?.id).toBe(stopId);
  expect(() => a.stop.assertRunning()).toThrow(/stopped/);

  await expect(a.stop.resume({ ...operator, version })).resolves.toMatchObject({ stopped: null });
  const resumeId = resumeWrite.mock.calls[1]![0].operationId!;
  expect(await a.row()).toMatchObject({ version: version + 1, mode: "running" });
  expect(await a.evidence(resumeId)).toBe(version + 1);
  expect(await a.evidence(stopId)).toBeUndefined();
  const liftReceipts = [{ id: stopId, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }];
  expect(await a.receipts()).toEqual(liftReceipts);
  expect((await a.snapshot()).stopReceipt).toBeUndefined();
  expect(() => a.stop.assertRunning()).not.toThrow();

  // A fresh stop must reserve a distinct receipt.
  await a.stop.stop(operator);
  const freshId = resumeWrite.mock.calls[2]![0].operationId!;
  expect(await a.evidence(freshId)).toBe(version + 2);
  expect(await a.receipts()).toEqual([...liftReceipts, { id: freshId, action: "deployment.stop" }]);
});

it("audits a committed stop whose acknowledgement was lost before a same-runtime resume", async () => {
  const a = await boot();
  const commit = a.ledger.writeDeploymentControl.bind(a.ledger);
  const write = vi.spyOn(a.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
    expect(await commit(request)).toMatchObject({ written: true });
    throw interrupted;
  });
  await expect(a.stop.stop(operator)).rejects.toBe(interrupted);
  const reserved = await a.snapshot(), stopId = reserved.stopReceipt!.id;
  expect(reserved.version).toBeUndefined();
  expect(await a.evidence(stopId)).toBe(1);
  expect(await a.receipts()).toEqual([]);

  await expect(a.stop.resume({ ...operator, version: 1 })).resolves.toMatchObject({ stopped: null });
  const resumeId = write.mock.calls[1]![0].operationId!;
  expect(await a.evidence(resumeId)).toBe(2);
  expect(await a.receipts()).toEqual([{ id: stopId, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }]);
});
