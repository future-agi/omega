import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { dropPostgresStudioRunStoreSchema } from "./runs/postgres-run-store.js";
import { StudioDevStore } from "./store/dev-store.js";
import { openPostgresRevisionLedger, type RevisionLedger } from "./store/revision-ledger.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

type Snapshot = {
  stopped: unknown;
  version?: number;
  stopReceipt?: { id: string };
  stopIdentity?: { instance: string; writeId: string };
  resumeReceipt?: { id: string; seen: number; lifts?: string };
  adoptedResumes?: Array<{ id: string }>;
  controlHighWater?: { version: number; mode: string };
};
const disk = vi.hoisted(() => ({ beforeRename: undefined as ((snapshot: Snapshot) => void) | undefined }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync(from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) {
    if (disk.beforeRename !== undefined && typeof to === "string" && /\.deployment-stop\.runtime-[a-f0-9]+\.json$/.test(to)) {
      disk.beforeRename(JSON.parse(fs.readFileSync(from, "utf8")) as Snapshot);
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
const runtime: RuntimeIdentity = { deploymentId: "round-five-stop-lens", runtimeId: "a", revision: 2, incarnation: "boot-1" };
const peer: RuntimeIdentity = { ...runtime, runtimeId: "b", revision: 1 };
const operator = { by: "stop-operator", reason: "maintenance" };
const resumeActor = "resume-operator";
const at = "2026-11-27T00:00:00.000Z";
const later = "2026-11-27T00:00:01.000Z";

async function fixture(backend: "SQLite" | "Postgres", clock = () => new Date(at)) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "stop-r5-lens-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  let ledger: RevisionLedger;
  if (backend === "Postgres") {
    const schema = `omega_stop_lens_${randomUUID().replaceAll("-", "")}`;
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
async function exhaustStopCAS(f: Fixture, stop: StudioDeploymentStop, contender = peer) {
  const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
  const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementation(async request => {
    expect(await commit({ runtime: contender, deploymentId: contender.deploymentId, expectedVersion: request.expectedVersion,
      mode: "running", actor: "contender" })).toEqual({ written: true, version: request.expectedVersion + 1 });
    return commit(request);
  });
  try {
    await expect(stop.stop(operator)).rejects.toMatchObject({ status: 409 });
    expect(write).toHaveBeenCalledTimes(5);
    const stopId = write.mock.calls[0]![0].operationId!;
    expect(stopId).toEqual(expect.any(String));
    expect(write.mock.calls.map(([request]) => request.operationId)).toEqual(Array(5).fill(stopId));
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, stopId)).toBeUndefined();
    expect(await f.log.get(stopId)).toBeUndefined();
    return stopId;
  } finally { write.mockRestore(); }
}

async function stopAudit(f: Fixture) {
  return (await f.log.list()).receipts.filter(({ action }) => action === "deployment.stop" || action === "deployment.resume")
    .map(({ id, action }) => ({ id, action })).reverse();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function loseResumeAcknowledgement(f: Fixture, version: number, error: Error) {
  const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
  return vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
    expect(request).toMatchObject({ mode: "running", expectedVersion: version - 1 });
    expect(await commit(request)).toEqual({ written: true, version });
    throw error;
  });
}

function sharedTests(backend: "SQLite" | "Postgres") {
  it("keeps the adopter's distinct unpublished stop with the same timestamp", async () => {
    const f = await fixture(backend), a = await f.open(), b = await f.open(peer);
    const aStop = await exhaustStopCAS(f, a), bStop = await exhaustStopCAS(f, b, runtime);
    expect(aStop).not.toBe(bStop);
    expect(a.state().stopped?.at).toBe(at);
    expect(b.state().stopped?.at).toBe(at);
    await b.close();

    const error = new Error("clear rename interrupted");
    disk.beforeRename = snapshot => { if (snapshot.stopped === null) throw error; };
    await expect(a.resume({ by: resumeActor, version: 10 })).rejects.toBe(error);
    await a.close();
    disk.beforeRename = undefined;
    const interrupted = await f.snapshot();
    const resumeId = interrupted.resumeReceipt!.id;
    expect(interrupted.stopReceipt?.id).toBe(aStop);
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, resumeId)).toBe(11);
    expect(await stopAudit(f)).toEqual([]);

    // B adopts A's reservation during an evidence outage. A recovers its own stop and resume receipts first.
    const evidence = f.ledger.readDeploymentControlWrite!.bind(f.ledger);
    const check = vi.spyOn(f.ledger, "readDeploymentControlWrite").mockImplementation(async (deploymentId, id) => {
      if (id === resumeId) throw new Error("resume evidence temporarily unavailable");
      return evidence(deploymentId, id);
    });
    const restarted = await f.open(peer);
    expect((await f.snapshot(peer)).adoptedResumes).toEqual([expect.objectContaining({ id: resumeId })]);
    check.mockRestore();
    await f.open(runtime);
    const expected = [{ id: aStop, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }];
    await vi.waitFor(async () => expect(await stopAudit(f)).toEqual(expected));

    await restarted.readState();
    await vi.waitFor(async () => expect((await f.snapshot(peer)).adoptedResumes).toBeUndefined());
    await expect(restarted.withAdmission(() => "admitted")).rejects.toMatchObject({ status: 503, code: "deployment_stopped" });
    expect((await f.snapshot(peer)).stopReceipt?.id).toBe(bStop);
    await restarted.close();
    expect(await stopAudit(f)).toEqual(expected);
  });

  it("lifts the escalated unpublished stop after a successful explicit retry", async () => {
    let time = at;
    const f = await fixture(backend, () => new Date(time));
    // An older snapshot without a stop instance cannot give a pending resume detached lift authority.
    await writeFile(`${f.location}.deployment-stop.json`, JSON.stringify({ stopped: { at, ...operator, cancelInFlight: false } }));
    expect(await f.ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId,
      expectedVersion: 0, mode: "running", actor: "contender" })).toEqual({ written: true, version: 1 });
    const stop = await f.open();
    expect(await stop.readState()).toMatchObject({ stopped: { at, cancelInFlight: false }, version: 1 });
    const error = new Error("resume CAS interrupted before commit");
    const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockRejectedValueOnce(error);
    await expect(stop.resume({ by: resumeActor, version: 1 })).rejects.toBe(error);
    const reservation = (await f.snapshot()).resumeReceipt!;
    expect(reservation).toMatchObject({ id: write.mock.calls[0]![0].operationId, seen: 1 });
    expect(reservation).not.toHaveProperty("lifts");
    expect(reservation).not.toHaveProperty("liftsInstance");
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, reservation.id)).toBeUndefined();
    write.mockRestore();

    time = later;
    const escalator = { by: "emergency-operator", reason: "emergency maintenance", cancelInFlight: true };
    const misses = vi.spyOn(f.ledger, "writeDeploymentControl").mockResolvedValue({ written: false, reason: "version", version: 1 });
    await expect(stop.stop(escalator)).rejects.toMatchObject({ status: 409 });
    expect(misses).toHaveBeenCalledTimes(5);
    expect(misses.mock.calls.map(([request]) => request.mode)).toEqual(Array(5).fill("emergency"));
    misses.mockRestore();
    const escalated = await f.snapshot();
    const stopId = escalated.stopReceipt!.id;
    expect(escalated).toMatchObject({ stopped: { at: later, ...escalator }, resumeReceipt: reservation });
    expect(escalated.version).toBeUndefined();
    expect(await f.ledger.readDeploymentControl(runtime.deploymentId)).toMatchObject({ version: 1, mode: "running" });
    expect(await stopAudit(f)).toEqual([]);

    const retry = vi.spyOn(f.ledger, "writeDeploymentControl");
    await expect(stop.resume({ by: resumeActor, version: 1 })).resolves.toEqual({ stopped: null });
    expect(retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedVersion: 1, operationId: reservation.id, mode: "running" }));
    await expect(stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
    expect(await stopAudit(f)).toEqual([{ id: stopId, action: "deployment.stop" }, { id: reservation.id, action: "deployment.resume" }]);
    expect(await f.log.get(stopId)).toMatchObject({ actor: escalator.by, detail: { cancelInFlight: true } });
    expect(await f.log.get(reservation.id)).toMatchObject({ actor: resumeActor, detail: { reason: escalator.reason, cancelInFlight: true } });
  });

  it("can finish a republishing stop when a detached read confirms the prior resume", async () => {
    const f = await fixture(backend), stop = await f.open();
    const stopId = await exhaustStopCAS(f, stop);
    const error = new Error("resume CAS acknowledgement lost");
    const write = loseResumeAcknowledgement(f, 6, error);
    const evidence = f.ledger.readDeploymentControlWrite!.bind(f.ledger);
    let exposeEvidence = false, delivered: number | undefined;
    const check = vi.spyOn(f.ledger, "readDeploymentControlWrite").mockImplementation(async (deploymentId, id) => {
      if (id === stopId) return evidence(deploymentId, id);
      if (!exposeEvidence) throw new Error("resume evidence temporarily unavailable");
      const version = await evidence(deploymentId, id);
      delivered = version;
      return version;
    });
    await expect(stop.resume({ by: resumeActor, version: 5 })).rejects.toBe(error);
    const resumeId = write.mock.calls[0]![0].operationId!;
    expect((await f.snapshot()).resumeReceipt?.id).toBe(resumeId);
    expect(await evidence(runtime.deploymentId, resumeId)).toBe(6);
    write.mockRestore();

    const entered = deferred(), release = deferred();
    const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
    vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
      entered.resolve();
      await release.promise;
      const republished = await f.snapshot();
      expect(republished.stopReceipt?.id).toBe(stopId);
      expect(request.operationId).not.toBe(stopId);
      expect(request).toMatchObject({ operationId: republished.stopIdentity!.writeId, expectedVersion: 6, mode: "stopped" });
      return commit(request);
    });
    const republishing = stop.stop(operator).then(value => ({ value }), (error: unknown) => ({ error }));
    try {
      await Promise.race([entered.promise, republishing.then(result => { throw new Error("stop completed before the gated CAS", { cause: result }); })]);
      exposeEvidence = true;
      await stop.readState();
      await vi.waitFor(() => expect(delivered).toBe(6));
      await setImmediate(); // Allow the detached evidence handler to settle with the CAS held.
    } finally { release.resolve(); }
    const result = await republishing;
    expect(result).toMatchObject({ value: { stopped: { ...operator, cancelInFlight: false } } });
    check.mockRestore();
    await stop.readState();
    await vi.waitFor(async () => {
      const audit = await stopAudit(f);
      expect(audit).toEqual([{ id: stopId, action: "deployment.stop" }, { id: resumeId, action: "deployment.resume" }]);
    });
  });

  it("keeps a reasserted stop across restart when only the previous stop has publication evidence", async () => {
    const f = await fixture(backend), stop = await f.open();
    const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
    const lost = new Error("stop CAS acknowledgement lost");
    const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
      expect(await commit(request)).toEqual({ written: true, version: 1 });
      throw lost;
    });
    await expect(stop.stop(operator)).rejects.toBe(lost);
    const first = await f.snapshot();
    expect(first.version).toBeUndefined();
    expect(await commit({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: 1, mode: "running", actor: resumeActor }))
      .toEqual({ written: true, version: 2 });
    const evidence = vi.spyOn(f.ledger, "readDeploymentControlWrite").mockResolvedValueOnce(undefined);
    write.mockResolvedValue({ written: false, reason: "version", version: 2 });
    await expect(stop.stop(operator)).rejects.toMatchObject({ status: 409 });
    expect(evidence).toHaveBeenCalledWith(runtime.deploymentId, first.stopIdentity!.writeId);
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, first.stopIdentity!.writeId)).toBe(1);
    const second = await f.snapshot();
    expect(second.stopReceipt?.id).toBe(first.stopReceipt?.id);
    expect(second.stopIdentity?.instance).not.toBe(first.stopIdentity?.instance);
    expect(second.stopIdentity?.writeId).not.toBe(first.stopIdentity?.writeId);
    expect(second.version).toBeUndefined();
    await stop.close();
    const restarted = await f.open();
    expect(await restarted.readState()).toEqual({ stopped: { at, ...operator, cancelInFlight: false }, version: 2 });
    await expect(restarted.withAdmission(() => "admitted")).rejects.toMatchObject({ code: "deployment_stopped" });
  });

  it("saves the resume high-water from exact evidence after a lost CAS acknowledgement", async () => {
    const f = await fixture(backend), stop = await f.open();
    await exhaustStopCAS(f, stop);
    expect((await f.snapshot()).controlHighWater?.version).toBeLessThan(6);
    const error = new Error("resume CAS acknowledgement lost");
    const write = loseResumeAcknowledgement(f, 6, error);
    await expect(stop.resume({ by: resumeActor, version: 5 })).rejects.toBe(error);
    expect(stop.state()).toEqual({ stopped: null });
    const row = await f.ledger.readDeploymentControl(runtime.deploymentId);
    const resumeId = write.mock.calls[0]![0].operationId!;
    expect(row).toMatchObject({ version: 6, mode: "running", actor: resumeActor });
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, resumeId)).toBe(row!.version);
    // Read the saved record before a controller observation can advance its high-water.
    const saved = await f.snapshot();
    expect(saved.resumeReceipt).toBeUndefined();
    expect(saved.controlHighWater).toEqual({ version: row!.version, mode: "running" });
  });
}

describe("round-five shared stop identity (SQLite)", () => sharedTests("SQLite"));
describe.skipIf(!url)("round-five shared stop identity (Postgres)", () => sharedTests("Postgres"));
