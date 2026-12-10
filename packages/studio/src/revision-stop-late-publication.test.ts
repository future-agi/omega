import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";

function latch() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release };
}

it.each(["state read", "admission", "control refresh"] as const)("recovers late adopted-stop publication through %s", async (refresh) => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = path.resolve(import.meta.dirname, "../../../.omega");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "lens-late-stop-evidence-"));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  const audit = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), () => new Date());
  const a = { deploymentId: "test-deployment", revision: 1, runtimeId: "source", incarnation: "boot-1" };
  const b = { ...a, revision: 2, runtimeId: "replacement" };
  const source = StudioDeploymentStop.open(location, audit);
  const ledger = store.revisionLedger;
  const entered = latch(), allowWrite = latch();
  let pending: ReturnType<typeof source.stop> | undefined;
  let replacement: StudioDeploymentStop | undefined;
  try {
    await ledger.ownership.register(a, 60_000);
    expect(await ledger.ownership.activate(a, 0, 1)).toBe(1);
    await source.bindShared(ledger, a);
    const publish = ledger.writeDeploymentControl.bind(ledger);
    const write = vi.spyOn(ledger, "writeDeploymentControl").mockImplementationOnce(async (args) => {
      entered.release();
      await allowWrite.promise;
      return publish(args);
    });
    pending = source.stop({ by: "operator" });
    await entered.promise;
    const id = write.mock.calls[0]![0].operationId!;
    await ledger.ownership.register(b, 60_000);
    expect(await ledger.ownership.activate(b, 1, 1)).toBe(2);
    replacement = StudioDeploymentStop.open(location, audit);
    await replacement.bindShared(ledger, b);
    expect(replacement.state().stopped).not.toBeNull();
    expect(await ledger.readDeploymentControlWrite!(a.deploymentId, id)).toBeUndefined();

    allowWrite.release();
    await pending;
    expect(await ledger.readDeploymentControlWrite!(a.deploymentId, id)).toBe(1);
    if (refresh === "control refresh") {
      await replacement.refresh();
      const key = createHash("sha256").update(JSON.stringify([b.deploymentId, b.runtimeId])).digest("hex").slice(0, 32);
      const record = JSON.parse(await readFile(`${location}.deployment-stop.runtime-${key}.json`, "utf8"));
      expect(record).toMatchObject({ version: 1, stopped: { by: "operator" } });
      expect(record).not.toHaveProperty("ownVersion");
    }
    await source.resume({ by: "operator", version: 1 });
    expect(await ledger.readDeploymentControl(a.deploymentId)).toMatchObject({ mode: "running", version: 2 });
    if (refresh === "state read") {
      vi.spyOn(ledger, "readDeploymentControlWrite").mockRejectedValueOnce(new Error("evidence read failed"));
      expect(await replacement.readState()).toMatchObject({ version: 2, stopped: expect.any(Object) });
      expect(await replacement.readState()).toEqual({ version: 2, stopped: null });
    }
    await expect(replacement.withAdmission(() => "admitted")).resolves.toBe("admitted");
  } finally {
    allowWrite.release();
    await pending?.catch(() => undefined);
    await replacement?.close();
    await source.close();
    audit.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
