import { expect, it, vi } from "vitest";
import { createDeterministicStudioFixture } from "./fixture.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { StudioToolApprovals } from "./tool-approvals/registry.js";

function latch() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release };
}

it("fences the exposed stop controller after close times out", async () => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const { fixture, store: runs } = createDeterministicStudioFixture();
  const store = await StudioDevStore.open({ location: ":memory:", runs });
  const runtime = { deploymentId: "close-after-timeout", revision: 1, runtimeId: "owner", incarnation: "boot-1" };
  const ledger = store.revisionLedger;
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 0, 1)).toBe(1);
  const entered = latch(), release = latch(), finished = latch();
  const read = ledger.pendingStopCancellations.bind(ledger);
  vi.spyOn(ledger, "pendingStopCancellations").mockImplementationOnce(async (deploymentId) => {
    entered.release();
    await release.promise;
    try { return await read(deploymentId); }
    finally { finished.release(); }
  });
  const stopApprovals = vi.spyOn(StudioToolApprovals.prototype, "close");
  vi.spyOn(StudioDevStore, "open").mockResolvedValueOnce(store);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const handle = await startStudioServer({ fixture, store: runs, runtime });
  const closed = () => handle.close().catch((error: unknown) => error);
  try {
    await entered.promise;
    const result = closed();
    expect(stopApprovals).toHaveBeenCalledOnce();
    await expect(handle.deploymentStop.resume({ by: "operator" })).rejects.toMatchObject({ code: "server_closing" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toMatchObject({ message: "Studio shutdown incomplete; external work or persistence may still be running" });
    expect(handle.server.listening).toBe(false);
    await expect(handle.deploymentStop.stop({ by: "operator" })).rejects.toMatchObject({ code: "server_closing" });
    expect(await ledger.readDeploymentControl(runtime.deploymentId)).toBeUndefined();
  } finally {
    release.release();
    await finished.promise;
    await closed();
    store.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
