import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { Server } from "node:http";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDeterministicStudioFixture } from "./fixture.js";
import { openStudioControls } from "./interrupts/controls.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

function latch() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release };
}

it.each(["listen hook failure", "missing address"])("joins startup stop recovery on %s", async (failure) => {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = path.resolve(import.meta.dirname, "../../../.omega");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "omega-start-failure-recovery-"));
  const { fixture, store: runs } = createDeterministicStudioFixture();
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runs });
  const runtime = { deploymentId: "start-failure-recovery", revision: 1, runtimeId: "owner", incarnation: "boot-1" };
  const ledger = store.revisionLedger;
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 0, 1)).toBe(1);
  const controls = await openStudioControls(store);
  await controls.deploymentStop.bindShared(ledger, runtime);
  await controls.deploymentStop.stop({ by: "operator", cancelInFlight: true });
  controls.close();

  const entered = latch(), release = latch(), finished = latch();
  const events: string[] = [];
  const read = ledger.stopRuns.runningUnderOtherRuntimes.bind(ledger.stopRuns);
  vi.spyOn(ledger.stopRuns, "runningUnderOtherRuntimes").mockImplementationOnce(async (identity) => {
    entered.release();
    await release.promise;
    try {
      const peers = await read(identity);
      events.push("query used open store");
      return peers;
    } catch (error) {
      events.push("query used closed store");
      throw error;
    } finally { finished.release(); }
  });
  vi.spyOn(StudioDevStore, "open").mockResolvedValueOnce(store);
  if (failure === "missing address") vi.spyOn(Server.prototype, "address").mockReturnValueOnce(null);
  const start = startStudioServer({ fixture, store: runs, runtime, beforeListen: () => {
    if (failure === "listen hook failure") throw new Error(failure);
  } }).then(async (handle) => { await handle.close(); throw new Error("unexpected start"); }, (error: unknown) => {
    events.push("start rejected");
    return error;
  });
  try {
    const startedRecovery = await Promise.race([entered.promise.then(() => true), start.then(() => false)]);
    if (startedRecovery) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.release();
      await finished.promise;
    }
    expect(await start).toMatchObject({ message: failure === "missing address" ? "Studio server did not receive a TCP address" : failure });
    expect(events).toEqual(startedRecovery ? ["query used open store", "start rejected"] : ["start rejected"]);
  } finally {
    release.release();
    await start;
    store.close();
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
