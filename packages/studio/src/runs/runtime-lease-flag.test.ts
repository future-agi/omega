// The a1 lease-liveness flag is off by default: a dev store opened without it recovers every run exactly as before
// (the PID and local-server probe), even when the run's owner names an incarnation with a live lease row.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { incarnation, replicaOwner } from "../../fixtures/run-store-contract-leases.js";
import { AT, started } from "../../fixtures/run-store-contract-support.js";
import { setupInterruptSchema } from "../interrupts/interrupt-store.js";
import { StudioInterrupts } from "../interrupts/interrupts.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioToolApprovals } from "../tool-approvals/registry.js";
import { recoverInterruptedRuns } from "./interrupted-recovery.js";
import { studioRunSummarySync } from "./run-view.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function openStore(): Promise<StudioDevStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-lease-flag-"));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  return store;
}

describe("runtime lease liveness flag", () => {
  it("is off by default: the store has no lease seam and a live lease does not stop the PID probe", async () => {
    const store = await openStore();
    expect(store.runStore.index.leases).toBeUndefined();
    const replica = incarnation("flag-off");
    store.index.revisionOwnership.register(replica, 60_000);
    await store.runStore.index.start(started("flag-off"), replicaOwner("flag-off-1", replica));
    // Today's rule: an owner in this process whose server is not live here is gone, whatever its lease says.
    expect(await recoverInterruptedRuns(store.runStore.index, () => AT)).toEqual(["flag-off"]);
    expect((await store.runStore.index.get("flag-off"))?.status).toBe("interrupted");
  });

  it("is off by default at thread deletion's run read: a live lease does not stop the PID probe", async () => {
    const store = await openStore();
    expect(store.index.runtimeLeases).toBeUndefined();
    const replica = incarnation("flag-off-summary");
    store.index.revisionOwnership.register(replica, 60_000);
    store.index.start(started("flag-off-summary"), replicaOwner("flag-off-summary-1", replica));
    expect(studioRunSummarySync(store.index, "flag-off-summary", undefined)?.status).toBe("interrupted");
  });

  it("is off by default at withdrawOrphans: a live lease does not keep the pending tool call", async () => {
    const store = await openStore();
    setupInterruptSchema(store.sqlite);
    const replica = incarnation("flag-off-orphans");
    store.index.revisionOwnership.register(replica, 60_000);
    store.index.start(started("flag-off-orphans"), replicaOwner("flag-off-orphans-1", replica));
    const interrupts = new StudioInterrupts({
      db: store.sqlite, runs: store.runs, index: store.runStore.index, clock: () => new Date(AT), link: () => ({ threadId: null, entryId: null })
    });
    const { id } = interrupts.store.upsert({
      runId: "flag-off-orphans", workflowId: "flow", kind: "tool", nodeId: "agent", label: "write_file", key: "call-1", checkpointId: "c1",
      reason: "destructive", input: {}, answerSchema: null, breakpoint: null,
      tool: { toolName: "write_file", callId: "call-1", inputSchema: null, tag: null, risk: "high" }, expiresAt: null, since: AT
    }, AT);
    await new StudioToolApprovals(interrupts, store.runStore.index, () => new Date(AT)).withdrawOrphans();
    expect(store.sqlite.prepare("SELECT status FROM studio_interrupts WHERE id = ?").get(id)?.status).toBe("withdrawn");
  });
});
