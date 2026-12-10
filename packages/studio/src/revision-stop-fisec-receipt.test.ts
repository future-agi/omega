// fi-sec 2: the deployment.stop receipt a stop still owes is not lost when a peer lifts that stop. The stop controller is bound
// to the deployment's shared control row on a SQLite revision ledger; its audit log is a stand-in that can fail, so an outage
// lands exactly where the lift is observed. Runtime "two" stands in for the peer whose resume writes the row. The property:
// a lift seen while the append fails leaves the receipt owed (in memory and in the stop file, so a restart keeps it), and a later
// successful append writes it exactly once, before any later stop's receipt. No server is started; no provider is called.
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioDevStore } from "./store/dev-store.js";
import { readDeploymentControl, writeDeploymentControl, type DeploymentControlMode } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "fisec-receipt-deployment";
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Entry { readonly id?: string; readonly action: string; readonly detail?: unknown }
/** An audit log that fails while `failing`; with `lostAcks` > 0 an append lands and then reports a failure. */
function auditLog() {
  const appended: Entry[] = [];
  const log = {
    failing: true, lostAcks: 0,
    async append(entry: Entry, once?: "id") {
      if (log.failing) throw new Error("audit outage");
      const existing = once === "id" ? appended.find(({ id }) => id === entry.id) : undefined;
      if (existing !== undefined) return existing;
      appended.push(entry);
      if (log.lostAcks > 0) { log.lostAcks -= 1; throw new Error("acknowledgement lost"); }
      return entry;
    }
  };
  return { log, appended };
}

async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-fisec-receipt-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "ledger.sqlite"), runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  store.revisionOwnership.register(one, 300_000);
  expect(store.revisionOwnership.activate(one, 0, 1)).toBe(1);
  store.revisionOwnership.register(two, 300_000);
  expect(store.revisionOwnership.activate(two, 1, 1)).toBe(2);
  const audit = auditLog();
  const location = path.join(dir, "server.sqlite");
  const stopFileText = () => {
    const runtimeFile = readdirSync(dir).find((file) => file.startsWith("server.sqlite.deployment-stop.runtime-") && file.endsWith(".json"));
    expect(runtimeFile).toBeDefined();
    return readFileSync(path.join(dir, runtimeFile!), "utf8");
  };
  /** Opens (or reopens, as a restart does) the stop controller on its stop file and binds it to the shared row. */
  const open = async () => {
    const stop = StudioDeploymentStop.open(location, audit.log as never);
    cleanups.push(() => stop.close());
    await stop.bindShared(store.revisionLedger, one);
    return stop;
  };
  /** A peer's write of the row: one compare-and-set at the version it read. */
  const peer = (mode: DeploymentControlMode) => {
    const expectedVersion = readDeploymentControl(store.sqlite, DEPLOYMENT)?.version ?? 0;
    expect(writeDeploymentControl(store.sqlite, { deploymentId: DEPLOYMENT, runtime: two, expectedVersion, mode, actor: "peer", reason: "peer" })).toMatchObject({ written: true });
  };
  /** How many deployment.stop receipts carry this id. */
  const written = (id: string) => audit.appended.filter((entry) => entry.id === id && entry.action === "deployment.stop").length;
  return { store, audit, open, peer, stopFileText, written };
}
type Deployment = Awaited<ReturnType<typeof deployment>>;

/** A read of the shared row through the controller (as the stop GET makes), then a moment for any write it starts. */
async function readThrough(stop: StudioDeploymentStop): Promise<void> {
  await stop.readState().catch(() => undefined);
  await sleep(20);
}
/** A published plain stop whose deployment.stop receipt is owed (the audit log is down); returns that receipt's id. */
async function stoppedOwing(d: Deployment): Promise<{ readonly stop: StudioDeploymentStop; readonly owed: string }> {
  const stop = await d.open();
  await expect(stop.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("audit outage");
  const saved = JSON.parse(d.stopFileText()) as { stopReceipt?: { id?: unknown } };
  expect(typeof saved.stopReceipt?.id).toBe("string");
  return { stop, owed: String(saved.stopReceipt!.id) };
}

describe("fi-sec 2: an owed deployment.stop receipt survives a peer's lift (SQLite revision ledger)", () => {
  it("a lift observed while the append fails leaves the receipt owed; a later append writes it exactly once", async () => {
    const d = await deployment();
    const { stop, owed } = await stoppedOwing(d);
    d.peer("running");
    await readThrough(stop); // observes the lift; the owed append fails
    const lifted = stop.state().stopped === null;
    const owedOnDisk = d.stopFileText().includes(owed);
    d.audit.log.failing = false;
    for (let attempt = 0; attempt < 4; attempt++) await readThrough(stop);
    expect({ lifted, owedOnDisk, written: d.written(owed) }).toEqual({ lifted: true, owedOnDisk: true, written: 1 });
  });

  it("a lift observed while the append fails keeps the receipt owed across a restart, which writes it exactly once", async () => {
    const d = await deployment();
    const { stop, owed } = await stoppedOwing(d);
    d.peer("running");
    await readThrough(stop);
    await stop.close(); // a crash with the receipt still owed
    d.audit.log.failing = false;
    const restarted = await d.open();
    await readThrough(restarted);
    await restarted.close();
    const again = await d.open();
    await readThrough(again);
    expect({ lifted: again.state().stopped === null, written: d.written(owed) }).toEqual({ lifted: true, written: 1 });
  });

  it("a lift found at bind while the append fails leaves the receipt owed; a later read writes it exactly once", async () => {
    const d = await deployment();
    const { stop, owed } = await stoppedOwing(d);
    await stop.close();
    d.peer("running"); // the peer lifts the stop while this server is down
    const restarted = await d.open(); // bind drops the lifted stop; the audit log is still down
    await sleep(20);
    const lifted = restarted.state().stopped === null;
    const owedOnDisk = d.stopFileText().includes(owed);
    d.audit.log.failing = false;
    for (let attempt = 0; attempt < 4; attempt++) await readThrough(restarted);
    await restarted.close();
    const again = await d.open();
    await readThrough(again);
    expect({ lifted, owedOnDisk, written: d.written(owed) }).toEqual({ lifted: true, owedOnDisk: true, written: 1 });
  });

  it("an owed receipt whose append landed but whose acknowledgement was lost is not written twice", async () => {
    const d = await deployment();
    const { stop, owed } = await stoppedOwing(d);
    d.audit.log.failing = false;
    d.audit.log.lostAcks = 1;
    d.peer("running");
    for (let attempt = 0; attempt < 5; attempt++) await readThrough(stop);
    expect({ lifted: stop.state().stopped === null, written: d.written(owed) }).toEqual({ lifted: true, written: 1 });
  });

  it("a later stop on the same server writes the owed receipt first, then its own", async () => {
    const d = await deployment();
    const { stop, owed } = await stoppedOwing(d);
    d.peer("running");
    await readThrough(stop);
    d.audit.log.failing = false;
    await stop.stop({ by: "operator", reason: "second" });
    const order = d.audit.appended.filter((entry) => entry.action === "deployment.stop").map((entry) => (entry.id === owed ? "owed" : "second"));
    expect(order).toEqual(["owed", "second"]);
  });
});
