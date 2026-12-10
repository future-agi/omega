import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";

it.each(["replacement", "rotated"] as const)("preserves an adopted reservation's explicit lift on a %s boot", async (restartedId) => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = path.resolve(import.meta.dirname, "../../../.omega");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "lens-adopted-resume-restart-"));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), () => new Date());
  const ledger = store.revisionLedger;
  const stops: StudioDeploymentStop[] = [];
  const boot = async (runtimeId: string, generation: number) => {
    const runtime = { deploymentId: "lens-lift-restart", revision: 1, runtimeId, incarnation: `boot-${generation}` };
    await ledger.ownership.register(runtime, 60_000);
    expect(await ledger.ownership.activate(runtime, generation, 1)).toBe(generation + 1);
    const stop = StudioDeploymentStop.open(location, log);
    stops.push(stop);
    await stop.bindShared(ledger, runtime);
    return { stop, runtime };
  };
  try {
    const source = await boot("source", 0);
    const write = vi.spyOn(ledger, "writeDeploymentControl").mockRejectedValueOnce(new Error("write did not commit"));
    await expect(source.stop.stop({ by: "operator" })).rejects.toThrow("write did not commit");
    const id = write.mock.lastCall![0].operationId!;
    expect(id).toEqual(expect.any(String));
    await source.stop.close();
    // The source's lease has not expired when the replacement copies the reservation.
    const replacement = await boot("replacement", 1);
    expect(replacement.stop.state().stopped).not.toBeNull();
    await expect(replacement.stop.resume({ by: "operator" })).resolves.toMatchObject({ stopped: null });
    const resumeId = write.mock.lastCall![0].operationId!;
    await expect(replacement.stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
    await replacement.stop.close();
    await ledger.ownership.revoke(source.runtime, 1);
    await ledger.ownership.revoke(replacement.runtime, 1);
    const reopened = await boot(restartedId, 2);
    expect(await ledger.readDeploymentControl(source.runtime.deploymentId)).toMatchObject({ mode: "running" });
    await expect(reopened.stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
    expect(await ledger.readDeploymentControlWrite!(reopened.runtime.deploymentId, id)).toBeUndefined();
    expect((await log.list()).receipts.map(({ id, action }) => ({ id, action })).reverse()).toEqual([
      { id, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }
    ]);

    write.mockRejectedValueOnce(new Error("different write did not commit"));
    await expect(reopened.stop.stop({ by: "operator", cancelInFlight: true })).rejects.toThrow("different write did not commit");
    const distinctId = write.mock.lastCall![0].operationId!;
    expect(distinctId).not.toBe(id);
    await reopened.stop.close();
    const next = await boot("next-replacement", 3);
    await expect(next.stop.withAdmission(() => "admitted")).rejects.toMatchObject({ code: "deployment_stopped" });
    expect(next.stop.state().stopped).toMatchObject({ cancelInFlight: true });
  } finally {
    await Promise.all(stops.map(stop => stop.close()));
    log.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
