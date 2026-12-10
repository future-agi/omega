import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioRunRegistry } from "../active-runs.js";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import type { StudioServerState } from "../routes/route.js";
import { startStudioExecution } from "../run-execution.js";
import { StudioRunScheduler, type StudioQueuedRun } from "./schedule.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";

import { closeRevisionStopPostgresServer, runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const runtime: RuntimeIdentity = { deploymentId: "round-six-stop", runtimeId: "owner", revision: 2, incarnation: "boot-1" };
const peer: RuntimeIdentity = { ...runtime, runtimeId: "peer", revision: 1 };
const operator = { by: "stop-operator", reason: "maintenance" };
const resumeActor = "resume-operator";
const at = "2026-11-27T00:00:00.000Z";
const refused = { status: 503, code: "deployment_stopped" };
const cleanups: Array<() => void | Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await runRevisionStopPostgresCleanups(cleanups);
});

async function fixture(legacy?: { readonly resumeId: string }) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "stop-r6-postgres-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const schema = `omega_stop_r6_${randomUUID().replaceAll("-", "")}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const external = await openStudioRunStoreUrl(url!, { schema });
  cleanups.push(() => external.close());
  const ledger = await openPostgresRevisionLedger(url!, { schema });
  cleanups.push(() => ledger.close());
  const store = await StudioDevStore.open({ location, runs: external.runs,
    runStore: { ...external.store, crons: options => external.store.crons(options), revisionLedger: ledger, close: () => external.close() }
  });
  cleanups.push(() => closeRevisionStopPostgresServer(store, external, ledger));
  await ledger.ownership.register(peer, 60_000);
  expect(await ledger.ownership.activate(peer, 0, 1)).toBe(1);
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 1, 1)).toBe(2);
  if (legacy !== undefined) {
    await writeFile(`${location}.deployment-stop.json`, JSON.stringify({
      stopped: { at, ...operator, cancelInFlight: false },
      stopReceipt: { id: "legacy-stop", by: operator.by, detail: { cancelInFlight: false, reason: operator.reason } },
      resumeReceipt: { id: legacy.resumeId, action: "deployment.resume", by: resumeActor, detail: {}, seen: 0 }
    }));
  }
  // Multiple calls can share the same timestamp, actor, reason and receipt without naming the same stop.
  const clock = () => new Date(at);
  const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
  cleanups.push(() => log.close());
  async function open(identity = runtime) {
    const stop = StudioDeploymentStop.open(location, log, clock);
    cleanups.push(() => stop.close());
    await stop.bindShared(ledger, identity);
    return stop;
  }
  return { store, ledger, log, location, stop: await open(), open, index: external.store.index, events: external.store.events };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const readRow = (f: Fixture) => f.ledger.readDeploymentControl(runtime.deploymentId);

async function missStopCAS(f: Fixture, cancelInFlight: boolean, stop = f.stop, contender = peer) {
  const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
  const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementation(async request => {
    expect(request).toMatchObject({ mode: cancelInFlight ? "emergency" : "stopped" });
    // Use a real competing write to make the operator's CAS miss without publishing the stop.
    expect(await commit({ runtime: contender, deploymentId: contender.deploymentId, expectedVersion: request.expectedVersion,
      mode: "running", actor: "peer" })).toEqual({ written: true, version: request.expectedVersion + 1 });
    return commit(request);
  });
  try {
    await expect(stop.stop({ ...operator, cancelInFlight })).rejects.toMatchObject({ status: 409 });
    expect(write).toHaveBeenCalledTimes(5);
  } finally { write.mockRestore(); }
  expect(await readRow(f)).toMatchObject({ mode: "running", actor: "peer" });
  expect(stop.state()).toMatchObject({ stopped: { ...operator, cancelInFlight } });
}

function runtimeRecord(f: Fixture, identity: RuntimeIdentity) {
  const key = createHash("sha256").update(JSON.stringify([identity.deploymentId, identity.runtimeId])).digest("hex").slice(0, 32);
  return `${f.location}.deployment-stop.runtime-${key}.json`;
}

async function readRuntimeSnapshot(f: Fixture, identity: RuntimeIdentity) {
  return JSON.parse(await readFile(runtimeRecord(f, identity), "utf8")) as { stopIdentity?: object; stopReceipt?: object };
}

async function writeCarriedSnapshot(f: Fixture, snapshot: object) {
  await f.stop.close();
  // Hand the new binary the CARRIED runtime record, which lacks stopIdentity and uses lifts rather than liftsInstance.
  await writeFile(runtimeRecord(f, runtime), JSON.stringify({ ...runtime, ...snapshot }));
}

async function replaceRuntime(f: Fixture, boot: "restart" | "adoption"): Promise<RuntimeIdentity> {
  await f.stop.close();
  await f.ledger.ownership.revoke(runtime, 1);
  const replacement = { ...runtime, runtimeId: boot === "restart" ? runtime.runtimeId : "adopter", incarnation: "boot-2" };
  await f.ledger.ownership.register(replacement, 60_000);
  expect(await f.ledger.ownership.activate(replacement, 2, 1)).toBe(3);
  return replacement;
}

async function confirmResume(f: Fixture, id: string) {
  expect(await f.log.get(id)).toBeUndefined();
  await f.stop.readState();
  await vi.waitFor(async () => expect(await f.log.get(id)).toMatchObject({ action: "deployment.resume", actor: resumeActor }));
}

describe.skipIf(!url)("round-six shared stop (Postgres)", { timeout: 30_000 }, () => {
  it.each([
    { cancelInFlight: true, description: "an unpublished emergency escalation" },
    { cancelInFlight: false, description: "an unpublished plain stop requested again" }
  ])("keeps $description when an earlier resume is confirmed", async ({ cancelInFlight }) => {
    const f = await fixture();
    await missStopCAS(f, false);
    const seen = (await readRow(f))!.version;
    const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
    const evidence = f.ledger.readDeploymentControlWrite!.bind(f.ledger);
    const lost = new Error("resume acknowledgement lost");
    let resumeId: string | undefined;
    const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
      expect(request).toMatchObject({ expectedVersion: seen, mode: "running", actor: resumeActor, operationId: expect.any(String) });
      resumeId = request.operationId;
      expect(await commit(request)).toEqual({ written: true, version: seen + 1 });
      throw lost;
    });
    const hiddenEvidence = vi.spyOn(f.ledger, "readDeploymentControlWrite").mockImplementation(async (deploymentId, id) => {
      if (id === resumeId) throw new Error("resume evidence unavailable");
      return evidence(deploymentId, id);
    });
    await expect(f.stop.resume({ by: resumeActor, version: seen })).rejects.toBe(lost);
    write.mockRestore();
    expect(hiddenEvidence).toHaveBeenCalledWith(runtime.deploymentId, resumeId);
    expect(await evidence(runtime.deploymentId, resumeId!)).toBe(seen + 1);
    expect(await readRow(f)).toMatchObject({ version: seen + 1, mode: "running", actor: resumeActor });
    expect(await f.log.get(resumeId!)).toBeUndefined();

    await missStopCAS(f, cancelInFlight);
    hiddenEvidence.mockRestore();
    await confirmResume(f, resumeId!);
    expect(f.stop.state(), "crediting the earlier resume must keep the later local stop").toMatchObject({ stopped: { ...operator, cancelInFlight } });
    expect(() => f.stop.assertRunning()).toThrow(expect.objectContaining(refused));
  });

  it("keeps the emergency escalation when a same-actor row credits a legacy resume", async () => {
    const resumeId = "legacy-resume";
    const f = await fixture({ resumeId });
    expect(f.stop.state()).toMatchObject({ stopped: { at, ...operator, cancelInFlight: false } });
    await missStopCAS(f, true);
    const seen = (await readRow(f))!.version;
    // This is a separate running write by the same actor, not the legacy reservation's write.
    expect(await f.ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: seen,
      mode: "running", actor: resumeActor, operationId: "unrelated-running-write" })).toEqual({ written: true, version: seen + 1 });
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, resumeId)).toBeUndefined();
    await confirmResume(f, resumeId);
    expect(f.stop.state(), "crediting the legacy resume must keep the emergency escalation").toMatchObject({ stopped: { ...operator, cancelInFlight: true } });
    expect(() => f.stop.assertRunning()).toThrow(expect.objectContaining(refused));
  });

  it.each(["restart", "adoption"] as const)("credits a pre-instance resume without lifting a reused emergency receipt on %s", async boot => {
    const f = await fixture();
    const stopId = "carried-unpublished-stop", resumeId = "carried-exact-resume";
    // CARRIED saved the plain stop and R before either CAS; only R's CAS landed. Both its reply and evidence read failed.
    expect(await f.ledger.writeDeploymentControl({ runtime, deploymentId: runtime.deploymentId, expectedVersion: 0,
      mode: "running", actor: resumeActor, operationId: resumeId })).toEqual({ written: true, version: 1 });
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, stopId)).toBeUndefined();
    // The subsequent unpublished escalation kept the plain stop's receipt ID but changed its detail.
    const emergency = { at, ...operator, cancelInFlight: true };
    await writeCarriedSnapshot(f, {
      stopped: emergency, stopReceipt: { id: stopId, by: operator.by, detail: { cancelInFlight: true, reason: operator.reason } },
      resumeReceipt: { id: resumeId, action: "deployment.resume", by: resumeActor, detail: { cancelInFlight: false }, seen: 0, lifts: stopId },
      controlHighWater: { version: 1, mode: "running" }
    });
    expect(await f.log.get(resumeId)).toBeUndefined();
    const stop = await f.open(await replaceRuntime(f, boot));
    await vi.waitFor(async () => expect(await f.log.get(resumeId)).toMatchObject({ action: "deployment.resume", actor: resumeActor }));
    expect(await stop.readState()).toEqual({ stopped: emergency, version: 1 });
    expect(await f.log.get(stopId)).toBeUndefined();
    await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);

    await expect(stop.resume({ by: resumeActor, version: 1 })).resolves.toEqual({ stopped: null });
    expect(await f.log.get(stopId)).toMatchObject({ action: "deployment.stop", detail: { cancelInFlight: true } });
    await expect(stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
  });

  it.each(["restart", "adoption"] as const)("does not use a pre-instance plain publication to lift its emergency escalation on %s", async boot => {
    const f = await fixture();
    const stopId = "carried-reused-stop";
    // The plain publication committed, but CARRIED could not read its evidence or save the version from the lost reply.
    expect(await f.ledger.writeDeploymentControl({ runtime, deploymentId: runtime.deploymentId, expectedVersion: 0,
      mode: "stopped", actor: operator.by, reason: operator.reason, operationId: stopId })).toEqual({ written: true, version: 1 });
    expect(await f.ledger.writeDeploymentControl({ runtime: peer, deploymentId: runtime.deploymentId, expectedVersion: 1,
      mode: "running", actor: resumeActor, operationId: "peer-resume" })).toEqual({ written: true, version: 2 });
    // A later escalation inherited the receipt ID and did not publish. The only evidence under that ID is for the plain stop.
    const emergency = { at, ...operator, cancelInFlight: true };
    await writeCarriedSnapshot(f, {
      stopped: emergency, stopReceipt: { id: stopId, by: operator.by, detail: { cancelInFlight: true, reason: operator.reason } },
      controlHighWater: { version: 2, mode: "running" }
    });
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, stopId)).toBe(1);
    const replacement = await replaceRuntime(f, boot);
    const stop = await f.open(replacement);
    expect(await stop.readState()).toEqual({ stopped: emergency, version: 2 });
    expect(await readRuntimeSnapshot(f, replacement)).not.toHaveProperty("version");
    expect(await f.log.get(stopId)).toBeUndefined();
    await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
  });

  it.each(["at bind", "after bind", "during a resume"] as const)("recovers a retired peer's emergency when the loaded stop clears %s", async evidenceTiming => {
    const f = await fixture(), peerStop = await f.open(peer);
    await missStopCAS(f, false);
    await missStopCAS(f, true, peerStop, runtime);
    const peerSnapshot = await readRuntimeSnapshot(f, peer);
    const seen = (await readRow(f))!.version;
    const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
    const evidence = f.ledger.readDeploymentControlWrite!.bind(f.ledger);
    const lost = new Error("resume acknowledgement lost");
    let resumeId: string | undefined;
    const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
      expect(request).toMatchObject({ expectedVersion: seen, mode: "running", actor: resumeActor, operationId: expect.any(String) });
      resumeId = request.operationId;
      expect(await commit(request)).toEqual({ written: true, version: seen + 1 });
      throw lost;
    });
    const hidden = vi.spyOn(f.ledger, "readDeploymentControlWrite").mockImplementation(async (deploymentId, id) => {
      if (id === resumeId) throw new Error("resume evidence unavailable");
      return evidence(deploymentId, id);
    });
    await expect(f.stop.resume({ by: resumeActor, version: seen })).rejects.toBe(lost);
    write.mockRestore();
    expect(await evidence(runtime.deploymentId, resumeId!)).toBe(seen + 1);
    expect(await f.log.get(resumeId!)).toBeUndefined();
    await peerStop.close();
    await f.ledger.ownership.revoke(peer, 1);
    const successor = await replaceRuntime(f, "restart");
    if (evidenceTiming === "at bind") hidden.mockRestore();
    const stop = await f.open(successor);
    if (evidenceTiming !== "at bind") {
      expect((await stop.readState()).stopped).toMatchObject({ cancelInFlight: false });
      expect(await readRuntimeSnapshot(f, peer)).toEqual(peerSnapshot);
      await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
      hidden.mockRestore();
    }
    if (evidenceTiming === "during a resume") {
      // Settling A's earlier lift during an explicit retry must not silently resume B.
      await expect(stop.resume({ by: resumeActor, version: seen + 1 })).resolves.toMatchObject({ stopped: { cancelInFlight: true } });
    } else await stop.readState();
    await vi.waitFor(async () => expect(await f.log.get(resumeId!)).toMatchObject({ action: "deployment.resume", actor: resumeActor }));
    await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
    expect(await stop.readState()).toMatchObject({ stopped: { ...operator, cancelInFlight: true }, version: seen + 1 });
    expect(await readRuntimeSnapshot(f, successor)).toMatchObject({ stopIdentity: peerSnapshot.stopIdentity, stopReceipt: peerSnapshot.stopReceipt });

    await vi.waitFor(async () => await expect(readRuntimeSnapshot(f, peer)).rejects.toMatchObject({ code: "ENOENT" }));

    await expect(stop.resume({ by: resumeActor, version: seen + 1 })).resolves.toEqual({ stopped: null });
    await expect(stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
  });

  it("holds a queued run under a peer emergency stop even with its live enqueue lease", async () => {
    const { store, ledger, stop, index, events } = await fixture();
    const registry = new StudioRunRegistry();
    const state = { devStore: store, reads: { registry }, controls: { deploymentStop: stop } } as unknown as StudioServerState;
    const start = vi.fn(startStudioExecution);
    const scheduler = new StudioRunScheduler(state, start, undefined);
    cleanups.push(async () => { registry.abort(); scheduler.wake(); await registry.drain(1000); });
    let time = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => time);
    const run: StudioQueuedRun = {
      runId: "leased-queued-run", threadId: null, afterThread: false, createdAt: at, startAfter: time + 1000,
      request: { input: "pass through" },
      execution: {
        fixture: { workflow: { id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "output",
          nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output" }],
          edges: [{ id: "edge", source: "input", target: "output" }] } },
        registry, runs: store.runs, index, events, server: runtime.runtimeId, runtime, deploymentStop: stop
      }
    };
    await stop.withAdmission(async () => {
      const capture = vi.spyOn(stop, "captureAdmission");
      await scheduler.enqueue(run);
      expect(capture.mock.results[0]).toMatchObject({ type: "return", value: expect.any(Function) });
      expect((await index.get(run.runId))?.status).toBe("queued");
      expect(start).not.toHaveBeenCalled();

      expect(await ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: 0,
        mode: "emergency", actor: "peer" })).toEqual({ written: true, version: 1 });
      const gate = stop.assertRunning.bind(stop);
      const leaseAtDispatch = vi.fn();
      const dispatch = vi.spyOn(stop, "assertRunning").mockImplementation(admitted => {
        leaseAtDispatch(stop.captureAdmission());
        return gate(admitted);
      });
      time += 1000;
      scheduler.wake();
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
      await registry.drain(1000);
      expect(leaseAtDispatch.mock.calls[0]).toEqual([expect.any(Function)]);
      expect({ admission: dispatch.mock.results[0], executorCalls: start.mock.calls.length }, "the peer emergency must refuse the leased queued start")
        .toEqual({ admission: { type: "throw", value: expect.objectContaining(refused) }, executorCalls: 0 });
      expect((await index.get(run.runId))?.status).toBe("queued");
      expect(await events.count(run.runId)).toBe(0);
    });
  });

  it("keeps an unpublished local emergency when a resume names a peer's plain stop on the row", async () => {
    const f = await fixture();
    await missStopCAS(f, true);
    const row = await f.ledger.readDeploymentControl(runtime.deploymentId);
    // The GET reports the local emergency alongside the peer's plain row version.
    expect(await f.ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: row!.version,
      mode: "stopped", actor: "peer" })).toEqual({ written: true, version: row!.version + 1 });
    const seen = await f.stop.readState();
    expect(seen).toMatchObject({ stopped: { ...operator, cancelInFlight: true }, version: row!.version + 1 });
    await f.stop.resume({ by: resumeActor, version: seen.version! });
    expect(await f.ledger.readDeploymentControl(runtime.deploymentId)).toMatchObject({ mode: "running", version: row!.version + 2 });
    // The resume named the peer's stop: this server's own emergency holds for a resume that names it.
    expect(f.stop.state()).toMatchObject({ stopped: { ...operator, cancelInFlight: true } });
    await expect(f.stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
    await f.stop.resume({ by: resumeActor });
    expect(f.stop.state()).toEqual({ stopped: null });
    await expect(f.stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
  });
});
