// The run store contract, part 4: the run index's reads and unowned writes. The change signature, list order, running
// runs, queued runs, and the from-status fence of an unowned cancel.
import { describe, expect, it } from "vitest";
import type { StudioRunStore } from "../src/runs/run-store.js";
import {
  AT, checkpoint, continueClaim, owner, started, withHandles, workflow, type RunStoreContractFactory, type RunStoreContractOptions
} from "./run-store-contract-support.js";

const queued = (id: string, createdAt = AT) => ({ id, workflowId: "flow", createdAt, workflow, input: { input: {} } });

export function runStoreIndexContract(name: string, makeStore: RunStoreContractFactory, options: RunStoreContractOptions): void {
  describe(`run store contract: ${name}: index reads and unowned writes`, () => {
    it("the change signature moves on every lifecycle write, seen from either handle, and not on an attach", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const seen = [await b!.index.changeSignature()];
        const moved = async (write: (store: StudioRunStore) => Promise<unknown>) => {
          await write(a!);
          const next = await b!.index.changeSignature();
          expect(seen).not.toContain(next);
          seen.push(next);
        };
        await moved((s) => s.index.queue(queued("sig")));
        await moved((s) => s.index.start(started("sig", { startedAt: "2026-11-18T00:00:01.000Z", checkpoints: [] }), owner("a1")));
        await moved((s) => s.index.checkpoint("sig", owner("a1"), { steps: [], checkpoints: [checkpoint("c1")], at: "2026-11-18T00:00:02.000Z" }));
        await moved((s) => s.index.interrupt("sig", "a1", "2026-11-18T00:00:03.000Z"));
        await moved((s) => s.index.claim("sig", owner("a2"), { ...continueClaim, at: "2026-11-18T00:00:04.000Z" }));
        // A released claim gives back its status, owner and attempt; the row keeps the claim's update time.
        await moved((s) => s.index.release("sig", owner("a2"), "interrupted", "2026-11-18T00:00:03.000Z"));
        await moved((s) => s.index.claim("sig", owner("a3"), { ...continueClaim, at: "2026-11-18T00:00:05.000Z" }));
        // Light columns only: what an attach records (execution, core claim, breakpoints) is not a lifecycle change.
        const beforeAttach = await b!.index.changeSignature();
        await a!.index.attach("sig", owner("a3"), { executionId: "exec-2" });
        expect(await b!.index.changeSignature()).toBe(beforeAttach);
        await moved((s) => s.index.settle("sig", owner("a3"), "succeeded", { steps: [], checkpoints: [checkpoint("c1")], at: "2026-11-18T00:00:06.000Z" }));
        await moved((s) => s.index.queue(queued("sig-2")));
        await moved((s) => s.index.failQueued("sig-2", "2026-11-18T00:00:07.000Z"));
        await moved((s) => s.index.queue(queued("sig-3")));
        await moved((s) => s.index.cancelUnowned("sig-3", ["queued"], "2026-11-18T00:00:08.000Z"));
      });
    });

    it("list is newest first, then by id; running lists only running runs; attempts counts each run's attempts", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.index.start(started("old", { createdAt: "2026-11-17T00:00:00.000Z" }), owner("o1"));
        await a!.index.start(started("new-b", { createdAt: "2026-11-18T00:00:00.000Z" }), owner("b1"));
        await a!.index.start(started("new-a", { createdAt: "2026-11-18T00:00:00.000Z" }), owner("a1"));
        await a!.index.queue(queued("waits", "2026-11-16T00:00:00.000Z"));
        expect(await a!.index.interrupt("new-b", "b1", AT)).toBe(true);
        expect(await b!.index.claim("new-b", owner("b2"), continueClaim)).toBe(true);
        expect(await a!.index.interrupt("old", "o1", AT)).toBe(true);
        expect((await b!.index.list()).map((entry) => entry.id)).toEqual(["new-a", "new-b", "old", "waits"]);
        expect((await b!.index.running()).map((entry) => entry.id).sort()).toEqual(["new-a", "new-b"]);
        expect(Object.fromEntries(await a!.index.attempts())).toEqual({ "new-a": 1, "new-b": 2, old: 1, waits: 0 });
      });
    });

    it("a queued run has no owner and no attempt; failQueued fails it once, and only while it is queued", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.index.queue(queued("q"));
        const waiting = await b!.index.get("q");
        expect(waiting?.status).toBe("queued");
        expect(waiting?.owner).toBeUndefined();
        expect(waiting?.attempt).toBe(0);
        expect(await b!.index.failQueued("q", AT)).toBe(true);
        expect(await a!.index.failQueued("q", AT)).toBe(false);
        expect((await a!.index.get("q"))?.status).toBe("failed");
        // The first attempt takes a queued row over: attempt 1, and failQueued no longer applies.
        await a!.index.queue(queued("q2"));
        await b!.index.start(started("q2"), owner("q2-1"));
        expect((await a!.index.get("q2"))?.attempt).toBe(1);
        expect(await a!.index.failQueued("q2", AT)).toBe(false);
        expect((await a!.index.get("q2"))?.status).toBe("running");
      });
    });

    it("a run keeps the metadata it started with: a resume's start replaces its input, not its start metadata", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.index.start(started("m", { input: { input: {}, metadata: { user: "a" } } }), owner("m1"));
        expect((await b!.index.get("m"))?.startMetadata).toEqual({ user: "a" });
        expect(await a!.index.interrupt("m", "m1", AT)).toBe(true);
        await b!.index.start(started("m", { input: { input: {}, metadata: { user: "z" } }, startMetadata: { user: "z" } }), owner("m2"));
        expect((await a!.index.get("m"))?.startMetadata).toEqual({ user: "a" });
        // A queued run's start metadata is its input's, and its first attempt keeps it; no metadata reads back as {}.
        await a!.index.queue({ ...queued("mq"), input: { input: {}, metadata: { user: "q" } } });
        await b!.index.start(started("mq", { input: { input: {}, metadata: { user: "other" } } }), owner("mq1"));
        expect((await a!.index.get("mq"))?.startMetadata).toEqual({ user: "q" });
        await a!.index.queue(queued("none"));
        expect((await b!.index.get("none"))?.startMetadata).toEqual({});
      });
    });

    it("supersede cancels only an unowned waiting run, once", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.index.start(started("s"), owner("s1"));
        expect(await b!.index.supersede("s", AT)).toBe(false); // Owned and running: not waiting.
        await a!.index.release("s", owner("s1"), "waiting");
        expect(await b!.index.supersede("s", "2026-11-18T00:00:09.000Z")).toBe(true);
        expect(await a!.index.supersede("s", AT)).toBe(false);
        const ended = await a!.index.get("s");
        expect(ended?.status).toBe("cancelled");
        expect(ended?.updatedAt).toBe("2026-11-18T00:00:09.000Z");
        await a!.index.start(started("p"), owner("p1"));
        expect(await a!.index.interrupt("p", "p1", AT)).toBe(true);
        expect(await b!.index.supersede("p", AT)).toBe(false); // Interrupted, not waiting.
        expect((await a!.index.get("p"))?.status).toBe("interrupted");
      });
    });

    it("cancelUnowned cancels only an unowned run still in one of the given statuses", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.index.start(started("c"), owner("c1"));
        expect(await b!.index.cancelUnowned("c", ["running"], AT)).toBe(false); // Owned: the fence is the owner.
        expect(await a!.index.interrupt("c", "c1", AT)).toBe(true);
        expect(await b!.index.cancelUnowned("c", ["paused", "queued"], AT)).toBe(false); // Not in a given status.
        expect((await a!.index.get("c"))?.status).toBe("interrupted");
        expect(await b!.index.cancelUnowned("c", ["interrupted"], AT)).toBe(true);
        expect(await a!.index.cancelUnowned("c", ["interrupted"], AT)).toBe(false);
        expect((await a!.index.get("c"))?.status).toBe("cancelled");
      });
    });

    it("supersede ends only an unowned waiting run, once", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const later = "2026-11-18T00:00:01.000Z";
        await a!.index.start(started("s"), owner("s1"));
        expect(await b!.index.supersede("s", AT)).toBe(false); // Owned and running.
        await a!.index.settle("s", owner("s1"), "waiting", { steps: [], checkpoints: [checkpoint("c1")], at: AT });
        expect(await b!.index.supersede("s", later)).toBe(true);
        expect(await a!.index.supersede("s", AT)).toBe(false); // Already ended.
        const row = await a!.index.get("s");
        expect([row?.status, row?.owner, row?.updatedAt]).toEqual(["cancelled", undefined, later]);
        await a!.index.start(started("p"), owner("p1"));
        await a!.index.settle("p", owner("p1"), "paused", { steps: [], checkpoints: [checkpoint("c1")], at: AT });
        expect(await b!.index.supersede("p", AT)).toBe(false); // Waiting only.
        expect((await b!.index.get("p"))?.status).toBe("paused");
      });
    });
  });
}
