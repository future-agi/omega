// Society dispatch over the durable work queue (5E.2 submission/dispatch/settlement + 5E.5 budget pressure).
//
// These tests EXECUTE the real seam end-to-end: a REAL file-backed work queue (JSONL on a temp
// dir, including a real restart via a fresh createWorkQueue on the same path), the REAL society
// scheduler (its own assign/transition state machine and ledger), and the REAL process kernel
// (recordSpend to an actual budget breach, kill for member death, parent-kill for orphans).
// Nothing on the path under test is mocked; time and id minting are injected for determinism,
// per the modules' own ports.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createWorkQueue,
  WorkQueueStaleLeaseError,
  type WorkQueue,
  type WorkQueueOptions
} from "./harness-os/process-queue/index.js";
import { createAgentProcessKernel, type AgentProcessBudget, type AgentProcessKernel } from "./harness-os/process/index.js";
import { createSocietyScheduler, SocietySchedulerError, type SocietyScheduler } from "./harness-os/society/index.js";
import {
  SOCIETY_WORK_KIND,
  SocietyDispatchError,
  createSocietyBudgetPressure,
  createSocietyDispatch,
  societyWorkIdempotencyKey,
  type SocietyDispatch,
  type SubmitSocietyWorkInput
} from "./harness-os/runtime/society-dispatch.js";
import { createHarnessOs } from "./harness-os/runtime/index.js";

// --- fixtures --------------------------------------------------------------

const SOCIETY_ID = "soc-alpha";
const T0 = 1_000;

function tempQueueFile(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-society-dispatch-")), "queue", "events.jsonl");
}

/** Deterministic id mints; a restarted queue gets a distinct prefix (replay keeps issued leases). */
function mints(prefix = ""): Pick<WorkQueueOptions, "mintItemId" | "mintLeaseId"> {
  let itemN = 0;
  let leaseN = 0;
  return {
    mintItemId: () => `${prefix}item-${(itemN += 1)}`,
    mintLeaseId: () => `${prefix}lease-${(leaseN += 1)}`
  };
}

interface Rig {
  readonly filePath: string;
  readonly queue: WorkQueue;
  readonly kernel: AgentProcessKernel;
  readonly society: SocietyScheduler;
  readonly dispatch: SocietyDispatch;
  /** Register the SAME id as a live kernel process AND an active society roster member. */
  addMember(id: string, budget?: AgentProcessBudget): void;
}

/**
 * Build the full real stack: file-backed queue + society scheduler + process kernel + the
 * dispatch seam. `kernel`/`society` can be injected to survive a queue "restart" (the queue is
 * the durable side under test; kernel/society durability is owned by their own lanes).
 */
function makeRig(
  options: {
    filePath?: string;
    mintPrefix?: string;
    pressureRetryInMs?: number;
    kernel?: AgentProcessKernel;
    society?: SocietyScheduler;
  } = {}
): Rig {
  const filePath = options.filePath ?? tempQueueFile();
  const kernel = options.kernel ?? createAgentProcessKernel({ now: () => T0 });
  const society = options.society ?? createSocietyScheduler({ societyId: SOCIETY_ID });
  const queue = createWorkQueue({
    filePath,
    now: () => T0,
    ...mints(options.mintPrefix ?? ""),
    ...(options.pressureRetryInMs !== undefined
      ? { pressureOf: createSocietyBudgetPressure({ processes: kernel, society, retryInMs: options.pressureRetryInMs }) }
      : {})
  });
  const dispatch = createSocietyDispatch({ queue, society, processes: kernel });
  return {
    filePath,
    queue,
    kernel,
    society,
    dispatch,
    addMember(id: string, budget?: AgentProcessBudget): void {
      kernel.spawn({ id, kind: "worker", identity: { role: "worker" }, ...(budget !== undefined ? { budget } : {}) });
      kernel.start(id);
      society.spawn({ process: { id, kind: "worker", societyId: SOCIETY_ID } });
      society.admit(id);
    }
  };
}

function submit(rig: Rig, id: string, extra: Partial<SubmitSocietyWorkInput> = {}, now = T0) {
  return rig.dispatch.submitWork({ workItem: { id, description: `work ${id}` }, ...extra }, { now });
}

// --- submission (5E.2) -------------------------------------------------------

describe("society dispatch: submitWork (5E.2)", () => {
  it("enqueues under society:{societyId}:{workItemId} with tenantId = societyId and maps declared priority", () => {
    const rig = makeRig();
    const result = rig.dispatch.submitWork(
      { workItem: { id: "w-1", description: "index the corpus", metadata: { priority: "high" } } },
      { now: T0 }
    );
    expect(result.deduped).toBe(false);
    expect(result.item.idempotencyKey).toBe(societyWorkIdempotencyKey(SOCIETY_ID, "w-1"));
    expect(result.item.idempotencyKey).toBe(`society:${SOCIETY_ID}:w-1`);
    expect(result.item.tenantId).toBe(SOCIETY_ID);
    expect(result.item.kind).toBe(SOCIETY_WORK_KIND);
    expect(result.item.priority).toBe("high"); // metadata.priority mapped
    expect(result.item.processId).toBeUndefined(); // not assigned yet

    // Explicit priority wins over the declared metadata priority.
    const explicit = rig.dispatch.submitWork(
      { workItem: { id: "w-2", description: "d", metadata: { priority: "low" } }, priority: "critical" },
      { now: T0 }
    );
    expect(explicit.item.priority).toBe("critical");

    // Fail-closed: an invalid declared priority is rejected BEFORE any enqueue.
    expect(() =>
      rig.dispatch.submitWork({ workItem: { id: "w-3", description: "d", metadata: { priority: "urgent" } } }, { now: T0 })
    ).toThrowError(SocietyDispatchError);
    expect(() => rig.dispatch.submitWork({ workItem: { id: "  ", description: "d" } }, { now: T0 })).toThrowError(
      SocietyDispatchError
    );
    expect(rig.queue.size()).toBe(2); // the two valid submissions only
  });

  it("a double submit of the same work item is a dedup READ: no second item, no second event", () => {
    const rig = makeRig();
    const first = submit(rig, "w-dup");
    const again = rig.dispatch.submitWork(
      { workItem: { id: "w-dup", description: "changed description, same effect" } },
      { now: T0 + 5 }
    );
    expect(again.deduped).toBe(true);
    expect(again.item).toEqual(first.item); // the EXISTING item, unchanged
    expect(rig.queue.size()).toBe(1);
    expect(rig.queue.listEvents()).toHaveLength(1); // dedup appended nothing
  });

  it("carries the assigned member's process id when the scheduler already has an open assignment", () => {
    const rig = makeRig();
    rig.addMember("proc-1");
    rig.society.assign({ id: "w-pre", description: "work w-pre" }, { memberId: "proc-1" });
    const result = submit(rig, "w-pre");
    expect(result.item.processId).toBe("proc-1");
  });
});

// --- dispatch ----------------------------------------------------------------

describe("society dispatch: dispatchNext", () => {
  it("leases the queue's pick and assigns THROUGH the society scheduler's own assign path", () => {
    const rig = makeRig();
    rig.addMember("proc-1");
    submit(rig, "w-a");

    const grant = rig.dispatch.dispatchNext("worker-1", { now: T0 })!;
    expect(grant.lease.item.state).toBe("leased");
    expect(grant.assignment.memberId).toBe("proc-1");
    expect(grant.assignment.status).toBe("in_progress"); // the lease grant IS the start of execution

    // No parallel assignment table: the grant's assignment IS the scheduler's own record.
    const open = rig.society.listAssignments({ workItemId: "w-a", open: true });
    expect(open).toHaveLength(1);
    expect(open[0]?.id).toBe(grant.assignment.id);
    // ...and the scheduler's ledger carries the assign + start audit trail.
    const actions = rig.society.getLedger().map((event) => event.scheduleAction);
    expect(actions).toContain("assign");
    expect(actions).toContain("start");
  });

  it("returns undefined when nothing is leasable", () => {
    const rig = makeRig();
    expect(rig.dispatch.dispatchNext("worker-1", { now: T0 })).toBeUndefined();
  });

  it("a resolution failure (no active member) FAILS the lease for retry and rethrows the typed error", () => {
    const rig = makeRig(); // no members at all
    const { item } = submit(rig, "w-b");
    expect(() => rig.dispatch.dispatchNext("worker-1", { now: T0 })).toThrowError(SocietySchedulerError);
    const after = rig.queue.get(item.id)!;
    expect(after.state).toBe("queued"); // the lease was not lost, the item retries
    expect(after.attempts).toBe(1);
    expect(after.lastError).toContain("SocietySchedulerError");
  });

  it("scopes queue leases to its own society so another society's higher-priority work is not failed as foreign", () => {
    const kernel = createAgentProcessKernel({ now: () => T0 });
    const queue = createWorkQueue({ filePath: tempQueueFile(), now: () => T0, ...mints() });
    const societyA = createSocietyScheduler({ societyId: SOCIETY_ID });
    const societyB = createSocietyScheduler({ societyId: "soc-beta" });
    const dispatchA = createSocietyDispatch({ queue, society: societyA, processes: kernel });
    const dispatchB = createSocietyDispatch({ queue, society: societyB, processes: kernel });

    kernel.spawn({ id: "proc-a", kind: "worker", identity: { role: "a" } });
    kernel.start("proc-a");
    societyA.spawn({ process: { id: "proc-a", kind: "worker", societyId: SOCIETY_ID } });
    societyA.admit("proc-a");

    kernel.spawn({ id: "proc-b", kind: "worker", identity: { role: "b" } });
    kernel.start("proc-b");
    societyB.spawn({ process: { id: "proc-b", kind: "worker", societyId: "soc-beta" } });
    societyB.admit("proc-b");

    const beta = dispatchB.submitWork(
      { workItem: { id: "w-beta", description: "beta priority" }, priority: "critical" },
      { now: T0 }
    );
    const alpha = dispatchA.submitWork(
      { workItem: { id: "w-alpha", description: "alpha ordinary" }, priority: "low" },
      { now: T0 + 1 }
    );

    const grantA = dispatchA.dispatchNext("worker-a", { now: T0 + 2 })!;
    expect(grantA.lease.item.id).toBe(alpha.item.id);
    expect(grantA.assignment.memberId).toBe("proc-a");
    expect(queue.get(beta.item.id)?.state).toBe("queued");
    expect(queue.get(beta.item.id)?.attempts).toBe(0);
    expect(queue.get(beta.item.id)?.lastError).toBeUndefined();

    const grantB = dispatchB.dispatchNext("worker-b", { now: T0 + 3 })!;
    expect(grantB.lease.item.id).toBe(beta.item.id);
    expect(grantB.assignment.memberId).toBe("proc-b");
  });
});

// --- settlement (two-phase) ----------------------------------------------------

describe("society dispatch: two-phase settlement", () => {
  it("complete round-trips BOTH sides: queue done, assignment completed, commitment fulfilled", () => {
    const rig = makeRig();
    rig.addMember("proc-1");
    submit(rig, "w-a");
    const grant = rig.dispatch.dispatchNext("worker-1", { now: T0 })!;

    const settled = rig.dispatch.completeDispatch(
      grant.lease.leaseId,
      { result: "completed", evidenceRefs: ["artifact://proof-1"] },
      { now: T0 + 5 }
    );
    expect(settled.item.state).toBe("done");
    expect(settled.assignment?.status).toBe("completed");
    expect(rig.society.listAssignments({ workItemId: "w-a" })[0]?.status).toBe("completed");
    expect(rig.society.listCommitments({ workItemId: "w-a" })[0]?.status).toBe("fulfilled");

    // The settled lease is now stale; the queue's own typed error surfaces (fail-closed, no lost update).
    expect(() => rig.dispatch.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 6 })).toThrowError(
      WorkQueueStaleLeaseError
    );
  });

  it("a worker-reported failure settles ONLY the queue side; the retry re-dispatches the SAME open episode", () => {
    const rig = makeRig();
    rig.addMember("proc-1");
    submit(rig, "w-f");
    const grant1 = rig.dispatch.dispatchNext("worker-1", { now: T0 })!;

    const settled = rig.dispatch.completeDispatch(
      grant1.lease.leaseId,
      { result: "failed", error: "flaky downstream", retryInMs: 250 },
      { now: T0 + 1 }
    );
    expect(settled.item.state).toBe("queued");
    expect(settled.item.attempts).toBe(1);
    expect(settled.item.notBefore).toBe(T0 + 1 + 250);
    expect(settled.assignment?.status).toBe("in_progress"); // society episode intentionally stays open

    const grant2 = rig.dispatch.dispatchNext("worker-1", { now: T0 + 300 })!;
    expect(grant2.assignment.id).toBe(grant1.assignment.id); // SAME episode, not a parallel one
    const done = rig.dispatch.completeDispatch(grant2.lease.leaseId, { result: "completed" }, { now: T0 + 301 });
    expect(done.item.state).toBe("done");
    expect(done.assignment?.status).toBe("completed");
  });

  it("a scheduler-transition failure fails the lease (society never confirmed => no done) and the retry heals", () => {
    const rig = makeRig();
    rig.addMember("proc-m1");
    const { item } = submit(rig, "w-t");
    const grant1 = rig.dispatch.dispatchNext("worker-1", { now: T0 })!;

    // Kill the episode out from under the dispatch: force-removal drops the open assignment.
    rig.society.remove("proc-m1", { force: true });
    rig.addMember("proc-m2");

    expect(() => rig.dispatch.completeDispatch(grant1.lease.leaseId, { result: "completed" }, { now: T0 + 1 })).toThrowError(
      SocietySchedulerError
    );
    const after = rig.queue.get(item.id)!;
    expect(after.state).toBe("queued"); // lease failed for retry, NOT completed
    expect(after.attempts).toBe(1);
    expect(after.lastError).toContain("SocietySchedulerError");

    // The retry assigns a FRESH episode through the scheduler and settles both sides.
    const grant2 = rig.dispatch.dispatchNext("worker-1", { now: T0 + 2 })!;
    expect(grant2.assignment.id).not.toBe(grant1.assignment.id);
    expect(grant2.assignment.memberId).toBe("proc-m2");
    const settled = rig.dispatch.completeDispatch(grant2.lease.leaseId, { result: "completed" }, { now: T0 + 3 });
    expect(settled.item.state).toBe("done");
    expect(settled.assignment?.status).toBe("completed");
  });

  it("repeated resolution failures dead-letter the item: retry budget exhausted, inspectable, key released", () => {
    const rig = makeRig();
    rig.addMember("proc-d1");
    const { item } = submit(rig, "w-dead", { maxAttempts: 1 });
    const grant = rig.dispatch.dispatchNext("worker-1", { now: T0 })!;

    rig.society.remove("proc-d1", { force: true }); // episode dropped, roster now empty
    expect(() => rig.dispatch.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 1 })).toThrowError(
      SocietySchedulerError
    );
    expect(rig.queue.get(item.id)?.attempts).toBe(1); // == maxAttempts: one more failure dead-letters

    // The retry leases again but no active member exists: lease failed, attempts 2 > 1 => dead.
    expect(() => rig.dispatch.dispatchNext("worker-1", { now: T0 + 2 })).toThrowError(SocietySchedulerError);
    const dead = rig.queue.get(item.id)!;
    expect(dead.state).toBe("dead");
    expect(rig.queue.listDead().map((entry) => entry.id)).toContain(item.id);
    expect(rig.queue.getLiveByIdempotencyKey(item.idempotencyKey, SOCIETY_ID)).toBeUndefined(); // key released
    expect(rig.dispatch.dispatchNext("worker-1", { now: T0 + 3 })).toBeUndefined(); // dead is not leasable
  });
});

// --- budget pressure (5E.5) ----------------------------------------------------

describe("society dispatch: budget pressure (5E.5)", () => {
  it("a REAL budget breach throttles dispatch (durable reschedule, no attempt consumed); handoff to headroom un-throttles", () => {
    const rig = makeRig({ pressureRetryInMs: 500 });
    rig.addMember("proc-a", { maxTokens: 100 });
    rig.addMember("proc-b"); // no budget: headroom
    rig.society.assign({ id: "w-bud", description: "work w-bud" }, { memberId: "proc-a" });
    const { item } = submit(rig, "w-bud");
    expect(item.processId).toBe("proc-a");

    // Drive the LIVE kernel over the budget: spend 150 tokens against maxTokens 100 (strict >).
    rig.kernel.recordSpend("proc-a", { tokens: 150 });
    expect(rig.kernel.getProcess("proc-a")?.status).toBe("running"); // breached, not killed (no kill policy)

    // Throttled: the pick is durably rescheduled (notBefore = now + retryInMs), nothing is leased.
    expect(rig.dispatch.dispatchNext("worker-1", { now: T0 })).toBeUndefined();
    const throttled = rig.queue.get(item.id)!;
    expect(throttled.state).toBe("queued");
    expect(throttled.notBefore).toBe(T0 + 500);
    expect(throttled.attempts).toBe(0); // backoff consumed no retry budget
    expect(rig.queue.listEvents().some((event) => event.type === "rescheduled")).toBe(true);

    // Un-throttle: pressure follows the LIVE owner. Removing proc-a hands the work to proc-b (headroom).
    const removal = rig.society.remove("proc-a");
    expect(removal.disposition).toBe("reassigned");
    const grant = rig.dispatch.dispatchNext("worker-1", { now: T0 + 501 })!;
    expect(grant.assignment.memberId).toBe("proc-b");
    expect(grant.assignment.status).toBe("in_progress");
    const settled = rig.dispatch.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 502 });
    expect(settled.item.state).toBe("done");
  });
});

// --- orphaned-work sweep --------------------------------------------------------

describe("society dispatch: orphaned-work sweep", () => {
  it("fails the in-flight item when its assigned member's process is killed; healthy in-flight work is untouched", () => {
    const rig = makeRig();
    rig.addMember("proc-x");
    rig.addMember("proc-y");
    submit(rig, "w-x");
    submit(rig, "w-y", {}, T0 + 1);
    const grantX = rig.dispatch.dispatchNext("worker-1", { now: T0 + 2 })!;
    const grantY = rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    expect(grantX.assignment.memberId).toBe("proc-x");
    expect(grantY.assignment.memberId).toBe("proc-y");

    rig.kernel.kill("proc-x", { reason: "member died" }); // real kernel terminal transition

    const report = rig.dispatch.sweepOrphanedWork({ now: T0 + 4 });
    expect(report.expired).toHaveLength(0);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]?.id).toBe(grantX.lease.item.id);
    expect(report.failed[0]?.state).toBe("queued"); // requeued (attempts+1), never leaked
    expect(report.failed[0]?.attempts).toBe(1);
    expect(report.failed[0]?.lastError).toContain("proc-x");
    expect(rig.queue.get(grantY.lease.item.id)?.state).toBe("leased"); // healthy member keeps its lease
  });

  it("composes with kernel.listOrphans: work on an orphaned (parent-dead but still running) process is failed back", () => {
    const rig = makeRig();
    rig.kernel.spawn({ id: "proc-parent", kind: "agent", identity: { role: "lead" } });
    rig.kernel.start("proc-parent");
    rig.kernel.spawn({ id: "proc-child", kind: "worker", identity: { role: "worker" }, parentProcessId: "proc-parent" });
    rig.kernel.start("proc-child");
    rig.society.spawn({ process: { id: "proc-child", kind: "worker", societyId: SOCIETY_ID } });
    rig.society.admit("proc-child");

    submit(rig, "w-o");
    const grant = rig.dispatch.dispatchNext("worker-1", { now: T0 })!;
    expect(grant.assignment.memberId).toBe("proc-child");

    rig.kernel.kill("proc-parent"); // the child is now an orphan, though itself still `running`
    expect(rig.kernel.listOrphans().map((record) => record.ref.id)).toContain("proc-child");

    const report = rig.dispatch.sweepOrphanedWork({ now: T0 + 1 });
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]?.state).toBe("queued");
    expect(report.failed[0]?.lastError).toContain("orphaned");
  });
});

// --- restart (Article XI) --------------------------------------------------------

describe("society dispatch: restart durability (Article XI)", () => {
  it("a durable runtime rehydrates the society live snapshot so queued work can dispatch after restart", () => {
    const root = mkdtempSync(join(tmpdir(), "omega-society-runtime-restart-"));
    try {
      const first = createHarnessOs({ rootDir: root });
      first.processes.spawn({ id: "proc-snap", kind: "worker", identity: { role: "worker" } });
      first.processes.start("proc-snap");
      const society1 = first.society(SOCIETY_ID);
      society1.spawn({ process: { id: "proc-snap", kind: "worker", societyId: SOCIETY_ID } });
      society1.admit("proc-snap");
      const submitted = first.societyDispatch(SOCIETY_ID).submitWork(
        { workItem: { id: "w-snap", description: "work survives runtime restart" } },
        { now: T0 }
      );

      first.close();
      const second = createHarnessOs({ rootDir: root });
      const society2 = second.society(SOCIETY_ID);
      expect(society2.listMembers().map((member) => [member.process.id, member.status])).toEqual([["proc-snap", "active"]]);
      expect(second.workQueue.get(submitted.item.id)?.state).toBe("queued");

      const dispatch2 = second.societyDispatch(SOCIETY_ID);
      const grant = dispatch2.dispatchNext("worker-restarted", { now: T0 + 1 })!;
      expect(grant.assignment.memberId).toBe("proc-snap");
      const settled = dispatch2.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 2 });
      expect(settled.item.state).toBe("done");
      expect(society2.listAssignments({ workItemId: "w-snap" })[0]?.status).toBe("completed");
      second.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a queue rebuilt from the same file mid-flow keeps dedup, keeps the open lease, and settles correctly", () => {
    const filePath = tempQueueFile();
    const kernel = createAgentProcessKernel({ now: () => T0 });
    const society = createSocietyScheduler({ societyId: SOCIETY_ID });
    const rig1 = makeRig({ filePath, mintPrefix: "a-", kernel, society });
    rig1.addMember("proc-r");

    submit(rig1, "w-r1");
    submit(rig1, "w-r2", {}, T0 + 1);
    const grant1 = rig1.dispatch.dispatchNext("worker-1", { now: T0 + 2 })!;
    expect(grant1.lease.item.idempotencyKey).toBe(societyWorkIdempotencyKey(SOCIETY_ID, "w-r1")); // FIFO
    rig1.dispatch.completeDispatch(grant1.lease.leaseId, { result: "completed" }, { now: T0 + 3 });
    const grant2 = rig1.dispatch.dispatchNext("worker-1", { now: T0 + 4 })!; // in flight, NOT settled

    // HARD KILL: rebuild the queue + dispatch from the same event log (fresh mints, replayed state).
    const rig2 = makeRig({ filePath, mintPrefix: "b-", kernel, society });
    expect(rig2.queue.size()).toBe(2);
    expect(rig2.queue.getLiveByIdempotencyKey(societyWorkIdempotencyKey(SOCIETY_ID, "w-r1"), SOCIETY_ID)?.state).toBe("done");
    const inFlight = rig2.queue.get(grant2.lease.item.id)!;
    expect(inFlight.state).toBe("leased");
    expect(inFlight.leaseId).toBe(grant2.lease.leaseId); // the open lease survived the restart

    // Dedup survives the restart: a duplicate submit of either item is a read, not a second effect.
    expect(submit(rig2, "w-r1").deduped).toBe(true);
    expect(submit(rig2, "w-r2").deduped).toBe(true);
    expect(rig2.queue.size()).toBe(2);

    // The pre-restart lease settles through the REBUILT dispatch, both sides coherent.
    const settled = rig2.dispatch.completeDispatch(grant2.lease.leaseId, { result: "completed" }, { now: T0 + 5 });
    expect(settled.item.state).toBe("done");
    expect(settled.assignment?.status).toBe("completed");
    expect(society.listAssignments({ workItemId: "w-r2" })[0]?.status).toBe("completed");
    expect(rig2.dispatch.dispatchNext("worker-1", { now: T0 + 6 })).toBeUndefined(); // queue drained
  });
});

describe("society dispatch: dispatchItem leases one named item", () => {
  it("leases the named item even when another is next, and nothing when that item is not eligible", () => {
    const rig = makeRig();
    rig.addMember("m-1");
    submit(rig, "w-first");
    submit(rig, "w-second");
    const grant = rig.dispatch.dispatchItem("worker-1", "w-second", { now: T0 });
    expect(grant?.assignment.workItem.id).toBe("w-second");
    expect(rig.dispatch.dispatchItem("worker-1", "w-second", { now: T0 })).toBeUndefined(); // already leased
    expect(rig.dispatch.dispatchItem("worker-1", "w-missing", { now: T0 })).toBeUndefined();
    expect(rig.dispatch.dispatchNext("worker-1", { now: T0 })?.assignment.workItem.id).toBe("w-first");
    expect(() => rig.dispatch.dispatchItem("worker-1", " ", { now: T0 })).toThrowError(SocietyDispatchError);
  });
});
