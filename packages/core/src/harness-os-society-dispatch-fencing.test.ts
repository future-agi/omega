// Dispatch lease fencing: a lease is bound to the member and assignment it was granted for. Removing a member
// without force hands its work to another member; the old lease must not complete the replacement's assignment.
// Real file-backed queue, real society scheduler, real process kernel (as harness-os-society-dispatch.test.ts).

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { WorkQueueError, createWorkQueue, type WorkQueueEvent, type WorkQueueEventStore } from "./harness-os/process-queue/index.js";
import { createAgentProcessKernel } from "./harness-os/process/index.js";
import { createSocietyScheduler } from "./harness-os/society/index.js";
import { SocietyDispatchError, createSocietyDispatch } from "./harness-os/runtime/society-dispatch.js";

const SOCIETY_ID = "soc-fence";
const T0 = 1_000;

function rig() {
  const kernel = createAgentProcessKernel({ now: () => T0 });
  const society = createSocietyScheduler({ societyId: SOCIETY_ID });
  let leaseN = 0;
  const filePath = join(mkdtempSync(join(tmpdir(), "omega-dispatch-fence-")), "queue", "events.jsonl");
  const openQueue = (prefix: string) => createWorkQueue({ filePath, now: () => T0, mintLeaseId: () => `${prefix}-${(leaseN += 1)}` });
  const queue = openQueue("lease");
  const dispatch = createSocietyDispatch({ queue, society, processes: kernel });
  const addMember = (id: string): void => {
    kernel.spawn({ id, kind: "worker", identity: { role: "worker" } });
    kernel.start(id);
    society.spawn({ process: { id, kind: "worker", societyId: SOCIETY_ID } });
    society.admit(id);
  };
  return { kernel, society, queue, dispatch, addMember, openQueue };
}

function handedOff() {
  const r = rig();
  r.addMember("m1");
  r.dispatch.submitWork({ workItem: { id: "w1", description: "work w1" } }, { now: T0 });
  const grant = r.dispatch.dispatchNext("worker-old", { now: T0 })!;
  expect(grant.assignment.memberId).toBe("m1");
  r.addMember("m2");
  const removal = r.society.remove("m1"); // no force: w1 is handed to m2
  expect(removal.disposition).toBe("reassigned");
  return { ...r, grant };
}

describe("dispatch lease fencing", () => {
  it("a grant carries a fencing token bound to its member and assignment", () => {
    const { grant } = handedOff();
    expect(grant.fence).toMatchObject({ memberId: "m1", assignmentId: grant.assignment.id });
    expect(grant.fence.nonce).toEqual(expect.any(String));
    expect(grant.fence.nonce.length).toBeGreaterThan(0);
  });

  it("a late completeDispatch from the removed member's lease is refused with stale_lease and never applied", () => {
    const { dispatch, society, queue, grant } = handedOff();
    const replacement = society.listAssignments({ workItemId: "w1", open: true })[0]!;
    expect(replacement.memberId).toBe("m2");
    let thrown: unknown;
    try { dispatch.completeDispatch(grant.lease.leaseId, { result: "completed", evidenceRefs: ["old-evidence"] }, { now: T0 + 1 }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(SocietyDispatchError);
    expect((thrown as SocietyDispatchError).code).toBe("stale_lease");
    // The replacement's assignment is untouched and still open.
    const after = society.listAssignments({ workItemId: "w1", open: true })[0]!;
    expect(after.id).toBe(replacement.id);
    expect(after.status).not.toBe("completed");
    expect(society.listAssignments({ workItemId: "w1" }).filter((a) => a.status === "completed")).toHaveLength(0);
    // The stale lease is revoked and the refusal is recorded on the queue item; the item is not done.
    const item = queue.list({ kind: "society-work" })[0]!;
    expect(item.state).toBe("queued");
    expect(item.lastError).toContain("stale_lease");
  });

  it("the replacement member's own fresh lease completes the assignment", () => {
    const { dispatch, society, grant } = handedOff();
    expect(() => dispatch.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 1 })).toThrow(SocietyDispatchError);
    const fresh = dispatch.dispatchNext("worker-new", { now: T0 + 2 })!;
    expect(fresh.assignment.memberId).toBe("m2");
    expect(fresh.fence.assignmentId).not.toBe(grant.fence.assignmentId);
    const settled = dispatch.completeDispatch(fresh.lease.leaseId, { result: "completed", evidenceRefs: ["new-evidence"] }, { now: T0 + 3 });
    expect(settled.item.state).toBe("done");
    expect(settled.assignment?.status).toBe("completed");
    expect(settled.assignment?.memberId).toBe("m2");
    expect(society.listAssignments({ workItemId: "w1", open: true })).toHaveLength(0);
  });

  it("a deferDispatch from the stale lease is refused too", () => {
    const { dispatch, grant } = handedOff();
    expect(() => dispatch.deferDispatch(grant.lease.leaseId, "late", { now: T0 + 1 })).toThrowError(expect.objectContaining({ code: "stale_lease" }));
  });

  it("the sweep revokes a lease whose member was removed, at once", () => {
    const { dispatch, queue } = handedOff();
    const report = dispatch.sweepOrphanedWork({ now: T0 + 1 });
    expect(report.failed.map((item) => item.state)).toEqual(["queued"]);
    expect(queue.list({ kind: "society-work" })[0]!.lastError).toContain("stale_lease");
  });

  it("a lease whose member and assignment are unchanged still completes as before", () => {
    const r = rig();
    r.addMember("m1");
    r.dispatch.submitWork({ workItem: { id: "w2", description: "work w2" } }, { now: T0 });
    const grant = r.dispatch.dispatchNext("worker", { now: T0 })!;
    const settled = r.dispatch.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 1 });
    expect(settled.item.state).toBe("done");
    expect(settled.assignment?.status).toBe("completed");
  });

  it("a second dispatcher over the same queue and society refuses the removed member's late completion", () => {
    const { kernel, society, queue, grant } = handedOff();
    const second = createSocietyDispatch({ queue, society, processes: kernel });
    expect(() => second.completeDispatch(grant.lease.leaseId, { result: "completed", evidenceRefs: ["old-evidence"] }, { now: T0 + 1 }))
      .toThrowError(expect.objectContaining({ code: "stale_lease" }));
    expect(society.listAssignments({ workItemId: "w1" }).filter((a) => a.status === "completed")).toHaveLength(0);
    expect(queue.list({ kind: "society-work" })[0]!.state).toBe("queued");
  });

  it("a restarted dispatcher (a new queue opened on the same log) refuses the late completion", () => {
    const { kernel, society, openQueue, grant } = handedOff();
    const restarted = createSocietyDispatch({ queue: openQueue("again"), society, processes: kernel });
    expect(() => restarted.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 1 }))
      .toThrowError(expect.objectContaining({ code: "stale_lease" }));
    expect(society.listAssignments({ workItemId: "w1" }).filter((a) => a.status === "completed")).toHaveLength(0);
  });

  it("a second dispatcher refuses a late deferDispatch and its sweep revokes the stale lease", () => {
    const { kernel, society, queue, grant } = handedOff();
    const second = createSocietyDispatch({ queue, society, processes: kernel });
    expect(() => second.deferDispatch(grant.lease.leaseId, "late", { now: T0 + 1 })).toThrowError(expect.objectContaining({ code: "stale_lease" }));
    const again = handedOff();
    const sweeper = createSocietyDispatch({ queue: again.queue, society: again.society, processes: again.kernel });
    expect(sweeper.sweepOrphanedWork({ now: T0 + 1 }).failed.map((item) => item.state)).toEqual(["queued"]);
  });

  it("the fence is persisted on the leased item and cleared when the lease settles", () => {
    const r = rig();
    r.addMember("m1");
    r.dispatch.submitWork({ workItem: { id: "w3", description: "work w3" } }, { now: T0 });
    const grant = r.dispatch.dispatchNext("worker", { now: T0 })!;
    // A fresh pick has no open episode: the leased item carries only the nonce, and the episode the lease opened records it.
    expect(r.queue.list({ state: "leased" })[0]!.leaseFence).toEqual({ nonce: grant.fence.nonce });
    expect(grant.assignment.workItem.metadata).toEqual({ dispatchLeaseNonce: grant.fence.nonce });
    r.dispatch.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 1 });
    expect(r.queue.list({ kind: "society-work" })[0]!.leaseFence).toBeUndefined();
  });

  it("one society dispatch writes only the documented queue events: enqueued, leased, completed", () => {
    const r = rig();
    r.addMember("m1");
    r.dispatch.submitWork({ workItem: { id: "w4", description: "work w4" } }, { now: T0 });
    const grant = r.dispatch.dispatchNext("worker", { now: T0 })!;
    r.dispatch.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 1 });
    expect(r.queue.listEvents().map((event) => event.type)).toEqual(["enqueued", "leased", "completed"]);
  });

  it("the fence travels on the leased event itself and on the grant's leased item", () => {
    const r = rig();
    r.addMember("m1");
    r.dispatch.submitWork({ workItem: { id: "w5", description: "work w5" } }, { now: T0 });
    const grant = r.dispatch.dispatchNext("worker", { now: T0 })!;
    const leased = r.queue.listEvents().filter((event) => event.type === "leased");
    expect(leased).toHaveLength(1);
    expect(leased[0]!.item.leaseFence).toEqual({ nonce: grant.fence.nonce });
    expect(grant.lease.item.leaseFence).toEqual({ nonce: grant.fence.nonce });
  });

  it("a queue lease's fenceFor result is replayed from the log and cleared by the settle; a non-object is refused", () => {
    const filePath = join(mkdtempSync(join(tmpdir(), "omega-lease-fence-")), "events.jsonl");
    const queue = createWorkQueue({ filePath, now: () => T0 });
    queue.enqueue({ idempotencyKey: "k1", kind: "job", payload: {} });
    const seen: string[] = [];
    const lease = queue.lease("worker", { fenceFor: (item) => { seen.push(item.id); return { owner: "a" }; } })!;
    expect(seen).toEqual([lease.item.id]);
    expect(lease.item.leaseFence).toEqual({ owner: "a" });
    expect(createWorkQueue({ filePath, now: () => T0 }).get(lease.item.id)!.leaseFence).toEqual({ owner: "a" });
    expect(queue.listEvents().map((event) => event.type)).toEqual(["enqueued", "leased"]);
    expect(queue.complete(lease.leaseId).leaseFence).toBeUndefined();
    queue.enqueue({ idempotencyKey: "k2", kind: "job", payload: {} });
    expect(() => queue.lease("worker", { fenceFor: () => [] as never })).toThrowError(WorkQueueError);
    expect(queue.list({ state: "queued" })).toHaveLength(1);
  });

  it("a retry that reuses the open episode is fenced to it: after a handoff a second dispatcher refuses it and a restart reads the refusal", () => {
    const r = rig();
    r.addMember("m1");
    r.dispatch.submitWork({ workItem: { id: "w6", description: "work w6" } }, { now: T0 });
    const first = r.dispatch.dispatchNext("worker", { now: T0 })!;
    r.dispatch.completeDispatch(first.lease.leaseId, { result: "failed", error: "transient" }, { now: T0 + 1 });
    const retry = r.dispatch.dispatchNext("worker", { now: T0 + 2 })!;
    expect(retry.assignment.id).toBe(first.assignment.id); // the same episode, reused
    expect(retry.lease.item.leaseFence).toEqual({ nonce: retry.fence.nonce, assignmentId: first.assignment.id, memberId: "m1" });
    expect(retry.fence.nonce).not.toBe(first.fence.nonce);
    r.addMember("m2");
    expect(r.society.remove("m1").disposition).toBe("reassigned");
    const second = createSocietyDispatch({ queue: r.queue, society: r.society, processes: r.kernel });
    expect(() => second.completeDispatch(retry.lease.leaseId, { result: "completed" }, { now: T0 + 3 }))
      .toThrowError(expect.objectContaining({ code: "stale_lease" }));
    expect(r.society.listAssignments({ workItemId: "w6" }).filter((a) => a.status === "completed")).toHaveLength(0);
    // A restarted process reads the refusal from the log; the replacement member's own lease then settles the work.
    expect(r.openQueue("again").list({ kind: "society-work" })[0]!.lastError).toContain("stale_lease");
    const fresh = r.dispatch.dispatchNext("worker-new", { now: T0 + 4 })!;
    expect(fresh.assignment.memberId).toBe("m2");
    expect(r.dispatch.completeDispatch(fresh.lease.leaseId, { result: "completed" }, { now: T0 + 5 }).assignment?.memberId).toBe("m2");
  });

  it("a lease recorded with a fence but never bound to an episode (its dispatcher died first) is left to the visibility timeout", () => {
    const r = rig();
    r.addMember("m1");
    r.dispatch.submitWork({ workItem: { id: "w7", description: "work w7" } }, { now: T0 });
    const first = r.dispatch.dispatchNext("worker", { now: T0 })!;
    r.dispatch.completeDispatch(first.lease.leaseId, { result: "failed", error: "transient" }, { now: T0 + 1 });
    // A dispatcher that recorded the lease and died before its society write: a nonce, no binding anywhere.
    const orphan = r.queue.lease("worker-dead", { kind: "society-work", now: T0 + 2, fenceFor: () => ({ nonce: "never-bound" }) })!;
    expect(r.dispatch.sweepOrphanedWork({ now: T0 + 3 }).failed).toEqual([]);
    expect(r.queue.get(orphan.item.id)!.state).toBe("leased");
    const expired = r.dispatch.sweepOrphanedWork({ now: T0 + 2 + 60_000 }).expired;
    expect(expired.map((item) => item.id)).toEqual([orphan.item.id]);
    expect(r.queue.get(orphan.item.id)!.state).toBe("queued");
  });

  it("a lease whose open episode changed between the pick and the record is failed for retry, never bound", () => {
    const r = rig();
    r.addMember("m1");
    const log: WorkQueueEvent[] = [];
    let meddle = true;
    const store: WorkQueueEventStore = {
      load: () => [...log],
      append: (event) => {
        if (event.type === "leased" && meddle) {
          meddle = false;
          r.society.assign({ id: "w8", description: "work w8" }); // another writer opens an episode in between
        }
        log.push(event);
      }
    };
    const queue = createWorkQueue({ eventStore: store, now: () => T0 });
    const dispatch = createSocietyDispatch({ queue, society: r.society, processes: r.kernel });
    dispatch.submitWork({ workItem: { id: "w8", description: "work w8" } }, { now: T0 });
    expect(() => dispatch.dispatchNext("worker", { now: T0 })).toThrowError(expect.objectContaining({ code: "stale_lease" }));
    const item = queue.list({ kind: "society-work" })[0]!;
    expect(item.state).toBe("queued");
    expect(item.attempts).toBe(1);
    const retry = dispatch.dispatchNext("worker", { now: T0 + 1 })!;
    expect(retry.assignment.id).toBe(r.society.listAssignments({ workItemId: "w8", open: true })[0]!.id);
  });

  it("a queue lease's fenceFor runs again when its append collides, and only the recorded attempt's fence is kept", () => {
    const log: WorkQueueEvent[] = [];
    let otherWriter: (() => void) | undefined;
    const handle = (before?: (event: WorkQueueEvent) => void): WorkQueueEventStore => ({
      load: () => [...log],
      append: (event) => {
        before?.(event);
        if (log.some((existing) => existing.seq === event.seq)) throw new WorkQueueError("append_conflict", "taken");
        log.push(event);
      }
    });
    const a = createWorkQueue({ eventStore: handle((event) => { if (event.type === "leased" && otherWriter !== undefined) { const run = otherWriter; otherWriter = undefined; run(); } }), now: () => T0 });
    const b = createWorkQueue({ eventStore: handle(), now: () => T0 });
    a.enqueue({ idempotencyKey: "k1", kind: "job", payload: {} });
    otherWriter = () => { b.enqueue({ idempotencyKey: "k2", kind: "job", payload: {} }); };
    let calls = 0;
    const lease = a.lease("worker", { fenceFor: () => ({ attempt: (calls += 1) }) })!;
    expect(calls).toBe(2);
    expect(lease.item.leaseFence).toEqual({ attempt: 2 });
    expect(log.filter((event) => event.type === "leased").map((event) => event.item.leaseFence)).toEqual([{ attempt: 2 }]);
  });
});
