import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { bindStudioDeploymentStop, reconcileStudioStopCancellations } from "./deployment-stop-effects.js";
import { StudioReceiptLog, type StudioReceiptDraft } from "./receipts/receipt-log.js";
import type { StudioServerState } from "./routes/route.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { DeploymentControlMode, StopCancellationEnrollment } from "./store/revision-control.js";
import { runtimeKey, type RuntimeIdentity } from "./store/revision-ownership.js";

const renameGate = vi.hoisted(() => ({ destination: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, renameSync: (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
    if (renameGate.destination !== undefined && to === renameGate.destination) {
      throw Object.assign(new Error("stop state rename denied"), { code: "EACCES" });
    }
    fs.renameSync(from, to);
  } };
});

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  renameGate.destination = undefined;
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const DEPLOYMENT = "stop-r3";
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "first-boot" };
const two: RuntimeIdentity = { ...one, runtimeId: "two" };
const nextBoot: RuntimeIdentity = { ...one, incarnation: "second-boot" };
const clock = () => new Date("2025-06-01T00:00:00.000Z");
const drainMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-stop-r3-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  const ledger = store.revisionLedger;
  const activate = async (runtime: RuntimeIdentity, generation: number) => {
    await ledger.ownership.register(runtime, 300_000);
    expect(await ledger.ownership.activate(runtime, generation, 1)).toBe(generation + 1);
  };
  await activate(one, 0);
  await activate(two, 1);

  const receipts: StudioReceiptDraft[] = [];
  const audit = {
    get: async (id: string) => receipts.find((entry) => entry.id === id),
    append: vi.fn(async (entry: StudioReceiptDraft) => { receipts.push(entry); return entry; })
  };
  const of = (action: StudioReceiptDraft["action"]) => receipts.filter((entry) => entry.action === action);
  const open = async (runtime: RuntimeIdentity = one, file = location, log = audit as unknown as StudioReceiptLog) => {
    const stop = StudioDeploymentStop.open(file, log, clock);
    cleanups.push(() => stop.close());
    await stop.bindShared(ledger, runtime);
    return stop;
  };
  const row = () => ledger.readDeploymentControl(DEPLOYMENT);
  const peer = async (mode: DeploymentControlMode, actor = "operator", reason = "peer stop") => {
    const expectedVersion = (await row())?.version ?? 0;
    expect(await ledger.writeDeploymentControl({ deploymentId: DEPLOYMENT, runtime: two, expectedVersion, mode, actor, reason }))
      .toEqual({ written: true, version: expectedVersion + 1 });
    return expectedVersion + 1;
  };
  return { location, store, ledger, activate, audit, of, open, row, peer };
}

describe("deployment stop recovery (SQLite)", () => {
  it("(a) a peer's persist cannot erase an owed resume receipt", async () => {
    const d = await deployment();
    const owner = await d.open(), peer = await d.open(two);
    await owner.stop({ by: "operator", reason: "maintenance" });
    d.audit.append.mockRejectedValueOnce(new Error("audit offline"));
    await owner.resume({ by: "operator" });
    const owed = d.audit.append.mock.calls.at(-1)![0];
    expect(owed).toMatchObject({ action: "deployment.resume", id: expect.any(String) });
    expect(await d.row()).toMatchObject({ mode: "running" });
    expect(d.of("deployment.resume")).toEqual([]);
    await owner.close();
    await peer.stop({ by: "peer", reason: "peer maintenance" });

    await d.activate(nextBoot, 2);
    const recovered = await d.open(nextBoot);
    await recovered.stop({ by: "operator", reason: "recovery check" });
    expect(d.of("deployment.resume").map(({ id }) => id)).toEqual([owed.id]);
  });

  it("(a) a peer's persist cannot erase the current stop's pending receipt", async () => {
    const d = await deployment();
    const owner = await d.open(), peer = await d.open(two);
    d.audit.append.mockRejectedValueOnce(new Error("audit offline"));
    await expect(owner.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("audit offline");
    const owed = d.audit.append.mock.calls.at(-1)![0];
    expect(owed).toMatchObject({ action: "deployment.stop", id: expect.any(String) });
    await owner.close();
    peer.enrollCancellation("peer-run", "peer");

    await d.activate(nextBoot, 2);
    const recovered = await d.open(nextBoot);
    const { version } = await recovered.readState();
    await recovered.resume({ by: "operator", version: version! });
    expect(d.of("deployment.stop").map(({ id }) => id)).toEqual([owed.id]);
  });

  it("(a) a peer's persist cannot erase the owner's versionless resume authority", async () => {
    const d = await deployment();
    const owner = await d.open(), peer = await d.open(two);
    await owner.stop({ by: "operator" });
    await owner.close();
    peer.enrollCancellation("peer-run", "peer");

    await d.activate(nextBoot, 2);
    const recovered = await d.open(nextBoot);
    await expect(recovered.resume({ by: "operator" })).resolves.toMatchObject({ stopped: null });
    expect(await d.row()).toMatchObject({ mode: "running" });
  });

  it("(a) independent audit log caches cannot append one reserved stop id twice", async () => {
    const d = await deployment();
    const openAudit = async () => {
      const log = await StudioReceiptLog.open(`${d.location}.audit.sqlite`, clock);
      cleanups.push(() => log.close());
      return log;
    };
    const firstLog = await openAudit(), peerLog = await openAudit();
    const append = vi.spyOn(firstLog, "append").mockRejectedValueOnce(new Error("audit offline"));
    const owner = await d.open(one, d.location, firstLog);
    await expect(owner.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("audit offline");
    const draft = append.mock.calls[0]![0], reservedId = draft.id!;
    expect(reservedId).toEqual(expect.any(String));
    // Prime both caches before binding the peer, which can retry the receipt during recovery.
    expect(await firstLog.get(reservedId)).toBeUndefined();
    expect(await peerLog.get(reservedId)).toBeUndefined();
    const peer = await d.open(two, d.location, peerLog);

    await owner.stop({ by: "operator" });
    expect((await firstLog.list()).receipts.filter(({ id }) => id === reservedId)).toHaveLength(1);
    await peerLog.append(draft, "id");
    await peer.stop({ by: "operator" });
    expect((await peerLog.list()).receipts.filter(({ id }) => id === reservedId)).toHaveLength(1);
  });

  it("(a) a restarted runtime cannot repeat a committed receipt after a lost audit ack", async () => {
    const d = await deployment();
    const openAudit = async () => {
      const log = await StudioReceiptLog.open(`${d.location}.audit.sqlite`, clock);
      cleanups.push(() => log.close());
      return log;
    };
    const firstLog = await openAudit(), restartedLog = await openAudit();
    await restartedLog.get("cache-probe");
    const append = firstLog.append.bind(firstLog);
    const lost = vi.spyOn(firstLog, "append").mockImplementationOnce(async (draft, once) => {
      await append(draft, once);
      throw new Error("audit response lost");
    });
    const owner = await d.open(one, d.location, firstLog);
    await expect(owner.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("audit response lost");
    const reservedId = lost.mock.calls[0]![0].id!;
    expect(reservedId).toEqual(expect.any(String));
    expect((await firstLog.list()).receipts.filter(({ id }) => id === reservedId)).toHaveLength(1);
    await owner.close();

    await d.activate(nextBoot, 2);
    const restarted = await d.open(nextBoot, d.location, restartedLog);
    await restarted.stop({ by: "operator" });
    expect((await restartedLog.list()).receipts.filter(({ id }) => id === reservedId)).toHaveLength(1);
  });

  it("(b) a lost write response cannot credit a same-actor peer's lift", async () => {
    const d = await deployment();
    const owner = await d.open();
    const peer = await d.open(two, `${d.location}.peer`);
    await owner.stop({ by: "operator", reason: "maintenance" });
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async (request) => {
      expect(request).toMatchObject({ runtime: one, mode: "running" });
      await peer.resume({ by: request.actor, version: request.expectedVersion });
      throw new Error("write response lost");
    }).mockImplementation(write);

    await owner.resume({ by: "operator" }).catch(() => undefined);
    expect(await d.row()).toMatchObject({ mode: "running", actor: "operator" });
    const peerReceipt = d.audit.append.mock.calls.find(([entry]) => entry.action === "deployment.resume")![0];
    await owner.stop({ by: "operator", reason: "recovery check" });
    expect(d.of("deployment.resume").map(({ id }) => id)).toEqual([peerReceipt.id]);
  });

  it("(c) a landed lift with a lost ack and failed check is audited after the next good read", async () => {
    const d = await deployment();
    const owner = await d.open();
    await owner.stop({ by: "operator", reason: "maintenance" });
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async (request) => {
      expect(await write(request)).toMatchObject({ written: true });
      vi.spyOn(d.ledger, "readDeploymentControl").mockRejectedValueOnce(new Error("confirmation read failed"));
      throw new Error("write response lost");
    });

    await owner.resume({ by: "operator" }).catch(() => undefined);
    expect(d.of("deployment.resume")).toEqual([]);
    expect(await owner.readState()).toMatchObject({ version: 2 });
    await owner.stop({ by: "operator", reason: "recovery check" });
    expect(d.of("deployment.resume")).toEqual([expect.objectContaining({ detail: expect.objectContaining({ reason: "maintenance" }) })]);
  });

  it("(b) a CAS version miss records no write evidence and owes no resume receipt", async () => {
    const d = await deployment();
    const owner = await d.open();
    await owner.stop({ by: "operator", reason: "maintenance" });
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    const missed = vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
      await d.peer("emergency", "peer", "newer stop");
      return write(request);
    });
    await expect(owner.resume({ by: "operator" })).rejects.toMatchObject({ status: 409 });
    const operationId = missed.mock.calls[0]![0].operationId;
    expect(operationId).toEqual(expect.any(String));
    expect(await d.ledger.readDeploymentControlWrite!(DEPLOYMENT, operationId!)).toBeUndefined();
    expect(d.of("deployment.resume")).toEqual([]);
    await owner.resume({ by: "operator", version: 2 });
    expect(d.of("deployment.resume")).toEqual([expect.objectContaining({ detail: expect.objectContaining({ reason: "newer stop" }) })]);
    expect(d.of("deployment.resume")[0]!.id).not.toBe(operationId);
  });

  it("(c) a restart audits the confirmed reservation after a newer stop supersedes its lift", async () => {
    const d = await deployment();
    const owner = await d.open();
    await owner.stop({ by: "operator", reason: "maintenance" });
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    const lost = vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
      expect(await write(request)).toEqual({ written: true, version: 2 });
      vi.spyOn(d.ledger, "readDeploymentControlWrite").mockRejectedValueOnce(new Error("evidence lookup failed"));
      throw new Error("write response lost");
    });
    await expect(owner.resume({ by: "operator" })).rejects.toThrow("write response lost");
    const operationId = lost.mock.calls[0]![0].operationId;
    expect(operationId).toEqual(expect.any(String));
    expect(d.of("deployment.resume")).toEqual([]);
    await owner.close();
    const newer = await d.peer("stopped", "peer", "newer stop");
    await d.activate(nextBoot, 2);
    const restarted = await d.open(nextBoot);
    expect(await restarted.readState()).toMatchObject({ version: newer, stopped: { reason: "newer stop" } });
    await restarted.stop({ by: "operator" });
    expect(d.of("deployment.resume")).toEqual([
      expect.objectContaining({ id: operationId, detail: expect.objectContaining({ reason: "maintenance" }) })
    ]);
  });

  it("(c, B2) reuses an unconfirmed reservation after restart and checks it before lifting a newer stop", async () => {
    const d = await deployment();
    const owner = await d.open();
    await owner.stop({ by: "operator", reason: "maintenance" });
    const failed = vi.spyOn(d.ledger, "writeDeploymentControl").mockRejectedValueOnce(new Error("write response lost"));
    await expect(owner.resume({ by: "operator" })).rejects.toThrow("write response lost");
    const id = failed.mock.calls[0]![0].operationId;
    expect(id).toEqual(expect.any(String));
    await owner.close();
    await d.activate(nextBoot, 2);
    const restarted = await d.open(nextBoot);
    failed.mockRejectedValueOnce(new Error("retry response lost"));
    await expect(restarted.resume({ by: "operator" })).rejects.toThrow("retry response lost");
    expect(failed.mock.calls[1]![0]).toMatchObject({ expectedVersion: 1, operationId: id });
    expect(d.of("deployment.resume")).toEqual([]);
    const newer = await d.peer("stopped", "peer", "newer stop");
    const evidence = vi.spyOn(d.ledger, "readDeploymentControlWrite").mockRejectedValue(new Error("evidence unavailable"));
    await expect(restarted.resume({ by: "operator", version: newer })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("prior resume") });
    expect(d.of("deployment.resume")).toEqual([]);
    evidence.mockRestore();
    await restarted.resume({ by: "operator", version: newer });
    expect(d.of("deployment.resume")).toEqual([
      expect.objectContaining({ detail: expect.objectContaining({ reason: "newer stop" }) })
    ]);
    expect(d.of("deployment.resume")[0]!.id).not.toBe(id);
  });

  it("(d) an expired emergency pass cannot cancel work admitted after a lift and a newer plain stop", async () => {
    const d = await deployment();
    const owner = await d.open();
    await d.peer("emergency");
    const stale = await d.row();
    const read = d.ledger.readDeploymentControl.bind(d.ledger);
    const held = gate();
    vi.spyOn(d.ledger, "readDeploymentControl").mockImplementationOnce(async () => { await held.wait; return stale; }).mockImplementation(read);

    // The control row is real; the run index and cancellation queue stand in for a worker without starting one.
    const attempt = { runId: "new-run", attemptId: "new-attempt" };
    let started = false;
    const worker = new AbortController();
    const pending: StopCancellationEnrollment[] = [];
    vi.spyOn(d.ledger.stopRuns, "runningAttempts").mockImplementation(async () => started ? [attempt] : []);
    vi.spyOn(d.ledger.stopRuns, "runningUnderOtherRuntimes").mockResolvedValue([]);
    vi.spyOn(d.ledger.stopRuns, "runState").mockResolvedValue({ status: "running", ownerRuntime: runtimeKey(one) });
    vi.spyOn(d.ledger, "pendingStopCancellations").mockImplementation(async () => [...pending]);
    vi.spyOn(d.ledger, "enrollStopCancellation").mockImplementation(async (entry) => {
      pending.push(entry);
      return { enrolled: true, receiptId: entry.receiptId, state: "pending" };
    });
    const registry = { runControllers: new Map(), onTouch: () => () => undefined };
    const cancel = vi.fn(async (id: string): Promise<StudioRunView> => {
      worker.abort();
      const at = clock().toISOString();
      return { id, workflowId: "workflow", traceId: "trace", threadId: null, entryId: null, status: "cancelled",
        createdAt: at, updatedAt: at, startedAt: at, endedAt: at, output: null, supersteps: 0, steps: [], checkpoints: [] };
    });
    const state = {
      reads: { registry }, controls: { deploymentStop: owner, receipts: d.audit },
      devStore: { runStore: { index: { get: async () => ({ status: "running" }) } } }
    };
    bindStudioDeploymentStop(state as unknown as StudioServerState, cancel);

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const expired = reconcileStudioStopCancellations(owner);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(expired).resolves.toBe(-1);
      vi.useRealTimers();
      await d.peer("running");
      await owner.withAdmission(() => { started = true; });
      const newer = await d.peer("stopped", "operator", "let active runs finish");
      expect(await owner.readState()).toMatchObject({ version: newer, stopped: { cancelInFlight: false } });
    } finally {
      held.release();
      await drainMicrotasks();
    }
    expect({ cancelled: worker.signal.aborted, enrolled: pending.map(({ runId }) => runId) }).toEqual({ cancelled: false, enrolled: [] });
    expect(owner.controlRegression()).toBeUndefined();
  });

  it("(d) a live pass re-reads control if its emergency observation is superseded during the run scan", async () => {
    const d = await deployment(), owner = await d.open();
    const registry = { runControllers: new Map(), onTouch: () => () => undefined };
    const state = { reads: { registry }, controls: { deploymentStop: owner } };
    bindStudioDeploymentStop(state as unknown as StudioServerState, async () => { throw new Error("no run to cancel"); });
    await d.peer("emergency");
    const scanning = gate(), scanned = gate();
    vi.spyOn(d.ledger.stopRuns, "runningAttempts").mockImplementationOnce(async () => {
      scanning.release();
      await scanned.wait;
      return [{ runId: "new-run", attemptId: "new-attempt" }];
    });
    const enroll = vi.spyOn(d.ledger, "enrollStopCancellation");
    const read = vi.spyOn(d.ledger, "readDeploymentControl");
    const pass = reconcileStudioStopCancellations(owner);
    try {
      await Promise.race([scanning.wait, pass.then(() => { throw new Error("pass ended before the scan"); })]);
      await d.peer("running");
      const newer = await d.peer("stopped");
      expect(await owner.readState()).toMatchObject({ version: newer, stopped: { cancelInFlight: false } });
      read.mockClear();
    } finally { scanned.release(); }
    await expect(pass).resolves.toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(enroll).not.toHaveBeenCalled();
  });

  it.each(["timeout", "close"] as const)("(d) %s during a run-state read prevents a late settlement", async (end) => {
    const d = await deployment(), owner = await d.open();
    const registry = { runControllers: new Map(), onTouch: () => () => undefined };
    const state = { reads: { registry }, controls: { deploymentStop: owner } };
    bindStudioDeploymentStop(state as unknown as StudioServerState, async () => { throw new Error("no run to cancel"); });
    await d.ledger.enrollStopCancellation({ deploymentId: DEPLOYMENT, runtime: one, runId: "ended-run", attemptId: "attempt", receiptId: "receipt" });
    const reading = gate(), held = gate();
    vi.spyOn(d.ledger.stopRuns, "runState").mockImplementationOnce(async () => {
      reading.release();
      await held.wait;
      return { status: "succeeded", ownerRuntime: runtimeKey(one) };
    });
    const settle = vi.spyOn(d.ledger, "settleStopCancellation");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pass = reconcileStudioStopCancellations(owner);
    try {
      await Promise.race([reading.wait, pass.then(() => { throw new Error("pass ended before the run-state read"); })]);
      if (end === "close") {
        const followUp = reconcileStudioStopCancellations(owner);
        await owner.close();
        await expect(followUp).resolves.toBe(-1);
      } else await vi.advanceTimersByTimeAsync(30_000);
      await expect(pass).resolves.toBe(-1);
    } finally {
      vi.useRealTimers();
      held.release();
      await drainMicrotasks();
    }
    expect(settle).not.toHaveBeenCalled();
    expect(await d.ledger.pendingStopCancellations(DEPLOYMENT)).toMatchObject([{ runId: "ended-run", attemptId: "attempt" }]);
  });

  it("(e) a backwards running row refuses admission with a version-regression reason", async () => {
    const d = await deployment();
    const owner = await d.open();
    const older = await d.peer("running");
    const current = await d.peer("running");
    expect(await owner.readState()).toMatchObject({ version: current });
    const restoreVersion = (version: number) => d.store.sqlite.prepare("UPDATE studio_deployment_control SET version = ? WHERE deployment_id = ?")
      .run(version, DEPLOYMENT);
    restoreVersion(older);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const refusal = (call: () => void) => { try { call(); } catch (error) { return error; } return undefined; };
    const regression = { code: "deployment_stopped", status: 503, message: expect.stringMatching(/backward|older|regress|stale.*version/i) };
    expect(refusal(() => owner.assertRunning())).toMatchObject(regression);
    const work = vi.fn();
    await expect(owner.withAdmission(work)).rejects.toMatchObject({ code: "deployment_stopped" });
    expect(work).not.toHaveBeenCalled();
    await expect(owner.readState()).rejects.toMatchObject(regression);
    await expect(owner.stop({ by: "operator" })).rejects.toMatchObject(regression);
    d.store.sqlite.prepare("UPDATE studio_deployment_control SET mode = 'stopped' WHERE deployment_id = ?").run(DEPLOYMENT);
    await expect(owner.resume({ by: "operator", current: true })).rejects.toMatchObject(regression);
    expect(await d.row()).toMatchObject({ version: older, mode: "stopped" });
    expect(d.audit.append).not.toHaveBeenCalled();
    d.store.sqlite.prepare("UPDATE studio_deployment_control SET mode = 'running' WHERE deployment_id = ?").run(DEPLOYMENT);
    restoreVersion(current);
    await expect(owner.withAdmission(() => "admitted")).resolves.toBe("admitted");
    await owner.withAdmission(() => {
      restoreVersion(older);
      expect(refusal(() => owner.assertRunning())).toMatchObject(regression);
      expect(owner.controlRegression()).toEqual({ version: older, highWater: current });
      restoreVersion(current);
      expect(() => owner.assertRunning()).not.toThrow();
      expect(owner.controlRegression()).toBeUndefined();
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("(f) a failed unbound state rename cannot write a resume receipt", async () => {
    const d = await deployment();
    const open = () => StudioDeploymentStop.open(d.location, d.audit as unknown as StudioReceiptLog, clock);
    const owner = open();
    cleanups.push(() => owner.close());
    await owner.stop({ by: "operator", reason: "maintenance" });
    renameGate.destination = `${d.location}.deployment-stop.json`;
    await expect(owner.resume({ by: "operator" })).rejects.toThrow("stop state rename denied");
    expect(owner.state().stopped).toMatchObject({ reason: "maintenance" });
    const beforeRetry = d.of("deployment.resume").length;
    renameGate.destination = undefined;
    await owner.close();
    const recovered = open();
    cleanups.push(() => recovered.close());
    expect(recovered.state().stopped).toMatchObject({ reason: "maintenance" });
    await recovered.resume({ by: "operator" });
    expect({ beforeRetry, afterRetry: d.of("deployment.resume").length }).toEqual({ beforeRetry: 0, afterRetry: 1 });
  });

  it.each([
    { lostAck: false, retry: "readState" }, { lostAck: true, retry: "recover" }, { lostAck: false, retry: "resume" }
  ] as const)("(f) $retry settles an unbound resume after reopen (lost acknowledgement: $lostAck)", async ({ lostAck, retry }) => {
    const d = await deployment(), auditPath = path.join(path.dirname(d.location), "unbound-audit.sqlite");
    const file = `${d.location}.deployment-stop.json`;
    const snapshot = () => JSON.parse(readFileSync(file, "utf8"));
    const log = await StudioReceiptLog.open(auditPath, clock);
    const owner = StudioDeploymentStop.open(d.location, log, clock);
    cleanups.push(() => log.close(), () => owner.close());
    const append = log.append.bind(log), fail = vi.spyOn(log, "append");
    if (!lostAck) fail.mockRejectedValueOnce(new Error("audit offline"));
    const stopping = owner.stop({ by: "stopper", reason: "maintenance" });
    if (lostAck) await stopping; else await expect(stopping).rejects.toThrow("audit offline");
    const pending = snapshot().stopReceipt;

    let atAppend: unknown;
    fail.mockImplementationOnce(async (draft, mode) => {
      atAppend = snapshot();
      if (lostAck) await append(draft, mode);
      throw new Error(lostAck ? "append acknowledgement lost" : "audit offline");
    });
    await expect(owner.resume({ by: "resumer" })).resolves.toEqual({ stopped: null });
    expect(() => owner.assertRunning()).not.toThrow();
    const owed = snapshot().owedReceipts;
    expect(owed).toEqual([
      ...(pending === undefined ? [] : [{ ...pending, action: "deployment.stop" }]),
      { id: expect.any(String), action: "deployment.resume", by: "resumer", detail: { reason: "maintenance", cancelInFlight: false } }
    ]);
    expect(atAppend).toEqual({ stopped: null, owedReceipts: owed });
    expect((await log.list()).receipts.map(({ action }) => action)).toEqual(lostAck ? ["deployment.resume", "deployment.stop"] : []);
    await owner.close();
    log.close();

    const reopenedLog = await StudioReceiptLog.open(auditPath, clock);
    const recovered = StudioDeploymentStop.open(d.location, reopenedLog, clock);
    cleanups.push(() => reopenedLog.close(), () => recovered.close());
    expect(recovered.state()).toEqual({ stopped: null });
    if (retry === "resume") await recovered.resume({ by: "another actor" });
    else await recovered[retry]();
    await vi.waitFor(() => expect(snapshot()).toEqual({ stopped: null }));
    const written = (await reopenedLog.list()).receipts;
    expect(written.map(({ action }) => action)).toEqual(["deployment.resume", "deployment.stop"]);
    expect(written[0]).toMatchObject({ id: owed.at(-1).id, actor: "resumer" });
    if (pending !== undefined) expect(written[1]!.id).toBe(pending.id);
    expect((await reopenedLog.verify()).ok).toBe(true);
  });

  it("(g) escalating an unpublished stop writes only the emergency stop receipt", async () => {
    const d = await deployment();
    const owner = await d.open();
    const miss = vi.spyOn(d.ledger, "writeDeploymentControl").mockResolvedValue({ written: false, reason: "version", version: 0 });
    await expect(owner.stop({ by: "operator", reason: "plain request" })).rejects.toMatchObject({ status: 409 });
    expect(await d.row()).toBeUndefined();
    expect(d.of("deployment.stop")).toEqual([]);
    const operationId = miss.mock.calls[0]![0].operationId;
    expect(operationId).toEqual(expect.any(String));
    await expect(owner.stop({ by: "operator", reason: "plain request" })).rejects.toMatchObject({ status: 409 });
    expect(d.of("deployment.stop")).toEqual([]);
    const writes = miss.mock.calls.map(([write]) => write.operationId);
    const republishId = writes[5];
    expect(republishId).toEqual(expect.any(String));
    expect(republishId).not.toBe(operationId);
    expect(writes).toEqual([...Array(5).fill(operationId), ...Array(5).fill(republishId)]);
    miss.mockRestore();

    await owner.stop({ by: "operator", reason: "escalation", cancelInFlight: true });
    expect(await d.row()).toMatchObject({ mode: "emergency", reason: "escalation" });
    expect(d.of("deployment.stop").map(({ detail }) => detail)).toEqual([
      expect.objectContaining({ reason: "escalation", cancelInFlight: true })
    ]);
    expect(d.of("deployment.stop")[0]!.id).toBe(operationId);
  });

  it("(g) a published stop keeps its own receipt when escalation follows a lost write response", async () => {
    const d = await deployment();
    const owner = await d.open();
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    const lost = vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
      expect(await write(request)).toEqual({ written: true, version: 1 });
      throw new Error("write response lost");
    });
    await expect(owner.stop({ by: "operator", reason: "first stop" })).rejects.toThrow("write response lost");
    const operationId = lost.mock.calls[0]![0].operationId;
    expect(operationId).toEqual(expect.any(String));
    expect(d.of("deployment.stop")).toEqual([]);
    await owner.stop({ by: "operator", reason: "escalation", cancelInFlight: true });
    expect(await d.row()).toMatchObject({ mode: "emergency", version: 2, reason: "escalation" });
    expect(d.of("deployment.stop")).toEqual([
      expect.objectContaining({ id: operationId, detail: expect.objectContaining({ reason: "first stop", cancelInFlight: false }) }),
      expect.objectContaining({ detail: expect.objectContaining({ reason: "escalation", cancelInFlight: true }) })
    ]);
    expect(d.of("deployment.stop")[1]!.id).not.toBe(operationId);
  });

  it("(h) a restart recovers a peer-stop lift whose CAS landed before its receipt append", async () => {
    const d = await deployment();
    const owner = await d.open();
    const version = await d.peer("stopped", "peer", "maintenance");
    expect(owner.state().stopped).toBeNull();
    const stopFile = `${d.location}.deployment-stop.json`;
    const sharedFile = () => existsSync(stopFile) ? readFileSync(stopFile, "utf8") : undefined;
    const before = sharedFile();
    const landed = gate(), ack = gate();
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async (request) => {
      const result = await write(request);
      landed.release();
      await ack.wait;
      return result;
    });
    const interrupted = owner.resume({ by: "operator", version }).catch(() => undefined);
    try {
      await Promise.race([landed.wait, interrupted.then(() => { throw new Error("resume finished before the CAS seam"); })]);
      expect(await d.row()).toMatchObject({ mode: "running", version: version + 1 });
      expect(sharedFile()).toBe(before);
      expect(d.of("deployment.resume")).toEqual([]);
      void owner.close(); // The old controller cannot take new work; its paused stack does not run during recovery.
      await d.activate(nextBoot, 2);
      const recovered = await d.open(nextBoot);
      await recovered.stop({ by: "operator", reason: "recovery check" });
      expect(d.of("deployment.resume")).toEqual([expect.objectContaining({ detail: expect.objectContaining({ reason: "maintenance" }) })]);
    } finally {
      ack.release();
      await interrupted;
    }
  });
});
