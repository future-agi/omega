import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";

it.each(["recorded", "lost"] as const)("keeps an unpublished emergency after a peer lifts a plain stop whose acknowledgement was %s", async (acknowledgement) => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = path.resolve(import.meta.dirname, "../../../.omega");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "lens-distinct-stop-peer-lift-"));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), () => new Date());
  const ledger = store.revisionLedger;
  const stops: StudioDeploymentStop[] = [];
  const boot = async (runtimeId: string, generation: number) => {
    const runtime = { deploymentId: "lens-peer-lift", revision: 1, runtimeId, incarnation: `boot-${generation}` };
    await ledger.ownership.register(runtime, 60_000);
    expect(await ledger.ownership.activate(runtime, generation, 1)).toBe(generation + 1);
    const stop = StudioDeploymentStop.open(location, log);
    stops.push(stop);
    await stop.bindShared(ledger, runtime);
    return { stop, runtime };
  };
  try {
    const b = await boot("old-stop-owner", 0);
    const a = await boot("emergency-owner", 1);
    const peer = await boot("peer", 2);
    const publish = ledger.writeDeploymentControl.bind(ledger);
    const write = vi.spyOn(ledger, "writeDeploymentControl");
    if (acknowledgement === "lost") {
      write.mockImplementationOnce(async request => {
        expect(await publish(request)).toMatchObject({ written: true, version: 1 });
        throw new Error("plain stop acknowledgement lost");
      });
      await expect(b.stop.stop({ by: "operator" })).rejects.toThrow("plain stop acknowledgement lost");
    } else await b.stop.stop({ by: "operator" });
    const plainId = write.mock.lastCall![0].operationId!;
    expect(await ledger.readDeploymentControlWrite!(b.runtime.deploymentId, plainId)).toBe(1);
    write.mockRejectedValueOnce(new Error("emergency write missed"));
    await expect(a.stop.stop({ by: "operator", cancelInFlight: true })).rejects.toThrow("emergency write missed");
    const id = write.mock.lastCall![0].operationId!;
    expect(id).toBeTruthy();
    await a.stop.close();
    await b.stop.close();
    await peer.stop.resume({ by: "operator", version: 1 });
    expect(await ledger.readDeploymentControl(b.runtime.deploymentId)).toMatchObject({ mode: "running", version: 2 });
    expect(await ledger.readDeploymentControlWrite!(a.runtime.deploymentId, id)).toBeUndefined();
    await ledger.ownership.revoke(a.runtime, 1);
    await ledger.ownership.revoke(b.runtime, 1);

    const replacement = await boot(b.runtime.runtimeId, 3);
    expect(await log.get(id)).toBeUndefined();
    await expect(replacement.stop.withAdmission(() => "admitted")).rejects.toMatchObject({ code: "deployment_stopped" });
    expect(replacement.stop.state().stopped).toMatchObject({ cancelInFlight: true });
    await replacement.stop.stop({ by: "operator", cancelInFlight: true });
    const republishedId = write.mock.lastCall![0].operationId!;
    expect(republishedId).not.toBe(id);
    expect(await ledger.readDeploymentControlWrite!(b.runtime.deploymentId, id)).toBeUndefined();
    expect(await ledger.readDeploymentControlWrite!(b.runtime.deploymentId, republishedId)).toBe(3);
    expect(await log.get(plainId)).toMatchObject({ action: "deployment.stop" });
    expect(await log.get(id)).toMatchObject({ action: "deployment.stop" });
  } finally {
    await Promise.all(stops.map(stop => stop.close()));
    log.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
