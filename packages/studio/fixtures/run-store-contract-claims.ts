// The run store contract, part 2: claims and ownership. Many races between handles on one Continue claim, a three-way
// race, every owner write of a stale attempt, and recovery racing a claim or another recovery.
import { describe, expect, it } from "vitest";
import { StudioRunOwnershipLost } from "../src/runs/run-index.js";
import type { StudioRunStore } from "../src/runs/run-store.js";
import {
  AT, checkpoint, continueClaim, interruptedRun, owner, snapshot, started, withHandles,
  type RunStoreContractFactory, type RunStoreContractOptions
} from "./run-store-contract-support.js";

const RACES = 50;

/** Claims `id` from every store at once; returns which won, after checking exactly one did and every handle agrees. */
async function raceClaim(stores: readonly StudioRunStore[], id: string, round: number): Promise<number> {
  const attempts = stores.map((_, index) => `h${index}-r${round}`);
  const results = await Promise.all(stores.map((store, index) => store.index.claim(id, owner(attempts[index]!), continueClaim)));
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = results.indexOf(true);
  for (const store of stores) {
    const entry = await store.index.get(id);
    expect(entry?.status).toBe("running");
    expect(entry?.owner?.attempt).toBe(attempts[winner]);
    expect(entry?.attempt).toBe(2);
  }
  return winner;
}

export function runStoreClaimContract(name: string, makeStore: RunStoreContractFactory, options: RunStoreContractOptions): void {
  describe(`run store contract: ${name}: claims and ownership`, () => {
    it(`two handles race one Continue claim ${RACES} times and exactly one wins each time`, async () => {
      await withHandles(makeStore, options, 2, async (stores) => {
        for (let round = 0; round < RACES; round += 1) {
          const id = `race-${round}`;
          await interruptedRun(stores[round % 2]!, id);
          // Alternate which handle asks first, so neither wins only by going first.
          await raceClaim(round % 2 === 0 ? stores : [...stores].reverse(), id, round);
        }
      });
    });

    it("three handles race one Continue claim and exactly one wins", async () => {
      await withHandles(makeStore, options, 3, async (stores) => {
        for (let round = 0; round < 10; round += 1) {
          await interruptedRun(stores[0]!, `three-${round}`);
          await raceClaim(stores, `three-${round}`, round);
          // The losers moved nothing: a second round of claims from the old checkpoint all fail.
          const again = await Promise.all(stores.map((store, index) => store.index.claim(`three-${round}`, owner(`late-${index}`), continueClaim)));
          expect(again).toEqual([false, false, false]);
        }
      });
    });

    it("every owner write of a stale attempt is refused (ownership lost, false or undefined) and changes nothing", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await interruptedRun(a!, "stale");
        expect(await b!.index.claim("stale", owner("b2"), continueClaim)).toBe(true);
        const before = await snapshot(b!, "stale");
        const stale = owner("a1");
        const progress = { steps: [], checkpoints: [checkpoint("c1"), checkpoint("c2")], at: AT };
        await expect(a!.index.release("stale", stale, "interrupted", AT)).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.index.publishRequestMetadata("stale", stale, { a2aTask: { id: "task-1" } })).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.index.attach("stale", stale, { executionId: "x" })).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.index.checkpoint("stale", stale, progress)).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.index.settle("stale", stale, "succeeded", progress)).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.events.append("stale", "a1", { kind: "stale.event" })).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        expect(await a!.index.cancelOwned("stale", "a1", AT)).toBe(false);
        expect(await a!.index.interrupt("stale", "a1", AT)).toBe(false);
        expect(await a!.index.endGone("stale", "a1", AT)).toBeUndefined();
        // A legacy owner (no managed revision runtime) has no revision attempt to end.
        expect(await a!.index.endOwnedRevision("stale", stale, AT, false)).toBeUndefined();
        expect(await a!.index.endOwnedRevision("stale", stale, AT, true)).toBeUndefined();
        expect(await snapshot(a!, "stale")).toEqual(before);
        expect((await b!.index.get("stale"))?.publishedMetadata).toBeUndefined();
      });
    });

    it("discardBreakpoints is not fenced on a legacy owner: Continue calls it before it claims, whatever attempt it names", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.index.start(started("discard", { breakpoints: { before: ["n1"], after: ["n2"] } }), owner("a1"));
        expect(await a!.index.interrupt("discard", "a1", AT)).toBe(true);
        let live = 0;
        const removed = await b!.index.discardBreakpoints("discard", owner("not-the-owner"), () => { live += 1; return { before: ["n3"] }; });
        expect([...removed].sort()).toEqual(["n1", "n2", "n3"]);
        expect(live).toBe(1);
        expect((await a!.index.get("discard"))?.breakpoints).toBeUndefined();
        // Only ids actually removed are returned: a second discard reports only what is live now.
        expect(await a!.index.discardBreakpoints("discard", owner("a1"), () => undefined)).toEqual([]);
      });
    });

    it("recovery with a stale snapshot racing a fresh Continue claim: exactly one takes effect, in either order", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        for (const claimFirst of [true, false]) {
          const id = `recover-race-${String(claimFirst)}`;
          await interruptedRun(a!, id); // An earlier recovery already ended attempt a1; a peer still holds that snapshot.
          const claim = () => b!.index.claim(id, owner("b2"), continueClaim);
          const recover = () => a!.index.endGone(id, "a1", AT);
          const [claimed, ended] = claimFirst
            ? await Promise.all([claim(), recover()])
            : await Promise.all([recover(), claim()]).then(([end, won]) => [won, end] as const);
          expect(claimed).toBe(true);
          expect(ended).toBeUndefined();
          const entry = await a!.index.get(id);
          expect(entry?.status).toBe("running");
          expect(entry?.owner?.attempt).toBe("b2");
        }
      });
    });

    it("two recoveries of one gone attempt race and exactly one ends it", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        for (let round = 0; round < 10; round += 1) {
          const id = `double-recovery-${round}`;
          await a!.index.start(started(id), owner("gone-1"));
          const results = await Promise.all([a!.index.endGone(id, "gone-1", AT), b!.index.endGone(id, "gone-1", AT)]);
          expect(results.filter((status) => status !== undefined)).toEqual(["interrupted"]);
          expect((await b!.index.get(id))?.status).toBe("interrupted");
        }
      });
    });
  });
}
