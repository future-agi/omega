// The run store contract, part 3: the run event log. Concurrent appends from two handles, catching a log up to a stored
// record, and completing events stored without their checkpoint, all or nothing.
import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import {
  continueClaim, interruptedRun, owner, withHandles, type RunStoreContractFactory, type RunStoreContractOptions
} from "./run-store-contract-support.js";

const eventOf = (label: string): JsonObject => ({ kind: "workflow.event", label });

export function runStoreEventContract(name: string, makeStore: RunStoreContractFactory, options: RunStoreContractOptions): void {
  describe(`run store contract: ${name}: the run event log`, () => {
    it("concurrent appends from both handles get unique, gap-free seqs and read back in seq order", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await interruptedRun(a!, "burst");
        expect(await a!.index.claim("burst", owner("a2"), continueClaim)).toBe(true);
        // The attempt's events reach the log through both handles at once (two connections of one owner).
        const sent = Array.from({ length: 40 }, (_, index) => eventOf(`e${index}`));
        const seqs = await Promise.all(sent.map((event, index) => (index % 2 === 0 ? a! : b!).events.append("burst", "a2", event)));
        expect([...seqs].sort((x, y) => x - y)).toEqual(sent.map((_, index) => index + 1));
        const bySeq = new Map(seqs.map((seq, index) => [seq, sent[index]!]));
        for (const store of [a!, b!]) {
          const logged = await store.events.list("burst");
          expect(logged.map((item) => item.seq)).toEqual(sent.map((_, index) => index + 1));
          for (const item of logged) expect(item.event).toEqual(bySeq.get(item.seq));
          expect(await store.events.count("burst")).toBe(40);
        }
      });
    });

    it("catchUp brings the log up to a stored record once, and again changes nothing", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await interruptedRun(a!, "catch-up");
        const recorded = ["one", "two", "three"].map(eventOf);
        expect(await a!.events.catchUp("catch-up", recorded.slice(0, 2))).toBe(2);
        expect(await b!.events.catchUp("catch-up", recorded)).toBe(3);
        expect(await a!.events.catchUp("catch-up", recorded)).toBe(3);
        expect(await b!.events.catchUp("catch-up", recorded.slice(0, 1))).toBe(3); // A longer log is left alone.
        expect(await a!.events.list("catch-up")).toEqual(recorded.map((event, index) => ({ seq: index + 1, event })));
      });
    });

    it("concurrent catchUps of a run with no index row yet all succeed and agree on the count", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        // A log is caught up before the index row exists when a stored record is resumed or adopted.
        for (let round = 0; round < 5; round += 1) {
          const id = `catch-up-unindexed-${round}`;
          const recorded = ["one", "two", "three"].map(eventOf);
          const counts = await Promise.all([a!, b!, a!, b!].map((store) => store.events.catchUp(id, recorded)));
          expect(counts).toEqual([3, 3, 3, 3]);
          expect(await b!.events.list(id)).toEqual(recorded.map((event, index) => ({ seq: index + 1, event })));
        }
      });
    });

    it("completeUnsaved replaces the stored events with their full form, and changes nothing when the write alongside fails", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await interruptedRun(a!, "unsaved");
        expect(await a!.index.claim("unsaved", owner("a2"), continueClaim)).toBe(true);
        for (const label of ["one", "two", "three"]) await a!.events.append("unsaved", "a2", eventOf(label));
        const full = [{ seq: 1, event: { ...eventOf("one"), full: true } }, { seq: 3, event: { ...eventOf("three"), full: true } }];
        const failure = new Error("the index write failed");
        await expect(b!.events.completeUnsaved("unsaved", full, () => { throw failure; })).rejects.toBe(failure);
        expect((await a!.events.list("unsaved")).map((item) => item.event)).toEqual(["one", "two", "three"].map(eventOf));
        let alongside = 0;
        await b!.events.completeUnsaved("unsaved", full, () => { alongside += 1; });
        expect(alongside).toBe(1);
        expect((await a!.events.list("unsaved")).map((item) => item.event)).toEqual([full[0]!.event, eventOf("two"), full[1]!.event]);
      });
    });
  });
}
