// Two dispatcher processes over one shared queue log (as SQLite or PostgreSQL give them), each with its own
// society scheduler and process kernel. A lease is minted before it is recorded; when a process loses the append
// to another process, nothing it did for the lost pick may outlive it: its society holds no assignment for the
// item, and its orphan sweep never revokes the winner's live lease as stale.

import { describe, expect, it } from "vitest";

import { WorkQueueError, createWorkQueue, type WorkQueueEvent, type WorkQueueEventStore } from "./harness-os/process-queue/index.js";
import { createAgentProcessKernel } from "./harness-os/process/index.js";
import { createSocietyScheduler } from "./harness-os/society/index.js";
import { createSocietyDispatch, type SocietyDispatchGrant } from "./harness-os/runtime/society-dispatch.js";

const SOCIETY_ID = "soc-race";
const T0 = 1_000;

/** One shared append-only log; a handle's `beforeAppend` runs before each of its appends (another process's turn). */
function sharedLog() {
  const log: WorkQueueEvent[] = [];
  const handle = (beforeAppend?: (event: WorkQueueEvent) => void): WorkQueueEventStore => ({
    load: () => [...log],
    loadAfter: (seq) => log.filter((event) => event.seq > seq),
    append: (event) => {
      beforeAppend?.(event);
      if (log.some((existing) => existing.seq === event.seq)) {
        throw new WorkQueueError("append_conflict", `another writer stored seq ${event.seq}`);
      }
      log.push(event);
    }
  });
  return { log, handle };
}

/** One dispatcher process: its own queue handle, society scheduler, process kernel and one live member. */
function dispatcherProcess(name: string, memberId: string, store: WorkQueueEventStore) {
  let n = 0;
  const kernel = createAgentProcessKernel({ now: () => T0 });
  const society = createSocietyScheduler({ societyId: SOCIETY_ID });
  const queue = createWorkQueue({ eventStore: store, now: () => T0, mintItemId: () => `${name}-item-${(n += 1)}`, mintLeaseId: () => `${name}-lease-${(n += 1)}` });
  const dispatch = createSocietyDispatch({ queue, society, processes: kernel });
  kernel.spawn({ id: memberId, kind: "worker", identity: { role: "worker" } });
  kernel.start(memberId);
  society.spawn({ process: { id: memberId, kind: "worker", societyId: SOCIETY_ID } });
  society.admit(memberId);
  return { kernel, society, queue, dispatch };
}

describe("dispatch leases across processes sharing one queue log", () => {
  it("a process that loses the lease append writes nothing to its society, and its sweep leaves the winner's lease alone", () => {
    const shared = sharedLog();
    let otherProcessTurn: (() => void) | undefined;
    const a = dispatcherProcess("a", "member-a", shared.handle((event) => {
      if (event.type === "leased" && otherProcessTurn !== undefined) {
        const turn = otherProcessTurn;
        otherProcessTurn = undefined;
        turn(); // B leases x first, so A's own leased event collides on its sequence number
      }
    }));
    const b = dispatcherProcess("b", "member-b", shared.handle());
    a.dispatch.submitWork({ workItem: { id: "x", description: "work x" } }, { now: T0 });
    let won: SocietyDispatchGrant | undefined;
    otherProcessTurn = () => { won = b.dispatch.dispatchNext("worker-b", { now: T0 }); };

    expect(a.dispatch.dispatchNext("worker-a", { now: T0 })).toBeUndefined();
    expect(won?.assignment.memberId).toBe("member-b");
    expect(shared.log.filter((event) => event.type === "leased").map((event) => event.leaseId)).toEqual([won!.lease.leaseId]);

    // A's sweep sees B's live lease and must not revoke it.
    expect(a.dispatch.sweepOrphanedWork({ now: T0 + 1 }).failed).toEqual([]);
    b.queue.refresh();
    expect(b.queue.list({ state: "leased" }).map((item) => item.leaseId)).toEqual([won!.lease.leaseId]);
    // Nothing A did for the lost pick outlives it: A's society never assigned x.
    expect(a.society.listAssignments({ workItemId: "x" })).toEqual([]);

    const settled = b.dispatch.completeDispatch(won!.lease.leaseId, { result: "completed" }, { now: T0 + 2 });
    expect(settled.item.state).toBe("done");
    expect(settled.assignment?.memberId).toBe("member-b");
  });

  it("an episode one process left open after a failed lease does not make another process's later lease stale", () => {
    const shared = sharedLog();
    const a = dispatcherProcess("a", "member-a", shared.handle());
    const b = dispatcherProcess("b", "member-b", shared.handle());
    a.dispatch.submitWork({ workItem: { id: "x", description: "work x" } }, { now: T0 });
    const first = a.dispatch.dispatchNext("worker-a", { now: T0 })!;
    a.dispatch.completeDispatch(first.lease.leaseId, { result: "failed", error: "transient" }, { now: T0 + 1 });
    expect(a.society.listAssignments({ workItemId: "x", open: true })).toHaveLength(1); // the episode stays open on purpose

    const won = b.dispatch.dispatchNext("worker-b", { now: T0 + 2 })!;
    expect(won.assignment.memberId).toBe("member-b");
    a.queue.refresh();
    expect(a.dispatch.sweepOrphanedWork({ now: T0 + 3 }).failed).toEqual([]);
    b.queue.refresh();
    expect(b.queue.list({ state: "leased" }).map((item) => item.leaseId)).toEqual([won.lease.leaseId]);
    expect(b.dispatch.completeDispatch(won.lease.leaseId, { result: "completed" }, { now: T0 + 4 }).item.state).toBe("done");
  });
});
