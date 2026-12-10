// fi-sec P3s on the shared-row deployment stop. The stop controller is bound to the deployment's shared control row on a SQLite
// revision ledger; runtime "two" stands in for a peer that writes the row. The audit log is a stand-in that records appends.
// a. A resume whose compare-and-set misses (a peer wrote the row between the resume's read and its write) writes no resume receipt.
// b. A local stop that was not published (its row write failed) is kept when a peer's resume is observed.
// c. A row read at a version older than one already observed (a restored database) is logged, once per version, and refused.
// d. A reconcile pass whose ledger read hangs returns -1 (unknown) within its timeout and frees the single-flight slot.
// No server is started; no provider is called.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { bindStudioDeploymentStop, reconcileStudioStopCancellations } from "./deployment-stop-effects.js";
import { StudioDevStore } from "./store/dev-store.js";
import { readDeploymentControl, writeDeploymentControl, type DeploymentControl, type DeploymentControlMode, type DeploymentControlWrite } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "fisec-p3-deployment";
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };

interface Entry { readonly id?: string; readonly action: string }
async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-fisec-p3-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "ledger.sqlite"), runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  store.revisionOwnership.register(one, 300_000);
  expect(store.revisionOwnership.activate(one, 0, 1)).toBe(1);
  store.revisionOwnership.register(two, 300_000);
  expect(store.revisionOwnership.activate(two, 1, 1)).toBe(2);
  const appended: Entry[] = [];
  const receipts = {
    async get(id: string) { return appended.find((entry) => entry.id === id); },
    async append(entry: Entry) { appended.push(entry); return entry; },
    async list() { return { receipts: [...appended].reverse(), total: appended.length }; }
  };
  const location = path.join(dir, "server.sqlite");
  const ledger = store.revisionLedger;
  /** Opens (or reopens, as a restart does) the stop controller on its stop file and binds it to the shared row. */
  const open = async () => {
    const stop = StudioDeploymentStop.open(location, receipts as never);
    cleanups.push(() => stop.close());
    await stop.bindShared(ledger, one);
    return stop;
  };
  const row = () => readDeploymentControl(store.sqlite, DEPLOYMENT);
  /** A peer's write of the row: one compare-and-set at the version it read. */
  const peer = (mode: DeploymentControlMode, actor = "peer", reason = "peer") => {
    const expectedVersion = row()?.version ?? 0;
    expect(writeDeploymentControl(store.sqlite, { deploymentId: DEPLOYMENT, runtime: two, expectedVersion, mode, actor, reason })).toMatchObject({ written: true });
  };
  /** Replaces the row as a database restored from an older backup would: its version goes back to `version`. */
  const restore = (version: number, mode: DeploymentControlMode) => {
    store.sqlite.prepare("DELETE FROM studio_deployment_control WHERE deployment_id = ?").run(DEPLOYMENT);
    for (let step = 1; step < version; step++) peer("stopped", "restorer", "restorer");
    peer(mode, "restorer", "restorer");
    expect(row()?.version).toBe(version);
  };
  return { store, ledger, appended, receipts, open, row, peer, restore };
}
const codeOf = (body: () => unknown): string => { try { body(); return "ok"; } catch (error) { return String((error as { code?: unknown }).code ?? error); } };
const statusOf = (work: Promise<unknown>) => work.then(() => "ok", (error: unknown) => String((error as { status?: unknown }).status ?? error));

describe("fi-sec P3a: a resume whose compare-and-set misses writes no resume receipt", () => {
  it("a resume of this server's stop that loses the row to a peer's emergency stop answers 409 with no deployment.resume receipt", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "operator", reason: "maintenance" });
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementation(async (given: DeploymentControlWrite) => {
      // Between the resume's read of the row and its compare-and-set, a peer writes an emergency stop.
      if (given.mode === "running") d.peer("emergency");
      return write(given);
    });
    const answer = await statusOf(stop.resume({ by: "operator" }));
    expect({
      answer,
      resumeReceipts: d.appended.filter((entry) => entry.action === "deployment.resume").length,
      held: stop.state().stopped !== null,
      row: d.row()?.mode
    }).toEqual({ answer: "409", resumeReceipts: 0, held: true, row: "emergency" });
  });

  it("a resume of a peer's stop, at the version read, that loses the row to a newer emergency stop answers 409 with no deployment.resume receipt", async () => {
    const d = await deployment();
    const stop = await d.open();
    d.peer("stopped");
    const seen = d.row()!.version;
    await stop.readState();
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementation(async (given: DeploymentControlWrite) => {
      if (given.mode === "running") d.peer("emergency");
      return write(given);
    });
    // The version the operator's GET reported, as the resume body carries it.
    const resume = stop.resume.bind(stop) as (options: { readonly by: string; readonly version?: number }) => Promise<unknown>;
    const answer = await statusOf(resume({ by: "operator", version: seen }));
    expect({
      answer,
      resumeReceipts: d.appended.filter((entry) => entry.action === "deployment.resume").length,
      row: d.row()?.mode
    }).toEqual({ answer: "409", resumeReceipts: 0, row: "emergency" });
  });
});

describe("fi-sec P3b: an unpublished local stop is kept when a peer's resume is observed", () => {
  it("a stop whose row write failed holds after a peer stops and resumes the row", async () => {
    const d = await deployment();
    const stop = await d.open();
    vi.spyOn(d.ledger, "writeDeploymentControl").mockRejectedValue(new Error("ledger outage"));
    await expect(stop.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("ledger outage");
    vi.mocked(d.ledger.writeDeploymentControl).mockRestore();
    expect(stop.state().stopped).not.toBeNull();
    d.peer("stopped");
    d.peer("running"); // a peer's resume: of its own stop, not of this unpublished one
    await stop.readState();
    const held = stop.state().stopped !== null, refused = codeOf(() => stop.assertRunning());
    // The next stop call publishes the kept stop.
    await stop.stop({ by: "operator", reason: "maintenance" });
    expect({ held, refused, republished: d.row()?.mode }).toEqual({ held: true, refused: "deployment_stopped", republished: "stopped" });
  });

  it("an unpublished stop kept across a restart holds after a peer stops and resumes the row", async () => {
    const d = await deployment();
    const stop = await d.open();
    vi.spyOn(d.ledger, "writeDeploymentControl").mockRejectedValue(new Error("ledger outage"));
    await expect(stop.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("ledger outage");
    vi.mocked(d.ledger.writeDeploymentControl).mockRestore();
    await stop.close();
    const restarted = await d.open();
    expect(restarted.state().stopped).not.toBeNull();
    d.peer("stopped");
    d.peer("running");
    await restarted.readState();
    expect({ held: restarted.state().stopped !== null, refused: codeOf(() => restarted.assertRunning()) })
      .toEqual({ held: true, refused: "deployment_stopped" });
  });
});

describe("fi-sec P3c: a backwards row version is logged and refused", () => {
  it("a row read older than one observed is logged once per version, without the actor or reason, and the stop holds", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "operator", reason: "maintenance" });
    d.peer("emergency", "peer-actor-private", "peer-reason-private");
    d.peer("emergency", "peer-actor-private", "peer-reason-private");
    await stop.readState();
    expect(d.row()?.version).toBe(3);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    d.restore(2, "running"); // older than the version 3 already observed
    await stop.readState();
    await stop.readState();
    const once = warn.mock.calls.length;
    d.restore(1, "running"); // a second, distinct backwards version
    await stop.readState();
    expect({
      warnings: [once, warn.mock.calls.length],
      private: /peer-actor-private|peer-reason-private|restorer/.test(JSON.stringify(warn.mock.calls)),
      held: stop.state().stopped !== null,
      refused: codeOf(() => stop.assertRunning())
    }).toEqual({ warnings: [1, 2], private: false, held: true, refused: "deployment_stopped" });
  });
});

describe("fi-sec P3d: a hung reconcile pass is bounded", () => {
  it("a pass whose ledger read hangs returns -1 within the timeout and frees the single-flight slot", async () => {
    const d = await deployment();
    const stop = await d.open();
    // The parts of the server state the stop's effects read at bind and in a reconcile pass with nothing enrolled.
    const registry = { runControllers: new Map(), controllers: new Set(), onTouch: () => () => undefined, cancel: () => undefined, track: () => undefined };
    const state = {
      reads: { registry }, controls: { deploymentStop: stop, receipts: d.receipts },
      devStore: { runStore: { index: { list: async () => [], get: async () => undefined } } }, executions: new Map()
    };
    bindStudioDeploymentStop(state as never, async () => { throw new Error("nothing to cancel"); });
    let hang = true;
    const read = d.ledger.readDeploymentControl.bind(d.ledger);
    vi.spyOn(d.ledger, "readDeploymentControl").mockImplementation((deploymentId: string): Promise<DeploymentControl | undefined> =>
      hang ? new Promise<DeploymentControl | undefined>(() => undefined) : read(deploymentId));
    vi.useFakeTimers();
    const settled = (work: Promise<number>) => { let value: number | string = "pending"; work.then((result) => { value = result; }, () => { value = "rejected"; }); return () => value; };
    const first = settled(reconcileStudioStopCancellations(stop));
    await vi.advanceTimersByTimeAsync(30_000); // the pass's timeout is at most 30 s
    hang = false;
    const second = settled(reconcileStudioStopCancellations(stop));
    await vi.advanceTimersByTimeAsync(1_000);
    expect({ first: first(), second: second() }).toEqual({ first: -1, second: 0 });
  });
});
