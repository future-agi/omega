// The orphan sweep acts only on leases its own society bound. Two dispatcher processes share one queue log (as SQLite
// or PostgreSQL give them), each with its own society scheduler and process kernel. When a member dies in one
// process, that process's sweep fails its own lease and leaves the other process's live lease alone, on the same
// item or another one; a lease it never bound is left to the visibility timeout.

import { describe, expect, it } from "vitest";

import { WorkQueueError, createWorkQueue, type WorkQueueEvent, type WorkQueueEventStore } from "./harness-os/process-queue/index.js";
import { createAgentProcessKernel } from "./harness-os/process/index.js";
import { createSocietyScheduler } from "./harness-os/society/index.js";
import { createSocietyDispatch } from "./harness-os/runtime/society-dispatch.js";

const SOCIETY_ID = "soc-sweep";
const T0 = 1_000;

/** One shared append-only log; every handle reads and appends the same events. */
function sharedLog() {
  const log: WorkQueueEvent[] = [];
  const handle = (): WorkQueueEventStore => ({
    load: () => [...log],
    loadAfter: (seq) => log.filter((event) => event.seq > seq),
    append: (event) => {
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

describe("society dispatch sweep: only leases this society bound", () => {
  it("a process whose own member died leaves another process's live lease on the same item alone", () => {
    const shared = sharedLog();
    const a = dispatcherProcess("a", "member-a", shared.handle());
    const b = dispatcherProcess("b", "member-b", shared.handle());
    a.dispatch.submitWork({ workItem: { id: "x", description: "work x" } }, { now: T0 });
    const first = a.dispatch.dispatchNext("worker-a", { now: T0 })!;
    a.dispatch.completeDispatch(first.lease.leaseId, { result: "failed", error: "transient" }, { now: T0 + 1 });
    expect(a.society.listAssignments({ workItemId: "x", open: true })).toHaveLength(1); // the episode stays open on purpose

    const won = b.dispatch.dispatchNext("worker-b", { now: T0 + 2 })!;
    expect(won.assignment.memberId).toBe("member-b");
    a.kernel.kill("member-a", { reason: "member died" }); // A's open episode for x now names a dead member
    a.queue.refresh();
    expect(a.dispatch.sweepOrphanedWork({ now: T0 + 3 }).failed).toEqual([]);
    b.queue.refresh();
    expect(b.queue.list({ state: "leased" }).map((item) => item.leaseId)).toEqual([won.lease.leaseId]);
    expect(b.dispatch.completeDispatch(won.lease.leaseId, { result: "completed" }, { now: T0 + 4 }).item.state).toBe("done");
  });

  it("a process whose own member died fails only its own lease, never another process's live lease on another item", () => {
    const shared = sharedLog();
    const a = dispatcherProcess("a", "member-a", shared.handle());
    const b = dispatcherProcess("b", "member-b", shared.handle());
    a.dispatch.submitWork({ workItem: { id: "x", description: "work x" } }, { now: T0 });
    const mine = a.dispatch.dispatchNext("worker-a", { now: T0 })!;
    expect(mine.assignment.memberId).toBe("member-a");

    b.society.assign({ id: "y", description: "work y" }, { memberId: "member-b" });
    b.dispatch.submitWork({ workItem: { id: "y", description: "work y" } }, { now: T0 + 1 });
    const theirs = b.dispatch.dispatchNext("worker-b", { now: T0 + 1 })!;
    expect(theirs.lease.item.processId).toBe("member-b"); // pinned at submit; A's kernel has never heard of it
    expect(theirs.assignment.memberId).toBe("member-b");

    a.kernel.kill("member-a", { reason: "member died" });
    a.queue.refresh();
    const report = a.dispatch.sweepOrphanedWork({ now: T0 + 2 });
    expect(report.failed.map((item) => item.id)).toEqual([mine.lease.item.id]);
    expect(report.failed[0]?.lastError).toContain("member-a");
    b.queue.refresh();
    expect(b.queue.list({ state: "leased" }).map((item) => item.leaseId)).toEqual([theirs.lease.leaseId]);
    expect(b.dispatch.completeDispatch(theirs.lease.leaseId, { result: "completed" }, { now: T0 + 3 }).item.state).toBe("done");
  });

  it("a lease recorded without a fence is left to the visibility timeout, even when its pinned member is dead", () => {
    const shared = sharedLog();
    const a = dispatcherProcess("a", "member-a", shared.handle());
    a.society.assign({ id: "z", description: "work z" }, { memberId: "member-a" });
    a.dispatch.submitWork({ workItem: { id: "z", description: "work z" } }, { now: T0 });
    // A lease granted without the fence hook (an older dispatcher): no binding to test, so not this society's to revoke.
    const legacy = a.queue.lease("worker-legacy", { kind: "society-work", now: T0 })!;
    expect(legacy.item.leaseFence).toBeUndefined();
    expect(legacy.item.processId).toBe("member-a");

    a.kernel.kill("member-a", { reason: "member died" });
    expect(a.dispatch.sweepOrphanedWork({ now: T0 + 1 }).failed).toEqual([]);
    expect(a.queue.get(legacy.item.id)!.state).toBe("leased");
    const expired = a.dispatch.sweepOrphanedWork({ now: T0 + 60_000 }).expired;
    expect(expired.map((item) => item.id)).toEqual([legacy.item.id]);
    expect(a.queue.get(legacy.item.id)!.state).toBe("queued");
  });
});
