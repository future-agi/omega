import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioRunRegistry } from "./active-runs.js";
import { bindStudioDeploymentStop } from "./deployment-stop-effects.js";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import type { StudioServerState } from "./routes/route.js";
import { dropPostgresStudioRunStoreSchema } from "./runs/postgres-run-store.js";
import { StudioDevStore } from "./store/dev-store.js";
import { openPostgresRevisionLedger, type RevisionLedger } from "./store/revision-ledger.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

type Snapshot = { stopped: unknown; version?: number; stopIdentity?: { instance: string }; resumeReceipt?: { id: string; liftsInstance?: string };
  stopReceipt?: { id: string; detail: { cancelled?: number } }; controlHighWater?: { version: number; mode: string } };
const disk = vi.hoisted(() => ({ beforeRename: undefined as ((file: string, snapshot: Snapshot) => void) | undefined }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync(from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) {
    if (disk.beforeRename !== undefined && typeof to === "string" && /\.deployment-stop\.runtime-[a-f0-9]+\.json$/.test(to)) {
      disk.beforeRename(to, JSON.parse(fs.readFileSync(from, "utf8")) as Snapshot);
    }
    fs.renameSync(from, to);
  } };
});
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  disk.beforeRename = undefined;
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const runtime: RuntimeIdentity = { deploymentId: "round-five-receipts", runtimeId: "owner", revision: 2, incarnation: "boot-1" };
const peer: RuntimeIdentity = { ...runtime, runtimeId: "peer", revision: 1 };
const operator = { by: "stop-operator", reason: "maintenance" };
const resumeActor = "resume-operator";
const at = "2026-11-27T00:00:00.000Z";

async function fixture(backend: "SQLite" | "Postgres") {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "stop-r5-receipts-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  let ledger: RevisionLedger;
  if (backend === "Postgres") {
    const schema = `omega_stop_r5_${randomUUID().replaceAll("-", "")}`;
    await dropPostgresStudioRunStoreSchema(url!, schema);
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const opened = await openPostgresRevisionLedger(url!, { schema });
    cleanups.push(() => opened.close());
    ledger = opened;
  } else {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
    cleanups.push(() => store.close());
    ledger = store.revisionLedger;
  }
  await ledger.ownership.register(peer, 60_000);
  expect(await ledger.ownership.activate(peer, 0, 1)).toBe(1);
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 1, 1)).toBe(2);
  const clock = () => new Date(at);
  const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
  cleanups.push(() => log.close());
  return {
    ledger, log, location,
    async snapshot(identity = runtime): Promise<Snapshot> {
      const hash = createHash("sha256").update(JSON.stringify([identity.deploymentId, identity.runtimeId])).digest("hex").slice(0, 32);
      return JSON.parse(await readFile(`${location}.deployment-stop.runtime-${hash}.json`, "utf8")) as Snapshot;
    },
    async open(identity = runtime) {
      const stop = StudioDeploymentStop.open(location, log, clock);
      cleanups.push(() => stop.close());
      await stop.bindShared(ledger, identity);
      return stop;
    }
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function expectResumeAudit(f: Fixture, stop: StudioDeploymentStop, stopId: string, cancelInFlight: boolean, version: number) {
  const state = await stop.readState();
  expect(state).toMatchObject({ version, stopped: { ...operator, cancelInFlight } });
  await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject({ status: 503, code: "deployment_stopped" });
  await expect(stop.resume({ by: resumeActor, version: state.version! })).resolves.toMatchObject({ stopped: null });
  expect(await f.ledger.readDeploymentControl(runtime.deploymentId)).toMatchObject({ version: version + 1, mode: "running" });
  // A late cancellation may have its own stop-effect receipt; the originally reserved stop is the obligation under test.
  const audit = async () => (await f.log.list()).receipts
    .filter(({ id, action }) => id === stopId || action === "deployment.resume").reverse();
  const expected = await audit();
  expect(expected.map(({ action }) => action), "reserved stop must appear exactly once before resume")
    .toEqual(["deployment.stop", "deployment.resume"]);
  expect(expected[0]).toMatchObject({ id: stopId, actor: operator.by, detail: { reason: operator.reason, cancelInFlight } });
  expect(expected[1]).toMatchObject({ actor: resumeActor });
  await stop.close();
  const restarted = await f.open();
  expect(await restarted.readState()).toMatchObject({ stopped: null, version: version + 1 });
  await restarted.resume({ by: resumeActor, version: version + 1 });
  await restarted.close();
  expect(await audit(), "reopen and a second settlement must not duplicate the stop").toEqual(expected);
}

async function exhaustStopCAS(f: Fixture, stop: StudioDeploymentStop, cancelInFlight: boolean) {
  const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
  const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementation(async (request) => {
    // The peer advances the real shared row between the operator's read and the CAS, without stopping the deployment.
    expect(await commit({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: request.expectedVersion,
      mode: "running", actor: "peer" })).toEqual({ written: true, version: request.expectedVersion + 1 });
    return commit(request);
  });
  await expect(stop.stop({ ...operator, cancelInFlight })).rejects.toMatchObject({ status: 409 });
  expect(write).toHaveBeenCalledTimes(5);
  const stopId = write.mock.calls[0]![0].operationId;
  expect(stopId).toEqual(expect.any(String));
  expect(write.mock.calls.map(([request]) => request.operationId)).toEqual(Array(5).fill(stopId));
  write.mockRestore();
  expect(await f.ledger.readDeploymentControl(runtime.deploymentId)).toMatchObject({ version: 5, mode: "running" });
  expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, stopId!)).toBeUndefined();
  expect(await f.log.get(stopId!)).toBeUndefined();
  return stopId!;
}

async function stopAudit(f: Fixture) {
  return (await f.log.list()).receipts.filter(({ action }) => action === "deployment.stop" || action === "deployment.resume")
    .map(({ id, action }) => ({ id, action })).reverse();
}

function sharedReceiptTests(backend: "SQLite" | "Postgres") {
  it("saves the acknowledged stop high-water with its publication record", async () => {
    const f = await fixture(backend), stop = await f.open();
    const error = new Error("published record rename interrupted");
    const interrupted = vi.fn(() => { throw error; });
    disk.beforeRename = (_, snapshot) => {
      if (!interrupted.mock.calls.length && snapshot.version === 1 && snapshot.stopReceipt !== undefined && snapshot.stopReceipt.detail.cancelled === undefined) {
        expect(snapshot.controlHighWater).toEqual({ version: 1, mode: "stopped" });
        interrupted();
      }
    };
    await expect(stop.stop(operator)).rejects.toBe(error);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(await f.snapshot()).toMatchObject({ controlHighWater: { version: 0, mode: "running" } });
    expect(await f.ledger.readDeploymentControl(runtime.deploymentId)).toMatchObject({ version: 1, mode: "stopped" });
  });

  it("retries a failed high-water save on an identical accepted read", async () => {
    const f = await fixture(backend), stop = await f.open();
    expect(await f.ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: 0,
      mode: "running", actor: "peer" })).toEqual({ written: true, version: 1 });
    const fail = vi.fn(() => { throw new Error("observation rename interrupted"); });
    disk.beforeRename = (_, snapshot) => { if (snapshot.controlHighWater?.version === 1) fail(); };
    await expect(stop.readState()).resolves.toEqual({ stopped: null, version: 1 });
    expect(fail).toHaveBeenCalledTimes(1);
    expect((await f.snapshot()).controlHighWater?.version).toBe(0);
    disk.beforeRename = undefined;
    await expect(stop.readState()).resolves.toEqual({ stopped: null, version: 1 });
    expect((await f.snapshot()).controlHighWater?.version).toBe(1);
    await stop.close();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(f.ledger, "readDeploymentControl").mockResolvedValue(undefined);
    const reopened = await f.open();
    expect(reopened.controlRegression()).toEqual({ version: 0, highWater: 1 });
  });

  it.each(["lost CAS acknowledgement", "failed clear, same runtime", "failed clear, replacement runtime"] as const)(
    "credits an unpublished stop before its committed resume after %s", async interruption => {
      const f = await fixture(backend), stop = await f.open();
      const stopId = await exhaustStopCAS(f, stop, false);
      const error = new Error(interruption);
      const original = f.ledger.writeDeploymentControl.bind(f.ledger);
      const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
        const result = await original(request);
        expect(result).toEqual({ written: true, version: 6 });
        if (interruption === "lost CAS acknowledgement") throw error;
        return result;
      });
      if (interruption !== "lost CAS acknowledgement") {
        disk.beforeRename = (_, snapshot) => { if (snapshot.stopped === null) throw error; };
      }
      await expect(stop.resume({ by: resumeActor, version: 5 })).rejects.toBe(error);
      const resumeId = write.mock.calls[0]![0].operationId!;
      disk.beforeRename = undefined;
      let recovered = stop;
      if (interruption !== "lost CAS acknowledgement") {
        await stop.close();
        const interrupted = await f.snapshot();
        expect(interrupted.resumeReceipt?.id).toBe(resumeId);
        recovered = await f.open(interruption === "failed clear, same runtime" ? runtime : peer);
        expect(recovered.state()).toEqual({ stopped: null });
        expect(interrupted.stopIdentity?.instance).toEqual(expect.any(String));
        expect(interrupted.stopIdentity?.instance).not.toBe(stopId);
        expect(interrupted.resumeReceipt?.liftsInstance).toBe(interrupted.stopIdentity?.instance);
      }
      const expected = [{ id: stopId, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }];
      await vi.waitFor(async () => {
        expect(await recovered.readState()).toEqual({ stopped: null, version: 6 });
        expect(await stopAudit(f)).toEqual(expected);
      });
      await expect(recovered.withAdmission(() => "admitted")).resolves.toBe("admitted");
      await expect(recovered.resume({ by: resumeActor })).resolves.toEqual({ stopped: null });
      expect(write).toHaveBeenCalledTimes(1);
      expect(await stopAudit(f)).toEqual(expected);
    }
  );

  it("does not repeat the CAS when a direct retry confirms the earlier lift", async () => {
    const f = await fixture(backend), stop = await f.open();
    const stopId = await exhaustStopCAS(f, stop, false);
    const write = vi.spyOn(f.ledger, "writeDeploymentControl");
    const error = new Error("clear rename interrupted");
    disk.beforeRename = (_, snapshot) => { if (snapshot.stopped === null) throw error; };
    await expect(stop.resume({ by: resumeActor, version: 5 })).rejects.toBe(error);
    disk.beforeRename = undefined;
    const resumeId = write.mock.calls[0]![0].operationId!;
    const evidence = f.ledger.readDeploymentControlWrite!.bind(f.ledger);
    let checks = 0;
    vi.spyOn(f.ledger, "readDeploymentControlWrite").mockImplementation(async (deploymentId, id) => {
      if (id === resumeId && ++checks === 1) throw new Error("evidence read interrupted");
      return evidence(deploymentId, id);
    });
    await expect(stop.resume({ by: resumeActor, version: 6 })).resolves.toEqual({ stopped: null });
    expect(checks).toBe(2);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await stopAudit(f)).toEqual([{ id: stopId, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }]);
  });

  it("credits the legacy resume for audit but requires an explicit lift of the versionless stop", async () => {
    const f = await fixture(backend), resumeId = "legacy-reserved-resume", stopId = "legacy-audited-stop";
    const stopped = { at, ...operator, cancelInFlight: false };
    await f.log.append({ id: stopId, actor: operator.by, action: "deployment.stop", operationId: "stopDeployment", summary: "Stopped deployment" }, "id");
    await writeFile(`${f.location}.deployment-stop.json`, JSON.stringify({ stopped,
      resumeReceipt: { id: resumeId, by: resumeActor, action: "deployment.resume", detail: {}, seen: 1 } }));
    for (const [expectedVersion, mode, actor] of [[0, "stopped", operator.by], [1, "running", resumeActor]] as const) {
      expect(await f.ledger.writeDeploymentControl({ runtime, deploymentId: runtime.deploymentId, expectedVersion, mode, actor }))
        .toEqual({ written: true, version: expectedVersion + 1 });
    }
    const write = vi.spyOn(f.ledger, "writeDeploymentControl"), stop = await f.open();
    expect(stop.state()).toEqual({ stopped });
    await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject({ code: "deployment_stopped" });
    await vi.waitFor(async () => expect(await stopAudit(f)).toEqual([
      { id: stopId, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }
    ]));
    expect(write).not.toHaveBeenCalled();
    await expect(stop.resume({ by: resumeActor })).resolves.toEqual({ stopped: null });
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: "running", expectedVersion: 2 }));
    await expect(stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
  });

  it("does not attach an adopted legacy resume to a different local stop", async () => {
    const f = await fixture(backend), source = await f.open();
    await exhaustStopCAS(f, source, false);
    await source.close();
    const legacyStop = { at, by: "legacy-operator", cancelInFlight: false };
    const resumeId = "legacy-resume-of-unrelated-stop";
    await writeFile(`${f.location}.deployment-stop.json`, JSON.stringify({ stopped: legacyStop,
      resumeReceipt: { id: resumeId, by: resumeActor, action: "deployment.resume", detail: {}, seen: 4 } }));
    const recovered = await f.open();
    // The running row was written by another actor: the legacy reservation stays reserved, and the local stop is not cleared.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await stopAudit(f)).toEqual([]);
    expect(recovered.state()).toEqual({ stopped: { at, ...operator, cancelInFlight: false } });
    await expect(recovered.withAdmission(() => "admitted")).rejects.toMatchObject({ code: "deployment_stopped" });
  });

  it("clears the rotated source's unpublished stop after its peer lifted it", async () => {
    const f = await fixture(backend), source = await f.open();
    const stopId = await exhaustStopCAS(f, source, false);
    await source.close();
    const write = vi.spyOn(f.ledger, "writeDeploymentControl"), adopter = await f.open(peer);
    expect(adopter.state().stopped).toMatchObject(operator);
    await expect(adopter.resume({ by: resumeActor, version: 5 })).resolves.toEqual({ stopped: null });
    const resumeId = write.mock.calls[0]![0].operationId!;
    await adopter.close();
    expect((await f.snapshot()).stopReceipt?.id).toBe(stopId);
    await f.ledger.ownership.revoke(runtime, 1);
    const rotated = { ...runtime, incarnation: "boot-2" };
    await f.ledger.ownership.register(rotated, 60_000);
    expect(await f.ledger.ownership.activate(rotated, 2, 1)).toBe(3);
    const recovered = await f.open(rotated);
    await expect(recovered.withAdmission(() => "admitted")).resolves.toBe("admitted");
    await expect(recovered.resume({ by: resumeActor, version: 6 })).resolves.toEqual({ stopped: null });
    expect(write).toHaveBeenCalledTimes(1);
    expect(await stopAudit(f)).toEqual([{ id: stopId, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }]);
    await recovered.stop({ ...operator, cancelInFlight: true });
    expect(write.mock.calls[1]![0].operationId).not.toBe(stopId);
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, stopId)).toBeUndefined();
  });

  it("RCPT-1: audits the locally effective stop after five missed CAS writes and resume", async () => {
    const f = await fixture(backend);
    const stop = await f.open();
    const reserved = await exhaustStopCAS(f, stop, false);
    await expectResumeAudit(f, stop, reserved, false, 5);
  });

  it("SCHEMA-1: audits a migrated versionless stop even without write evidence", async () => {
    const f = await fixture(backend);
    const stopId = "legacy-reserved-stop";
    const stopped = { at, ...operator, cancelInFlight: false };
    // Pre-evidence writer: the CAS committed, but the snapshot only has its pre-CAS reservation and no runtime marker.
    await writeFile(`${f.location}.deployment-stop.json`, JSON.stringify({ stopped,
      stopReceipt: { id: stopId, by: operator.by, detail: { reason: operator.reason, cancelInFlight: false } } }));
    expect(await f.ledger.writeDeploymentControl({ runtime, deploymentId: runtime.deploymentId, expectedVersion: 0,
      mode: "stopped", actor: operator.by, reason: operator.reason })).toEqual({ written: true, version: 1 });
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, stopId)).toBeUndefined();
    const stop = await f.open();
    await expectResumeAudit(f, stop, stopId, false, 1);
  });
}

describe("round-five shared stop receipts (SQLite)", () => {
  sharedReceiptTests("SQLite");

  it("RCPT-1: audits the unpublished emergency stop that cancelled a late run", async () => {
    const f = await fixture("SQLite");
    const stop = await f.open();
    const registry = new StudioRunRegistry();
    const state = { reads: { registry }, controls: { deploymentStop: stop, receipts: f.log } };
    // Simulate only the cancellation endpoint; run registration, abort, and both cancellation receipts are real.
    const cancel = vi.fn(async (id: string) => ({ id, threadId: null, status: "cancelled" as const }));
    bindStudioDeploymentStop(state as unknown as StudioServerState, cancel as never);
    const reserved = await exhaustStopCAS(f, stop, true);
    const controller = new AbortController();
    registry.runControllers.set("late-run", controller);
    registry.touch("late-run");
    await Promise.all(registry.completions);
    expect(controller.signal.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledWith("late-run");
    expect((await f.log.list()).receipts).toContainEqual(expect.objectContaining({ action: "run.cancel", runId: "late-run", actor: operator.by }));
    await expectResumeAudit(f, stop, reserved, true, 5);
  });
});

describe.skipIf(!url)("round-five shared stop receipts (Postgres)", () => sharedReceiptTests("Postgres"));
