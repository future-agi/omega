import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import { runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const runtime: RuntimeIdentity = { deploymentId: "round-seven-stop", runtimeId: "owner", revision: 2, incarnation: "boot-1" };
const peer: RuntimeIdentity = { ...runtime, runtimeId: "peer", revision: 1 };
const operator = { by: "stop-operator", reason: "maintenance" };
const peerOperator = { by: "peer-operator", reason: "peer maintenance" };
const resumeActor = "resume-operator";
const at = "2026-11-27T00:00:00.000Z";
const emergency = { at, ...operator, cancelInFlight: true };
const refused = { status: 503, code: "deployment_stopped" };
const cleanups: Array<() => void | Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await runRevisionStopPostgresCleanups(cleanups);
});

async function fixture() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "stop-r7-postgres-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const schema = `omega_stop_r7_${randomUUID().replaceAll("-", "")}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const ledger = await openPostgresRevisionLedger(url!, { schema });
  cleanups.push(() => ledger.close());
  await ledger.ownership.register(peer, 60_000);
  expect(await ledger.ownership.activate(peer, 0, 1)).toBe(1);
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 1, 1)).toBe(2);
  const clock = () => new Date(at);
  const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
  cleanups.push(() => log.close());
  async function open(identity = runtime) {
    const stop = StudioDeploymentStop.open(location, log, clock);
    cleanups.push(() => stop.close());
    await stop.bindShared(ledger, identity);
    return stop;
  }
  return { ledger, log, location, stop: await open(), open };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const readRow = (f: Fixture) => f.ledger.readDeploymentControl(runtime.deploymentId);

async function missStopCAS(f: Fixture, cancelInFlight: boolean) {
  const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
  const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementation(async request => {
    expect(request).toMatchObject({ mode: cancelInFlight ? "emergency" : "stopped" });
    // A real competing write makes the operator's CAS miss without publishing the stop.
    expect(await commit({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: request.expectedVersion,
      mode: "running", actor: peer.runtimeId })).toEqual({ written: true, version: request.expectedVersion + 1 });
    return commit(request);
  });
  try {
    await expect(f.stop.stop({ ...operator, cancelInFlight })).rejects.toMatchObject({ status: 409 });
    expect(write).toHaveBeenCalledTimes(5);
  } finally { write.mockRestore(); }
  expect(await readRow(f)).toMatchObject({ mode: "running", actor: peer.runtimeId });
  expect(f.stop.state()).toEqual({ stopped: { at, ...operator, cancelInFlight } });
}

async function publishPeerStop(f: Fixture, cancelInFlight: boolean) {
  const expectedVersion = (await readRow(f))!.version;
  expect(await f.ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion,
    mode: cancelInFlight ? "emergency" : "stopped", actor: peerOperator.by, reason: peerOperator.reason }))
    .toEqual({ written: true, version: expectedVersion + 1 });
  return expectedVersion + 1;
}

async function snapshot(f: Fixture) {
  const key = createHash("sha256").update(JSON.stringify([runtime.deploymentId, runtime.runtimeId])).digest("hex").slice(0, 32);
  return JSON.parse(await readFile(`${f.location}.deployment-stop.runtime-${key}.json`, "utf8")) as {
    stopIdentity?: object;
    stopReceipt?: { id: string };
  };
}

async function restart(f: Fixture) {
  await f.stop.close();
  await f.ledger.ownership.revoke(runtime, 1);
  const replacement = { ...runtime, incarnation: "boot-2" };
  await f.ledger.ownership.register(replacement, 60_000);
  expect(await f.ledger.ownership.activate(replacement, 2, 1)).toBe(3);
  return f.open(replacement);
}

describe.skipIf(!url)("round-seven shared stop (Postgres)", { timeout: 30_000 }, () => {
  it("R7-RUNNING: clears an unpublished local emergency with a running row", async () => {
    const f = await fixture();
    await missStopCAS(f, true);
    const version = (await readRow(f))!.version;
    await expect(f.stop.resume({ by: resumeActor })).resolves.toEqual({ stopped: null });
    expect(await readRow(f)).toMatchObject({ mode: "running", version: version + 1, actor: resumeActor });
    expect(f.stop.state()).toEqual({ stopped: null });
    await expect(f.stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
  });

  it("R7-OWN: clears a local emergency when the named plain row version belongs to this controller", async () => {
    const f = await fixture();
    await f.stop.stop(operator);
    const row = (await readRow(f))!;
    expect(row).toMatchObject({ mode: "stopped", actor: operator.by });

    // A failed escalation leaves the controller's own plain version on the row.
    const interrupted = new Error("interrupted escalation write");
    const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockRejectedValueOnce(interrupted);
    try {
      await expect(f.stop.stop({ ...operator, cancelInFlight: true })).rejects.toBe(interrupted);
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: row.version, mode: "emergency" }));
    } finally { write.mockRestore(); }
    expect(await readRow(f)).toEqual(row);
    expect(await snapshot(f)).toMatchObject({ ownVersion: row.version });
    expect(await snapshot(f)).not.toHaveProperty("version");
    expect(f.stop.state()).toEqual({ stopped: emergency });

    await expect(f.stop.resume({ by: resumeActor, version: row.version })).resolves.toEqual({ stopped: null });
    expect(await readRow(f)).toMatchObject({ mode: "running", version: row.version + 1, actor: resumeActor });
    expect(f.stop.state()).toEqual({ stopped: null });
    await expect(f.stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
  });

  it.each([
    { local: false, remote: false, scenario: "plain against peer plain" },
    { local: false, remote: true, scenario: "plain against peer emergency" },
    { local: true, remote: true, scenario: "emergency against peer emergency" }
  ])("R7-WEAKER-EQUAL: clears an unpublished local stop ($scenario)", async ({ local, remote }) => {
    const f = await fixture();
    await missStopCAS(f, local);
    const version = await publishPeerStop(f, remote);
    const seen = await f.stop.readState();
    expect(seen).toMatchObject({ stopped: { ...peerOperator, cancelInFlight: remote }, version });
    await expect(f.stop.resume({ by: resumeActor, version: seen.version! })).resolves.toEqual({ stopped: null });
    expect(await readRow(f)).toMatchObject({ mode: "running", version: version + 1, actor: resumeActor });
    expect(f.stop.state()).toEqual({ stopped: null });
    await expect(f.stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
  });

  it("R7-STRONGER: lifts a peer plain row but preserves the unpublished local emergency and its receipt", async () => {
    const f = await fixture();
    await missStopCAS(f, true);
    const before = await snapshot(f), stopId = before.stopReceipt!.id;
    expect(before.stopIdentity).toBeDefined();
    expect(await f.log.get(stopId)).toBeUndefined();
    const version = await publishPeerStop(f, false);
    const write = vi.spyOn(f.ledger, "writeDeploymentControl");
    const reply = await f.stop.resume({ by: resumeActor, version });
    expect(write).toHaveBeenCalledTimes(1);
    const resumeId = write.mock.calls[0]![0].operationId!;
    expect(await readRow(f)).toMatchObject({ mode: "running", version: version + 1, actor: resumeActor });
    expect(await f.ledger.readDeploymentControlWrite!(runtime.deploymentId, resumeId)).toBe(version + 1);
    expect(await f.log.get(resumeId)).toMatchObject({ action: "deployment.resume", actor: resumeActor,
      detail: { cancelInFlight: false, reason: peerOperator.reason } });
    expect(reply, "lifting the peer row must report the preserved local emergency").toMatchObject({ stopped: emergency });
    expect(f.stop.state()).toEqual({ stopped: emergency });
    await expect(f.stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
    expect(await f.log.get(stopId)).toBeUndefined();
    expect(await snapshot(f)).toMatchObject({ stopIdentity: before.stopIdentity, stopReceipt: before.stopReceipt });

    const stop = await restart(f);
    expect(await stop.readState()).toEqual({ stopped: emergency, version: version + 1 });
    expect(await snapshot(f)).toMatchObject({ stopIdentity: before.stopIdentity, stopReceipt: before.stopReceipt });
    expect(await f.log.get(stopId)).toBeUndefined();
    await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);

    await expect(stop.resume({ by: resumeActor })).resolves.toEqual({ stopped: null });
    expect(stop.state()).toEqual({ stopped: null });
    expect(await f.log.get(stopId)).toMatchObject({ action: "deployment.stop", actor: operator.by,
      detail: { cancelInFlight: true, reason: operator.reason } });
    expect(await snapshot(f)).not.toHaveProperty("stopReceipt");
    await expect(stop.withAdmission(() => "admitted")).resolves.toBe("admitted");
  });

  it.each([
    { local: true, remote: false, shown: emergency, scenario: "local emergency over peer plain" },
    { local: true, remote: true, shown: { ...peerOperator, cancelInFlight: true }, scenario: "peer emergency over local emergency" },
    { local: false, remote: false, shown: { ...peerOperator, cancelInFlight: false }, scenario: "peer plain over local plain" }
  ])("R7-GET: reports $scenario with the shared row version", async ({ local, remote, shown }) => {
    const f = await fixture();
    await missStopCAS(f, local);
    const version = await publishPeerStop(f, remote);
    expect(await f.stop.readState(), "GET must report the selected stop with the shared row version")
      .toMatchObject({ stopped: shown, version });
  });
});
