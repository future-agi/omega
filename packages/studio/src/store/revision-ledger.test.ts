// The SQLite revision ledger runs today's functions on the store's own connection: the same answers, the same errors, now asynchronously.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-ledger", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
async function open(): Promise<StudioDevStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-ledger-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  stores.push(store);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return store;
}

describe("SqliteRevisionLedger", () => {
  it("is the ledger of a store opened without a run store URL", async () => {
    const store = await open();
    expect(store.revisionLedger.kind).toBe("sqlite");
  });

  it("runs the ownership gates, tickets, barrier and control on the store's file", async () => {
    const { revisionLedger: ledger } = await open();
    await ledger.ownership.register(runtime(1), 60_000);
    expect(await ledger.ownership.activate(runtime(1), 0, 1)).toBe(1);
    expect(await ledger.ownership.activeRuntime("dep-ledger", 1)).toEqual(runtime(1));
    await ledger.ownership.assertCurrentAdmission(runtime(1));
    await ledger.ownership.assertAdmission(runtime(1), 1);
    await expect(ledger.ownership.assertAdmission(runtime(1), 2)).rejects.toThrow("Revision ownership lost");
    expect(await ledger.ownership.observe(runtime(1), 1)).toEqual({ currentIdentity: JSON.stringify(runtime(1)), currentAdmissionGeneration: 1 });
    await expect(ledger.ownership.observe(runtime(1), 7)).rejects.toThrow("Revision ownership lost");
    expect(await ledger.ownership.standing(runtime(1), 1)).toBe("current");
    expect(await ledger.ownership.standing(runtime(1), 2)).toBe("superseded");
    expect(await ledger.ownership.renew(runtime(1), 1, 60_000)).toBe(2);

    expect(await ledger.issueAdmissionTicket({ deploymentId: "dep-ledger", requestId: "r1", runtime: runtime(1), bodyTimeoutMs: 30_000 })).toMatchObject({ issued: true, switchGeneration: 1 });
    expect((await ledger.pendingAdmissionTickets("dep-ledger")).map((row) => row.requestId)).toEqual(["r1"]);
    expect(await ledger.closeRevisionBarrier({ deploymentId: "dep-ledger", switchId: "s1", expectedGeneration: 1, oldRuntime: runtime(1) })).toEqual({ closed: true, pendingTickets: 1 });
    expect(await ledger.completeRevisionBarrier({ deploymentId: "dep-ledger", switchId: "s1" })).toEqual({ state: "waiting", pendingTickets: 1 });
    expect(await ledger.settleAdmissionTicket({ deploymentId: "dep-ledger", requestId: "r1", accepted: true })).toBe(true);
    expect(await ledger.completeRevisionBarrier({ deploymentId: "dep-ledger", switchId: "s1" })).toEqual({ state: "ready" });
    expect(await ledger.releaseRevisionBarrier({ deploymentId: "dep-ledger", switchId: "s1" })).toBe(true);

    expect(await ledger.readDeploymentControl("dep-ledger")).toBeUndefined();
    await ledger.assertDeploymentRunning("dep-ledger");
    expect(await ledger.writeDeploymentControl({ deploymentId: "dep-ledger", runtime: runtime(1), expectedVersion: 0, mode: "stopped", actor: "operator" })).toEqual({ written: true, version: 1 });
    await expect(ledger.assertDeploymentRunning("dep-ledger")).rejects.toMatchObject({ code: "deployment_stopped" });
    expect((await ledger.readRevisionEvidence("dep-ledger")).admission).toMatchObject({ generation: 1 });
  });

  it("rejects, rather than throws, a refusal the synchronous function throws", async () => {
    const { revisionLedger: ledger } = await open();
    await expect(ledger.issueAdmissionTicket({ deploymentId: "dep-ledger", requestId: "r1", runtime: runtime(1), bodyTimeoutMs: 30_000 })).rejects.toThrow("Revision ownership lost");
    await expect(ledger.ownership.assertCurrentAdmission(runtime(1))).rejects.toThrow("Revision ownership lost");
  });

  it("reports the Core port of its file", async () => {
    const { revisionLedger: ledger } = await open();
    expect(await ledger.revisionCorePort().capability()).toMatchObject({ present: true, store: { kind: "sqlite" } });
  });
});
