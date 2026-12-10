import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";

it("lifting an adopted local reservation audits the stop even if its control write missed", async () => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = path.resolve(import.meta.dirname, "../../../.omega");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "lens-adopted-resume-"));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  const audit = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), () => new Date());
  const source = StudioDeploymentStop.open(location, audit);
  const ledger = store.revisionLedger;
  const a = { deploymentId: "test-deployment", revision: 1, runtimeId: "source", incarnation: "boot-1" };
  const b = { ...a, runtimeId: "replacement" };
  let replacement: StudioDeploymentStop | undefined;
  try {
    await ledger.ownership.register(a, 60_000);
    expect(await ledger.ownership.activate(a, 0, 1)).toBe(1);
    await source.bindShared(ledger, a);
    const write = vi.spyOn(ledger, "writeDeploymentControl").mockRejectedValueOnce(new Error("write did not commit"));
    await expect(source.stop({ by: "operator" })).rejects.toThrow("write did not commit");
    const id = write.mock.calls[0]![0].operationId!;
    expect(id).toBeTruthy();
    await source.close();
    await ledger.ownership.revoke(a, 1);
    await ledger.ownership.register(b, 60_000);
    expect(await ledger.ownership.activate(b, 1, 1)).toBe(2);
    replacement = StudioDeploymentStop.open(location, audit);
    await replacement.bindShared(ledger, b);
    expect(replacement.state().stopped).not.toBeNull();
    expect(await ledger.readDeploymentControlWrite!(a.deploymentId, id)).toBeUndefined();
    expect(await audit.get(id)).toBeUndefined();

    await expect(replacement.resume({ by: "operator", version: 0 })).resolves.toMatchObject({ stopped: null });
    const resumeId = write.mock.lastCall![0].operationId!;
    expect(await ledger.readDeploymentControlWrite!(a.deploymentId, id)).toBeUndefined();
    expect((await audit.list()).receipts.map(({ id, action }) => ({ id, action })).reverse()).toEqual([
      { id, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }
    ]);
  } finally {
    await replacement?.close();
    await source.close();
    audit.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
