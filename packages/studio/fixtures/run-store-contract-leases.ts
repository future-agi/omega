// The run store contract, part 5: liveness from runtime leases (A7 slice a1). A replica is a runtime incarnation with a
// lease row (store/revision-ownership.ts's studio_runtime_leases). On a store with lease liveness on (the a1 flag, or the
// Postgres store), recovery asks the lease of a legacy owner's incarnation, not its PID: a live lease is never
// interrupted, an expired or revoked one ends the run (fenced by its attempt), and an incarnation with no lease row falls
// back to today's PID and local-server probe. Managed-revision owners (owner.runtime) keep their own path; no case here
// touches it.
import { describe, expect, it } from "vitest";
import { recoverInterruptedRun, recoverInterruptedRuns, registerLiveStudioServer } from "../src/runs/interrupted-recovery.js";
import type { StudioRunOwner } from "../src/runs/run-index.js";
import type { StudioRunStore } from "../src/runs/run-store.js";
import type { StudioRuntimeLeases } from "../src/runs/runtime-leases.js";
import type { RuntimeIdentity } from "../src/store/revision-ownership.js";
import {
  AT, continueClaim, owner, started, withHandles, type RunStoreContractFactory, type RunStoreContractOptions
} from "./run-store-contract-support.js";


const MINUTE = 60_000;
const sleep = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });

/** One replica's runtime incarnation: every replica of the contract runs in this one process, so all share its PID. */
export const incarnation = (name: string): RuntimeIdentity => ({
  deploymentId: "contract-deployment", revision: 1, runtimeId: `runtime-${name}`, incarnation: `incarnation-${name}`
});

/** A legacy owner (no managed-revision runtime) served by `serving`: its PID is this process's, its server is gone here. */
export const replicaOwner = (attempt: string, serving: RuntimeIdentity, server = `server-of-${serving.runtimeId}`): StudioRunOwner =>
  ({ ...owner(attempt, server), incarnation: serving });

/** The store's lease seam; a store without one fails the case here, by name. */
function leasesOf(store: StudioRunStore): StudioRuntimeLeases {
  const leases = store.index.leases;
  expect(leases, "this store has no runtime lease seam (index.leases)").toBeDefined();
  return leases!;
}

export function runStoreLeaseContract(name: string, makeStore: RunStoreContractFactory, options: RunStoreContractOptions): void {
  describe(`run store contract: ${name}: liveness from runtime leases`, () => {
    it("same PID in different runtime incarnations cannot recover a live peer run", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const replicaA = incarnation("a"), replicaB = incarnation("b");
        // Registered through the seam when the store has one; without it the run is left to the PID probe.
        await a!.index.leases?.register(replicaA, MINUTE);
        await b!.index.leases?.register(replicaB, MINUTE);
        await a!.index.start(started("peer"), replicaOwner("peer-1", replicaA));
        // Replica B shares A's PID and does not know A's server: only A's live lease says A is alive.
        expect(await recoverInterruptedRuns(b!.index, () => AT)).toEqual([]);
        const entry = await b!.index.get("peer");
        expect(await recoverInterruptedRun(b!.index, entry!, () => AT)).toBe(false);
        const after = await a!.index.get("peer");
        expect(after?.status).toBe("running");
        expect(after?.owner?.attempt).toBe("peer-1");
      });
    });

    it("a legacy owner whose incarnation lease was expired is ended, fenced by its attempt", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const replicaA = incarnation("a"), replicaB = incarnation("b");
        const sequence = await leasesOf(a!).register(replicaA, MINUTE);
        await leasesOf(b!).register(replicaB, MINUTE);
        await a!.index.start(started("ended"), replicaOwner("ended-1", replicaA));
        const stale = await b!.index.get("ended");
        expect(await leasesOf(b!).expire(replicaA, sequence)).toBe(sequence + 1);
        expect(await leasesOf(a!).isLive(replicaA)).toBe(false);
        expect(await recoverInterruptedRuns(b!.index, () => AT)).toEqual(["ended"]);
        const ended = await a!.index.get("ended");
        expect(ended?.status).toBe("interrupted");
        expect(ended?.owner).toBeUndefined();
        expect(ended?.lastCheckpointId).toBe("c1");
        // Replica B continues the run; a recovery holding the stale snapshot of A's attempt ends nothing.
        expect(await b!.index.claim("ended", replicaOwner("ended-2", replicaB), continueClaim)).toBe(true);
        expect(await recoverInterruptedRun(a!.index, stale!, () => AT)).toBe(false);
        expect(await recoverInterruptedRuns(a!.index, () => AT)).toEqual([]);
        const continued = await a!.index.get("ended");
        expect(continued?.status).toBe("running");
        expect(continued?.owner?.attempt).toBe("ended-2");
      });
    });

    it("a lease that ran out of time cannot be renewed, and its owner's run is ended", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const replicaA = incarnation("a");
        const sequence = await leasesOf(a!).register(replicaA, 1_000);
        await a!.index.start(started("lapsed"), replicaOwner("lapsed-1", replicaA));
        expect(await recoverInterruptedRuns(b!.index, () => AT)).toEqual([]);
        await sleep(1_200);
        expect(await leasesOf(b!).isLive(replicaA)).toBe(false);
        await expect(leasesOf(a!).renew(replicaA, sequence, MINUTE)).rejects.toThrow();
        expect(await recoverInterruptedRuns(b!.index, () => AT)).toEqual(["lapsed"]);
        expect((await a!.index.get("lapsed"))?.status).toBe("interrupted");
      });
    });

    it("a renewed lease keeps its incarnation live past its first term; a stale sequence cannot renew it", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const replicaA = incarnation("a");
        const first = await leasesOf(a!).register(replicaA, 1_000);
        await a!.index.start(started("renewed"), replicaOwner("renewed-1", replicaA));
        await sleep(500);
        const second = await leasesOf(a!).renew(replicaA, first, MINUTE);
        expect(second).toBe(first + 1);
        await expect(leasesOf(b!).renew(replicaA, first, MINUTE)).rejects.toThrow();
        await sleep(700); // Past the first term's end.
        expect(await leasesOf(b!).isLive(replicaA)).toBe(true);
        expect(await recoverInterruptedRuns(b!.index, () => AT)).toEqual([]);
        expect((await b!.index.get("renewed"))?.status).toBe("running");
      });
    });

    it("an incarnation with no lease row falls back to the PID and local-server probe", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const unleased = incarnation("never-registered");
        expect(await leasesOf(a!).isLive(unleased)).toBeUndefined();
        const live = `contract-lease-live-${process.pid}`;
        const unregister = registerLiveStudioServer(live);
        try {
          await a!.index.start(started("local-live"), replicaOwner("local-live-1", unleased, live));
          await a!.index.start(started("local-gone"), replicaOwner("local-gone-1", unleased));
          expect(await recoverInterruptedRuns(b!.index, () => AT)).toEqual(["local-gone"]);
          expect((await a!.index.get("local-live"))?.status).toBe("running");
        } finally {
          unregister();
        }
      });
    });

    it("a lease written through one handle reads the same through another", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const replicaA = incarnation("a");
        const sequence = await leasesOf(a!).register(replicaA, MINUTE);
        expect(await leasesOf(b!).isLive(replicaA)).toBe(true);
        await expect(leasesOf(b!).register(replicaA, MINUTE)).rejects.toThrow(); // One row per incarnation.
        await expect(leasesOf(b!).expire(replicaA, sequence + 5)).rejects.toThrow(); // Sequenced: a stale or future sequence is refused.
        expect(await leasesOf(b!).expire(replicaA, sequence)).toBe(sequence + 1);
        expect(await leasesOf(a!).isLive(replicaA)).toBe(false);
        await expect(leasesOf(a!).renew(replicaA, sequence + 1, MINUTE)).rejects.toThrow(); // An expired lease stays expired.
      });
    });
  });
}
