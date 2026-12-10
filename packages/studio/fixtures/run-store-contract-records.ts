// The run store contract, part 5 (A7 slice b): threads and run links, `Idempotency-Key` on runs and threads, write keys, and
// the run notice queue. Two handles on one location, as two replicas on one database: what one writes the other reads,
// and a key or a notice used on both takes effect once.
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { StudioRunOwnershipLost } from "../src/runs/run-index.js";
import type { StudioRunNoticeInsert } from "../src/runs/run-store-records.js";
import { serveScopedReservation } from "../src/threads/idempotency.js";
import {
  AT, continueClaim, interruptedRun, owner, started, withHandles, workflow, type RunStoreContractFactory, type RunStoreContractOptions
} from "./run-store-contract-support.js";

const FINGERPRINT = "f".repeat(64);
const thread = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, entryId: null, name: `Thread ${id}`, metadata: { team: "a" }, model: null, createdAt: AT, updatedAt: AT, ...overrides
});
const notice = (id: string, overrides: Partial<StudioRunNoticeInsert> = {}): StudioRunNoticeInsert =>
  ({ noticeId: id, attempt: 1, kind: "end", environment: "contract", body: JSON.stringify({ event: "run.failed", id }), at: AT, ...overrides });

/** The settled outcome of a promise: its value, or the StudioProtocolError code it rejected with. */
async function outcome<T>(promise: Promise<T>): Promise<T | { readonly code: string }> {
  try { return await promise; } catch (error) {
    if (error instanceof StudioProtocolError) return { code: error.code };
    throw error;
  }
}

export function runStoreRecordsContract(name: string, makeStore: RunStoreContractFactory, options: RunStoreContractOptions): void {
  describe(`run store contract: ${name}: threads, idempotency keys and run notices`, () => {
    it("one Idempotency-Key used on two stores at once gives exactly one run", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const begun = await Promise.all([outcome(a!.idempotency.begin("key-1", FINGERPRINT)), outcome(b!.idempotency.begin("key-1", FINGERPRINT))]);
        expect(begun.filter((result) => "kind" in result && result.kind === "new")).toHaveLength(1);
        expect(begun.filter((result) => "code" in result)).toEqual([{ code: "idempotency_in_flight" }]);
        const winner = "kind" in begun[0]! ? a! : b!, loser = winner === a ? b! : a!;
        // The winner creates the run and names it; the loser's retry then replays that run instead of creating another.
        await winner.index.queue({ id: "run-1", workflowId: "flow", createdAt: AT, workflow: started("x").workflow, input: { input: {} } });
        await winner.idempotency.attach("key-1", "run", "run-1");
        await winner.idempotency.complete("key-1", 202);
        expect(await loser.idempotency.begin("key-1", FINGERPRINT)).toEqual({ kind: "replay", resource: "run", resourceId: "run-1", status: 202 });
        expect(await winner.idempotency.begin("key-1", FINGERPRINT)).toEqual({ kind: "replay", resource: "run", resourceId: "run-1", status: 202 });
        expect(await outcome(loser.idempotency.begin("key-1", "0".repeat(64)))).toEqual({ code: "idempotency_conflict" });
        expect((await a!.index.list()).map((run) => run.id)).toEqual(["run-1"]);
        // forget frees a key whose resource went away, on either store; abandon frees a key that never created anything.
        await loser.idempotency.forget(["run-1"]);
        expect(await winner.idempotency.begin("key-1", FINGERPRINT)).toEqual({ kind: "new" });
        await winner.idempotency.abandon("key-1");
        expect(await loser.idempotency.begin("key-1", FINGERPRINT)).toEqual({ kind: "new" });
      });
    });

    it("an earlier-format key, or its batch child, blocks a serve-scoped reservation on either store", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const parent = `p.v1.${"a".repeat(64)}.${"b".repeat(64)}`;
        expect(await a!.idempotency.begin(`batch-${"0".repeat(64)}-1`, FINGERPRINT)).toEqual({ kind: "new" });
        expect(await a!.idempotency.begin(parent, FINGERPRINT)).toEqual({ kind: "new" }); // Not serve-scoped: no predecessor check.
        expect(await outcome(b!.idempotency.begin(serveScopedReservation(parent), FINGERPRINT))).toEqual({ code: "idempotency_conflict" });
        await a!.idempotency.abandon(parent);
        await a!.idempotency.abandon(`batch-${"0".repeat(64)}-1`);
        expect(await b!.idempotency.begin(serveScopedReservation(parent), FINGERPRINT)).toEqual({ kind: "new" });
      });
    });

    it("a thread created on one store is read on the other with the same cursor, links and order", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const empty = await a!.threads.changeSignature();
        expect(await b!.threads.changeSignature()).toBe(empty);
        await a!.threads.create(thread("t1", { metadata: { n: 1 }, ttl: { strategy: "delete", ttlMinutes: 60 } }));
        await b!.threads.create(thread("t2", { createdAt: "2026-11-18T00:00:01.000Z" }));
        for (const store of [a!, b!]) {
          expect((await store.threads.list()).map((row) => row.id)).toEqual(["t1", "t2"]);
          expect(await store.threads.get("t1")).toEqual(thread("t1", { metadata: { n: 1 }, ttl: { strategy: "delete", ttlMinutes: 60 } }));
        }
        await a!.threads.link({ runId: "r3", threadId: "t1", entryId: null, createdAt: AT });
        await b!.threads.link({ runId: "r1", threadId: "t1", entryId: "entry", createdAt: AT });
        await a!.threads.link({ runId: "r2", threadId: null, entryId: null, createdAt: AT });
        const cursor = await a!.threads.changeSignature();
        expect(cursor).not.toBe(empty);
        expect(await b!.threads.changeSignature()).toBe(cursor);
        for (const store of [a!, b!]) {
          expect(await store.threads.runsOf("t1")).toEqual(["r3", "r1"]); // start order, not name order
          expect((await store.threads.links()).map((link) => link.runId)).toEqual(["r3", "r1", "r2"]);
          expect(await store.threads.linkOf("r1")).toEqual({ runId: "r1", threadId: "t1", entryId: "entry", createdAt: AT });
          expect(await store.threads.linkOf("nope")).toBeUndefined();
        }
        // Updates, binding and unlinking show on the other store and move the cursor.
        expect(await a!.threads.update("t1", { name: "Renamed", ttl: null }, "2026-11-18T00:00:09.000Z")).toBe(true);
        expect(await b!.threads.update("missing", { name: "x" }, AT)).toBe(false);
        const renamed = await b!.threads.get("t1");
        expect(renamed).toMatchObject({ name: "Renamed", metadata: { n: 1 }, updatedAt: "2026-11-18T00:00:09.000Z" });
        expect(renamed).not.toHaveProperty("ttl");
        const results = await Promise.all([a!.threads.bindEntry("t2", "one"), b!.threads.bindEntry("t2", "two")]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect((await a!.threads.get("t2"))?.entryId).toBe((await b!.threads.get("t2"))?.entryId);
        await b!.threads.unlinkThread("t1");
        expect(await a!.threads.runsOf("t1")).toEqual([]);
        expect((await a!.threads.linkOf("r3"))?.threadId).toBeNull();
        expect(await a!.threads.changeSignature()).toBe(await b!.threads.changeSignature());
        expect(await a!.threads.changeSignature()).not.toBe(cursor);
      });
    });

    it("a thread id used twice is refused, and a deleted thread's id is remembered on both stores", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.threads.create(thread("dup"));
        await expect(b!.threads.create(thread("dup"))).rejects.toThrow();
        expect(await b!.threads.delete("dup")).toBe(true);
        expect(await a!.threads.delete("dup")).toBe(false);
        expect(await a!.threads.deletedId("dup")).toBe(false);
        await b!.threads.recordDeletedId("dup", AT);
        await a!.threads.recordDeletedId("dup", AT); // Twice is fine.
        expect(await a!.threads.deletedId("dup")).toBe(true);
        expect(await a!.threads.deletedId("other")).toBe(false);
      });
    });

    it("a thread deleted with its deletion time has its id remembered by the same write, on both stores", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.threads.create(thread("gone"));
        expect(await b!.threads.delete("missing", AT)).toBe(false);
        expect(await a!.threads.deletedId("missing")).toBe(false);
        expect(await b!.threads.delete("gone", AT)).toBe(true);
        expect(await a!.threads.get("gone")).toBeUndefined();
        expect(await a!.threads.deletedId("gone")).toBe(true);
      });
    });

    it("a write key replayed on the other store returns the first answer, receipt and all", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const first = await a!.writeKeys.begin("w1", FINGERPRINT);
        if (first.kind !== "new") throw new Error("expected a new write key");
        // A store with shared keys (Postgres) also numbers the holder (the fence a takeover raises); a local one does not.
        const { fence, ...named } = first.reservation;
        expect(named).toEqual({ key: "w1", fingerprint: FINGERPRINT, createdAt: expect.any(String) });
        expect(["number", "undefined"]).toContain(typeof fence);
        expect(await outcome(b!.writeKeys.begin("w1", FINGERPRINT))).toEqual({ code: "idempotency_in_flight" });
        // Only the exact reservation completes it: another fingerprint or creation time is refused and changes nothing.
        expect(await outcome(b!.writeKeys.complete({ ...first.reservation, fingerprint: "0".repeat(64) }, 200, {}, null)))
          .toEqual({ code: "idempotency_conflict" });
        expect(await outcome(b!.writeKeys.complete({ ...first.reservation, createdAt: "2000-01-01T00:00:00.000Z" }, 200, {}, null)))
          .toEqual({ code: "idempotency_conflict" });
        await b!.writeKeys.abandon({ ...first.reservation, createdAt: "2000-01-01T00:00:00.000Z" }); // Not this row: it stays.
        expect(await outcome(a!.writeKeys.begin("w1", FINGERPRINT))).toEqual({ code: "idempotency_in_flight" });
        await a!.writeKeys.complete(first.reservation, 201, { id: "created", n: [1, 2] }, "receipt-1");
        const replay = { kind: "replay", status: 201, body: { id: "created", n: [1, 2] }, receiptId: "receipt-1" };
        expect(await b!.writeKeys.begin("w1", FINGERPRINT)).toEqual(replay);
        expect(await a!.writeKeys.begin("w1", FINGERPRINT)).toEqual(replay);
        expect(await outcome(b!.writeKeys.begin("w1", "0".repeat(64)))).toEqual({ code: "idempotency_conflict" });
        // A key completes once.
        expect(await outcome(b!.writeKeys.complete(first.reservation, 200, {}, null))).toEqual({ code: "idempotency_conflict" });
        // Two stores racing one fresh key: one proceeds, the other is told it is in flight.
        const raced = await Promise.all([outcome(a!.writeKeys.begin("w2", FINGERPRINT)), outcome(b!.writeKeys.begin("w2", FINGERPRINT))]);
        expect(raced.filter((result) => "kind" in result)).toHaveLength(1);
        expect(raced.filter((result) => "code" in result)).toEqual([{ code: "idempotency_in_flight" }]);
        const winner = raced.find((result) => "kind" in result && result.kind === "new");
        if (winner === undefined || !("reservation" in winner)) throw new Error("expected one new write key");
        await a!.writeKeys.abandon(winner.reservation);
        expect(await b!.writeKeys.begin("w2", FINGERPRINT)).toEqual({ kind: "new", reservation: expect.objectContaining({ key: "w2" }) });
        // A completed key is not abandoned.
        await a!.writeKeys.abandon(first.reservation);
        expect(await b!.writeKeys.begin("w1", FINGERPRINT)).toEqual(replay);
      });
    });

    it("a notice enqueued by an owner-fenced write on one store is listed once on the other", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.index.start(started("n1"), owner("a1"));
        expect(await a!.notices.enqueue("n1", owner("a1"), notice("notice-1"))).toBe("notice-1");
        // The same run, attempt and kind from the other store (or again) queues nothing more.
        expect(await b!.notices.enqueue("n1", owner("a1"), notice("notice-2"))).toBeUndefined();
        expect(await a!.notices.enqueue("n1", owner("a1"), notice("notice-3"))).toBeUndefined();
        // A wait and an end of one attempt are separate notices; a wait lists before its end. Raced, the wait is queued once.
        const raced = await Promise.all([a!, b!, a!, b!].map((store, index) => store.notices.enqueue("n1", owner("a1"), notice(`race-${String(index)}`, { kind: "wait" }))));
        expect(raced.filter((id) => id !== undefined)).toHaveLength(1);
        for (const store of [a!, b!]) {
          const listed = await store.notices.forRun("n1");
          expect(listed.map((row) => [row.attempt, row.kind])).toEqual([[1, "wait"], [1, "end"]]);
          expect(listed[1]).toEqual({
            noticeId: "notice-1", runId: "n1", attempt: 1, kind: "end", environment: "contract", body: notice("notice-1").body, state: "pending",
            tries: 0, nextTryAt: AT, lastStatus: null, lastCode: null, eventId: null, webhookStatus: null, createdAt: AT, settledAt: null
          });
          expect((await store.notices.get("notice-1"))?.runId).toBe("n1");
          expect(await store.notices.get("notice-2")).toBeUndefined();
        }
      });
    });

    it("a stale attempt cannot enqueue a notice, and a run it never owned takes none", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await interruptedRun(a!, "stale-notice");
        expect(await b!.index.claim("stale-notice", owner("b2"), continueClaim)).toBe(true);
        await expect(a!.notices.enqueue("stale-notice", owner("a1"), notice("late"))).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        await expect(a!.notices.enqueue("no-such-run", owner("a1"), notice("orphan"))).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        expect(await a!.notices.forRun("stale-notice")).toEqual([]);
        expect(await b!.notices.get("late")).toBeUndefined();
        expect(await b!.notices.enqueue("stale-notice", owner("b2"), notice("current", { attempt: 2 }))).toBe("current");
        // A settled run has no owner: its attempt cannot enqueue either.
        await b!.index.settle("stale-notice", owner("b2"), "succeeded", { steps: [], checkpoints: [], at: AT });
        await expect(b!.notices.enqueue("stale-notice", owner("b2"), notice("after", { attempt: 2, kind: "wait" }))).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        expect((await a!.notices.forRun("stale-notice")).map((row) => row.noticeId)).toEqual(["current"]);
      });
    });

    it("a notice for an attempt other than the run's current one is refused", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        await a!.index.start(started("att"), owner("a1"));
        await expect(a!.notices.enqueue("att", owner("a1"), notice("ahead", { attempt: 2 }))).rejects.toThrow(/not its attempt 1/);
        expect(await a!.index.interrupt("att", "a1", AT)).toBe(true);
        expect(await b!.index.claim("att", owner("b2"), continueClaim)).toBe(true);
        await expect(b!.notices.enqueue("att", owner("b2"), notice("behind"))).rejects.toThrow(/not its attempt 2/);
        await expect(b!.notices.enqueue("att", owner("b2"), notice("zero", { attempt: 0 }))).rejects.toThrow(/not its attempt 2/);
        expect(await a!.notices.forRun("att")).toEqual([]);
        expect(await a!.notices.enqueue("att", owner("b2"), notice("current", { attempt: 2 }))).toBe("current");
        expect((await b!.notices.forRun("att")).map((row) => [row.noticeId, row.attempt])).toEqual([["current", 2]]);
      });
    });

    it("a settled run's notice commits with the settle, or neither does", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const done = { steps: [], checkpoints: [], at: AT };
        await a!.index.start(started("s1"), owner("a1"));
        await expect(b!.index.settle("s1", owner("b9"), "succeeded", done, notice("stale"))).rejects.toBeInstanceOf(StudioRunOwnershipLost);
        // A notice that cannot be stored undoes the settle.
        await expect(b!.index.settle("s1", owner("a1"), "succeeded", done, notice("wrong", { attempt: 2 }))).rejects.toThrow(/not its attempt 1/);
        expect((await a!.index.get("s1"))?.status).toBe("running");
        expect(await a!.notices.forRun("s1")).toEqual([]);
        // The owner's settle stores both, though nothing owns the run afterwards.
        await b!.index.settle("s1", owner("a1"), "succeeded", done, notice("end-1"));
        expect((await a!.index.get("s1"))?.status).toBe("succeeded");
        expect((await a!.notices.forRun("s1")).map((row) => row.noticeId)).toEqual(["end-1"]);
        // The unowned cancel: a queued run (attempt 0) takes its attempt-1 notice; a cancel that changes nothing takes none.
        await a!.index.queue({ id: "q1", workflowId: "flow", createdAt: AT, workflow, input: { input: {} } });
        await expect(b!.index.cancelUnowned("q1", ["queued"], AT, notice("q-wrong", { attempt: 2 }))).rejects.toThrow(/not its attempt 1/);
        expect((await a!.index.get("q1"))?.status).toBe("queued");
        expect(await a!.notices.forRun("q1")).toEqual([]);
        expect(await b!.index.cancelUnowned("q1", ["queued"], AT, notice("q-end"))).toBe(true);
        expect(await b!.index.cancelUnowned("q1", ["queued"], AT, notice("q-again", { kind: "wait" }))).toBe(false);
        expect((await a!.notices.forRun("q1")).map((row) => row.noticeId)).toEqual(["q-end"]);
      });
    });

    it("notice delivery state moves once and reads the same on both stores", async () => {
      await withHandles(makeStore, options, 2, async ([a, b]) => {
        const at = (second: number) => `2026-11-18T00:00:0${String(second)}.000Z`;
        for (const [index, id] of ["s", "r", "t", "e", "k"].entries()) {
          await a!.index.start(started(`d-${id}`), owner("a1"));
          await a!.notices.enqueue(`d-${id}`, owner("a1"), notice(`n-${id}`, { at: at(index) }));
        }
        expect(await b!.notices.pendingCount()).toBe(5);
        await b!.notices.sent("n-s", at(5), { eventId: "evt", webhookStatus: "ok" });
        await b!.notices.sent("n-s", at(6), { eventId: "again", webhookStatus: null }); // Only a pending notice is settled.
        await a!.notices.rejected("n-r", at(5), 400, "bad_request");
        await b!.notices.retryLater("n-t", at(7), 503, "unavailable");
        await a!.notices.retryLater("n-t", at(8), null, "timeout");
        for (const store of [a!, b!]) {
          expect(await store.notices.get("n-s")).toMatchObject({ state: "sent", tries: 1, lastStatus: 202, lastCode: null, eventId: "evt", webhookStatus: "ok", settledAt: at(5) });
          expect(await store.notices.get("n-r")).toMatchObject({ state: "rejected", tries: 1, lastStatus: 400, lastCode: "bad_request", settledAt: at(5) });
          expect(await store.notices.get("n-t")).toMatchObject({ state: "pending", tries: 2, nextTryAt: at(8), lastStatus: null, lastCode: "timeout", settledAt: null });
          expect(await store.notices.pendingCount()).toBe(3);
        }
        // expire: pending notices queued before the cutoff; capPending: beyond the cap the oldest go; purge: settled ones.
        expect(await a!.notices.expire(at(3), at(9))).toBe(1); // n-t (queued at :02); n-s and n-r are settled already.
        expect(await b!.notices.expire(at(3), at(9))).toBe(0);
        expect(await b!.notices.capPending(5, at(9))).toBe(0);
        expect(await b!.notices.capPending(1, at(9))).toBe(1); // n-e, the older of the two pending.
        for (const store of [a!, b!]) {
          expect(await store.notices.get("n-t")).toMatchObject({ state: "expired", lastCode: "expired", settledAt: at(9) });
          expect(await store.notices.get("n-e")).toMatchObject({ state: "expired", lastCode: "queue_cap", settledAt: at(9) });
          expect(await store.notices.pendingCount()).toBe(1);
        }
        expect(await a!.notices.purge(at(9))).toBe(2); // n-s and n-r settled at :05; the two settled at :09 stay.
        expect(await b!.notices.purge("2026-11-18T00:01:00.000Z")).toBe(2);
        expect((await a!.notices.forRun("d-k")).map((row) => row.noticeId)).toEqual(["n-k"]);
        await b!.notices.deleteForRun("d-k");
        expect(await a!.notices.forRun("d-k")).toEqual([]);
        expect(await a!.notices.pendingCount()).toBe(0);
      });
    });
  });
}
