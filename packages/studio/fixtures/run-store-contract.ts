// The run store contract (A7 slice a0): what every run store behind the async seam (src/runs/run-store.ts) must do,
// whatever its backend. The SQLite store runs it today (src/runs/run-store-contract.test.ts); the Postgres store of
// slice a1 runs the same suite. Each case opens two or more handles on one store location, as server processes would.
// These are characterisation cases: they pin what the SQLite store does today, so another store must do the same.
//
// Here: one Continue claim race, a stale owner's writes, events in order, recovery of gone owners only. Then
// run-store-contract-claims.ts (repeated and three-way claim races, every stale owner write, recovery racing a claim or
// another recovery), run-store-contract-events.ts (concurrent appends, catchUp, completeUnsaved) and
// run-store-contract-index.ts (change signature, list order, running, queued runs, the unowned cancel's fence) and
// run-store-contract-leases.ts (A7 slice a1: liveness from runtime leases, for a store with lease liveness on) and
// run-store-contract-records.ts (A7 slice b: threads, idempotency and write keys, run notices).
import { describe, expect, it } from "vitest";
import { recoverInterruptedRuns, registerLiveStudioServer } from "../src/runs/interrupted-recovery.js";
import { StudioRunOwnershipLost } from "../src/runs/run-index.js";
import type { StudioRunStore } from "../src/runs/run-store.js";
import { runStoreClaimContract } from "./run-store-contract-claims.js";
import { runStoreEventContract } from "./run-store-contract-events.js";
import { runStoreIndexContract } from "./run-store-contract-index.js";
import { runStoreLeaseContract } from "./run-store-contract-leases.js";
import { runStoreRecordsContract } from "./run-store-contract-records.js";
import {
  AT, checkpoint, interruptedRun, owner, started, withHandles, type RunStoreContractFactory, type RunStoreContractOptions
} from "./run-store-contract-support.js";

export type { RunStoreContractFactory, RunStoreContractHandle, RunStoreContractOptions } from "./run-store-contract-support.js";

export function runStoreContract(name: string, makeStore: RunStoreContractFactory, options: RunStoreContractOptions): void {
  describe(`run store contract: ${name}`, () => {
    it("two handles race one Continue claim and exactly one wins", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await interruptedRun(a!, "race");
        const claim = { from: ["interrupted" as const], lastCheckpointId: "c1", at: AT };
        const results = await Promise.all([a!.index.claim("race", owner("a2"), claim), b!.index.claim("race", owner("b2"), claim)]);
        expect(results.filter(Boolean)).toHaveLength(1);
        const winner = results[0] ? "a2" : "b2";
        const seen = [await a!.index.get("race"), await b!.index.get("race")];
        for (const entry of seen) {
          expect(entry?.status).toBe("running");
          expect(entry?.owner?.attempt).toBe(winner);
          expect(entry?.attempt).toBe(2);
        }
        // The loser's claim moved nothing: claiming again from the old checkpoint fails on both handles.
        expect(await a!.index.claim("race", owner("a3"), claim)).toBe(false);
        expect(await b!.index.claim("race", owner("b3"), claim)).toBe(false);
      });
    });

    it("a stale attempt's owner write throws StudioRunOwnershipLost and changes nothing", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await interruptedRun(a!, "stale");
        expect(await b!.index.claim("stale", owner("b2"), { from: ["interrupted"], lastCheckpointId: "c1", at: AT })).toBe(true);
        const progress = { steps: [], checkpoints: [checkpoint("c1"), checkpoint("c2")], at: AT };
        await expect(a!.index.checkpoint("stale", owner("a1"), progress)).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.index.settle("stale", owner("a1"), "succeeded", progress)).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.index.attach("stale", owner("a1"), { executionId: "x" })).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.events.append("stale", "a1", { kind: "stale.event" })).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        const entry = await b!.index.get("stale");
        expect(entry?.owner?.attempt).toBe("b2");
        expect(entry?.lastCheckpointId).toBe("c1");
        expect(entry?.executionId).toBe("stale");
        expect(await b!.events.count("stale")).toBe(0);
        // The current owner's write goes through.
        await b!.index.checkpoint("stale", owner("b2"), progress);
        expect((await a!.index.get("stale"))?.lastCheckpointId).toBe("c2");
      });
    });

    it("a claimed run's events append in order and read back in order on either handle", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await interruptedRun(a!, "events");
        expect(await a!.index.claim("events", owner("a2"), { from: ["interrupted"], lastCheckpointId: "c1", at: AT })).toBe(true);
        const sent = ["one", "two", "three", "four"].map((label) => ({ kind: "workflow.event", label }));
        const seqs: number[] = [];
        for (const event of sent) seqs.push(await a!.events.append("events", "a2", event));
        expect(seqs).toEqual([1, 2, 3, 4]);
        for (const store of [a!, b!]) {
          expect(await store.events.count("events")).toBe(4);
          expect(await store.events.list("events")).toEqual(sent.map((event, index) => ({ seq: index + 1, event })));
          expect((await store.events.list("events", 2)).map((item) => item.seq)).toEqual([3, 4]);
        }
      });
    });

    it("interrupted-run recovery ends only runs whose owner is gone", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const live = `contract-live-${process.pid}`;
        const unregister = registerLiveStudioServer(live);
        try {
          await a!.index.start(started("alive"), owner("live-1", live));
          await a!.index.start(started("gone"), owner("gone-1", "contract-gone-server"));
          expect(await recoverInterruptedRuns(b!.index, () => AT)).toEqual(["gone"]);
          expect((await a!.index.get("alive"))?.status).toBe("running");
          expect((await a!.index.get("alive"))?.owner?.attempt).toBe("live-1");
          const gone = await a!.index.get("gone");
          expect(gone?.status).toBe("interrupted");
          expect(gone?.owner).toBeUndefined();
          expect(gone?.lastCheckpointId).toBe("c1");
          // Recovering again ends nothing more.
          expect(await recoverInterruptedRuns(a!.index, () => AT)).toEqual([]);
        } finally {
          unregister();
        }
      });
    });
  });
  runStoreClaimContract(name, makeStore, options);
  runStoreEventContract(name, makeStore, options);
  runStoreIndexContract(name, makeStore, options);
  runStoreLeaseContract(name, makeStore, options);
  runStoreRecordsContract(name, makeStore, options);
}
