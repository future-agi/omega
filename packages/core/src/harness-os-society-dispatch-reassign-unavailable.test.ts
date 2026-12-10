import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createWorkQueue,
  WorkQueueStaleLeaseError,
  type WorkQueue,
  type WorkQueueOptions
} from "./harness-os/process-queue/index.js";
import { createAgentProcessKernel, type AgentProcessBudget, type AgentProcessKernel } from "./harness-os/process/index.js";
import { createSocietyScheduler, type SocietyScheduler } from "./harness-os/society/index.js";
import {
  SocietyDispatchError,
  createSocietyBudgetPressure,
  createSocietyDispatch,
  type SocietyDispatch,
  type SubmitSocietyWorkInput
} from "./harness-os/runtime/society-dispatch.js";

const SOCIETY_ID = "soc-reassign";
const T0 = 1_000;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempQueueFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-society-dispatch-reassign-"));
  tempDirs.push(dir);
  return join(dir, "queue", "events.jsonl");
}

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
  addMember(id: string, opts?: { budget?: AgentProcessBudget; capacity?: number; parentProcessId?: string }): void;
}

function makeRig(
  options: {
    filePath?: string;
    mintPrefix?: string;
    reassignUnavailable?: boolean;
    pressureRetryInMs?: number;
    pressureReassignUnavailable?: boolean;
    kernel?: AgentProcessKernel;
    society?: SocietyScheduler;
  } = {}
): Rig {
  const filePath = options.filePath ?? tempQueueFile();
  const kernel = options.kernel ?? createAgentProcessKernel({ now: () => T0 });
  const society = options.society ?? createSocietyScheduler({ societyId: SOCIETY_ID });
  const pressureDeps = options.pressureRetryInMs !== undefined
    ? {
      processes: kernel,
      society,
      retryInMs: options.pressureRetryInMs,
      ...(options.pressureReassignUnavailable !== undefined ? { reassignUnavailable: options.pressureReassignUnavailable } : {})
    }
    : undefined;
  const queue = createWorkQueue({
    filePath,
    now: () => T0,
    ...mints(options.mintPrefix ?? ""),
    ...(pressureDeps !== undefined ? { pressureOf: createSocietyBudgetPressure(pressureDeps) } : {})
  });
  const dispatchDeps = {
    queue,
    society,
    processes: kernel,
    ...(options.reassignUnavailable !== undefined ? { reassignUnavailable: options.reassignUnavailable } : {})
  };
  const dispatch = createSocietyDispatch(dispatchDeps);
  return {
    filePath,
    queue,
    kernel,
    society,
    dispatch,
    addMember(id: string, opts: { budget?: AgentProcessBudget; capacity?: number; parentProcessId?: string } = {}): void {
      kernel.spawn({
        id,
        kind: "worker",
        identity: { role: "worker" },
        ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
        ...(opts.parentProcessId !== undefined ? { parentProcessId: opts.parentProcessId } : {})
      });
      kernel.start(id);
      society.spawn({
        process: { id, kind: "worker", societyId: SOCIETY_ID },
        ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {})
      });
      society.admit(id);
    }
  };
}

function submit(rig: Rig, id: string, extra: Partial<SubmitSocietyWorkInput> = {}, now = T0) {
  return rig.dispatch.submitWork({ workItem: { id, description: `work ${id}` }, ...extra }, { now });
}

describe("society dispatch: reassignUnavailable recovery", () => {
  it("a killed member's work goes to a live member on the next dispatch", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    rig.addMember("live");
    const { item } = submit(rig, "w-kill", { maxAttempts: 3 });

    const first = rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    expect(first.assignment.memberId).toBe("first");

    rig.kernel.kill("first", { reason: "crashed" });
    const sweep = rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });
    expect(sweep.failed).toHaveLength(1);
    expect(sweep.failed[0]?.attempts).toBe(1);
    expect(sweep.failed[0]?.state).toBe("queued");
    expect(rig.society.listAssignments({ workItemId: "w-kill", open: true })[0]?.id).toBe(first.assignment.id);

    const next = rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    expect(next.assignment.memberId).toBe("live");
    expect(next.assignment.status).toBe("in_progress");
    expect(next.assignment.previousAssignmentId).toBe(first.assignment.id);
    expect(rig.queue.get(item.id)?.attempts).toBe(1);

    const episodes = rig.society.listAssignments({ workItemId: "w-kill" });
    expect(episodes.map((e) => e.status)).toEqual(["handed_off", "in_progress"]);

    const handoffs = rig.society.getLedger().filter((e) => e.kind === "handoff");
    expect(handoffs).toHaveLength(1);
    const expectedReason = "member_unavailable: terminal (killed)";
    expect(handoffs[0]?.handoff?.reason).toBe(expectedReason);
    expect(handoffs[0]?.payload).toMatchObject({ origin: "unavailable", reason: expectedReason });

    const commitments = rig.society.listCommitments({ workItemId: "w-kill" });
    expect(commitments.map((c) => c.status)).toEqual(["released", "open"]);

    const seqs = rig.society.getLedger().map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, index) => index));
  });

  it("the recovery lease completes", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    rig.addMember("live");
    submit(rig, "w-complete", { maxAttempts: 3 });

    const first = rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    rig.kernel.kill("first");
    rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });

    const next = rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    const settled = rig.dispatch.completeDispatch(
      next.lease.leaseId,
      { result: "completed", evidenceRefs: ["artifact://ok"] },
      { now: T0 + 4 }
    );
    expect(settled.item.state).toBe("done");
    expect(rig.society.listAssignments({ workItemId: "w-complete" }).map((e) => e.status)).toEqual(["handed_off", "completed"]);
    expect(rig.society.getLedger().filter((e) => e.kind === "schedule" && e.scheduleAction === "complete")).toHaveLength(1);
    expect(rig.society.listCommitments({ workItemId: "w-complete", status: "fulfilled" })).toHaveLength(1);

    expect(() => rig.dispatch.completeDispatch(first.lease.leaseId, { result: "completed" }, { now: T0 + 5 })).toThrowError(
      WorkQueueStaleLeaseError
    );
    expect(() => rig.dispatch.completeDispatch(next.lease.leaseId, { result: "completed" }, { now: T0 + 6 })).toThrowError(
      WorkQueueStaleLeaseError
    );
  });

  it("the recovery lease defers", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    rig.addMember("live");
    const { item } = submit(rig, "w-defer", { maxAttempts: 3 });

    rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    rig.kernel.kill("first");
    rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });

    const next = rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    const deferred = rig.dispatch.deferDispatch(next.lease.leaseId, "awaiting approval", { retryInMs: 1000, now: T0 + 4 });
    expect(deferred.item.state).not.toBe("failed");
    expect(deferred.item.state).not.toBe("dead");
    expect(rig.queue.get(item.id)?.state).toBe("queued");
    expect(rig.society.listAssignments({ workItemId: "w-defer", open: true })[0]?.id).toBe(next.assignment.id);
  });

  it("a sweep right after recovery leaves the recovery lease alone", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    rig.addMember("live");
    const { item } = submit(rig, "w-sweep", { maxAttempts: 3 });

    rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    rig.kernel.kill("first");
    rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });

    const next = rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    const after = rig.dispatch.sweepOrphanedWork({ now: T0 + 4 });
    expect(after.failed).toEqual([]);
    expect(rig.queue.get(item.id)?.state).toBe("leased");
    expect(rig.queue.get(item.id)?.leaseId).toBe(next.lease.leaseId);
  });

  it("a fresh item whose first assign lands on a dead member recovers in the same lease", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    rig.addMember("live");
    rig.kernel.kill("first");
    submit(rig, "w-fresh", { maxAttempts: 3 });

    const grant = rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    expect(grant.assignment.memberId).toBe("live");
    const episodes = rig.society.listAssignments({ workItemId: "w-fresh" });
    expect(episodes).toHaveLength(2);
    expect(episodes[0]).toMatchObject({ memberId: "first", status: "handed_off" });
    expect(episodes[0]?.workItem.metadata?.["dispatchLeaseNonce"]).toBe(grant.fence.nonce);
    expect(episodes[1]).toMatchObject({ memberId: "live", status: "in_progress" });
    expect(episodes[1]?.workItem.metadata?.["dispatchRecoveryNonce"]).toBe(grant.fence.nonce);

    expect(rig.dispatch.sweepOrphanedWork({ now: T0 + 2 }).failed).toEqual([]);
    const settled = rig.dispatch.completeDispatch(grant.lease.leaseId, { result: "completed" }, { now: T0 + 3 });
    expect(settled.item.state).toBe("done");
  });

  it("a computed orphan is replaced, not dispatched to", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.kernel.spawn({ id: "parent", kind: "agent", identity: { role: "lead" } });
    rig.kernel.start("parent");
    rig.addMember("child", { parentProcessId: "parent" });
    rig.addMember("other-orphan", { parentProcessId: "parent" });
    rig.addMember("live");
    submit(rig, "w-orphan", { maxAttempts: 3 });

    const first = rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    expect(first.assignment.memberId).toBe("child");

    rig.kernel.kill("parent");
    expect(rig.kernel.getProcess("child")?.orphanedSince).toBeUndefined();
    const orphanIds = rig.kernel.listOrphans().map((record) => record.ref.id);
    expect(orphanIds).toContain("child");
    expect(orphanIds).toContain("other-orphan");

    rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });
    const next = rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    expect(next.assignment.memberId).toBe("live");
    expect(rig.society.listAssignments({ memberId: "other-orphan" })).toEqual([]);
    const handoffs = rig.society.getLedger().filter((e) => e.kind === "handoff");
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]?.handoff?.reason).toBe("member_unavailable: orphaned (parent process terminal or unknown)");
  });

  it("a member unknown to a restored kernel is replaced on targeted dispatch", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    rig.addMember("live");
    submit(rig, "w-unknown", { maxAttempts: 3 });

    const first = rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    expect(first.assignment.memberId).toBe("first");

    const restoredKernel = createAgentProcessKernel({ now: () => T0 + 2 });
    restoredKernel.spawn({ id: "live", kind: "worker", identity: { role: "worker" } });
    restoredKernel.start("live");
    const restoredDeps = { queue: rig.queue, society: rig.society, processes: restoredKernel, reassignUnavailable: true };
    const restoredDispatch = createSocietyDispatch(restoredDeps);

    const sweep = restoredDispatch.sweepOrphanedWork({ now: T0 + 2 });
    expect(sweep.failed).toHaveLength(1);

    const next = restoredDispatch.dispatchItem("worker-2", "w-unknown", { now: T0 + 3 })!;
    expect(next.assignment.memberId).toBe("live");
    const handoffs = rig.society.getLedger().filter((e) => e.kind === "handoff");
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]?.handoff?.reason).toBe("member_unavailable: unknown to the process kernel");
  });

  it("recovery over-subscribes rather than failing for capacity", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first", { capacity: 1 });
    rig.addMember("live", { capacity: 1 });
    submit(rig, "w-cap-1", { maxAttempts: 3 });
    submit(rig, "w-cap-2", { maxAttempts: 3 }, T0 + 1);

    const g1 = rig.dispatch.dispatchNext("worker-1", { now: T0 + 2 })!;
    const g2 = rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    expect(g1.assignment.memberId).toBe("first");
    expect(g2.assignment.memberId).toBe("live");

    rig.kernel.kill("first");
    rig.dispatch.sweepOrphanedWork({ now: T0 + 4 });

    const recovered = rig.dispatch.dispatchNext("worker-3", { now: T0 + 5 })!;
    expect(recovered.assignment.memberId).toBe("live");
    expect(rig.society.listAssignments({ memberId: "live", open: true })).toHaveLength(2);
  });

  it("a later removal of the successor makes the recovery lease stale on sweep", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    rig.addMember("live");
    rig.addMember("third");
    const { item } = submit(rig, "w-stale-sweep", { maxAttempts: 3 });

    rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    rig.kernel.kill("first");
    rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });

    rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    rig.society.remove("live");

    const sweep = rig.dispatch.sweepOrphanedWork({ now: T0 + 4 });
    expect(sweep.failed.map((entry) => entry.id)).toEqual([item.id]);
    expect(sweep.failed[0]?.lastError).toMatch(/^stale_lease/);
  });

  it("a later removal of the successor makes completeDispatch throw stale_lease and requeue", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    rig.addMember("live");
    rig.addMember("third");
    const { item } = submit(rig, "w-stale-complete", { maxAttempts: 3 });

    rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    rig.kernel.kill("first");
    rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });

    const next = rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    const attemptsBefore = rig.queue.get(item.id)!.attempts;
    rig.society.remove("live");

    try {
      rig.dispatch.completeDispatch(next.lease.leaseId, { result: "completed" }, { now: T0 + 4 });
      expect.unreachable("expected stale_lease");
    } catch (error) {
      expect(error).toBeInstanceOf(SocietyDispatchError);
      expect((error as SocietyDispatchError).code).toBe("stale_lease");
    }
    expect(rig.queue.get(item.id)?.state).toBe("queued");
    expect(rig.queue.get(item.id)?.attempts).toBe(attemptsBefore + 1);
  });

  it("a restarted dispatcher binds the recovery lease", () => {
    const rig1 = makeRig({ reassignUnavailable: true, mintPrefix: "a-" });
    rig1.addMember("first");
    rig1.addMember("live");
    submit(rig1, "w-restart", { maxAttempts: 3 });

    rig1.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    rig1.kernel.kill("first");
    rig1.dispatch.sweepOrphanedWork({ now: T0 + 2 });

    const next = rig1.dispatch.dispatchNext("worker-2", { now: T0 + 3 })!;
    const restoredSociety = createSocietyScheduler({ societyId: SOCIETY_ID, snapshot: rig1.society.snapshot() });
    const rig2 = makeRig({
      filePath: rig1.filePath,
      mintPrefix: "b-",
      reassignUnavailable: true,
      kernel: rig1.kernel,
      society: restoredSociety
    });

    const settled = rig2.dispatch.completeDispatch(next.lease.leaseId, { result: "completed" }, { now: T0 + 4 });
    expect(settled.item.state).toBe("done");
  });

  it.each(["dispatchNext", "dispatchItem"] as const)(
    "budget pressure previews the recovery successor through %s",
    (method) => {
      const rig = makeRig({
        reassignUnavailable: true,
        pressureRetryInMs: 1000,
        pressureReassignUnavailable: true
      });
      rig.addMember("first");
      rig.addMember("live", { budget: { maxTokens: 100 } });
      const { item } = submit(rig, "w-pressure", { maxAttempts: 3 });

      const first = rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
      expect(first.assignment.memberId).toBe("first");

      rig.kernel.recordSpend("live", { tokens: 150 });
      expect(rig.kernel.getProcess("live")?.status).toBe("running");

      rig.kernel.kill("first");
      rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });

      const reschedulesBefore = rig.queue.listEvents().filter((e) => e.type === "rescheduled").length;
      const throttled = method === "dispatchNext"
        ? rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })
        : rig.dispatch.dispatchItem("worker-2", "w-pressure", { now: T0 + 3 });
      expect(throttled).toBeUndefined();
      expect(rig.queue.get(item.id)?.attempts).toBe(1);
      expect(rig.queue.listEvents().filter((e) => e.type === "rescheduled")).toHaveLength(reschedulesBefore + 1);
      expect(rig.society.listAssignments({ workItemId: "w-pressure", open: true })[0]?.id).toBe(first.assignment.id);
      expect(rig.society.getLedger().filter((e) => e.kind === "handoff")).toEqual([]);

      // With headroom on a fresh successor, recovery grants cleanly.
      rig.addMember("headroom", { budget: { maxTokens: 100 } });
      rig.kernel.recordSpend("headroom", { tokens: 50 });
      rig.society.pause("live");
      const retryAt = rig.queue.get(item.id)!.notBefore!;
      const recovered = method === "dispatchNext"
        ? rig.dispatch.dispatchNext("worker-3", { now: retryAt })
        : rig.dispatch.dispatchItem("worker-3", "w-pressure", { now: retryAt });
      expect(recovered?.assignment.memberId).toBe("headroom");
    }
  );

  it("with the option off a dead member's work fails with member_unavailable and dead-letters", () => {
    const rig = makeRig();
    rig.addMember("first");
    rig.addMember("live");
    const { item } = submit(rig, "w-off", { maxAttempts: 2 });

    const first = rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    rig.kernel.kill("first");
    rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });
    expect(rig.queue.get(item.id)?.attempts).toBe(1);
    expect(rig.queue.get(item.id)?.state).toBe("queued");

    expect(() => rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })).toThrowError(SocietyDispatchError);
    expect(rig.queue.get(item.id)?.attempts).toBe(2);
    expect(rig.queue.get(item.id)?.state).toBe("queued");

    try {
      rig.dispatch.dispatchNext("worker-3", { now: T0 + 4 });
      expect.unreachable("expected member_unavailable");
    } catch (error) {
      expect(error).toBeInstanceOf(SocietyDispatchError);
      expect((error as SocietyDispatchError).code).toBe("member_unavailable");
    }
    expect(rig.queue.get(item.id)?.attempts).toBe(3);
    expect(rig.queue.get(item.id)?.state).toBe("dead");
    expect(rig.society.getLedger().filter((e) => e.kind === "handoff")).toEqual([]);
    expect(rig.society.listAssignments({ workItemId: "w-off", open: true })[0]?.id).toBe(first.assignment.id);
  });

  it("with the option on and no live member the refusal and retry path are as before", () => {
    const rig = makeRig({ reassignUnavailable: true });
    rig.addMember("first");
    const { item } = submit(rig, "w-none", { maxAttempts: 2 });

    rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })!;
    rig.kernel.kill("first");
    rig.dispatch.sweepOrphanedWork({ now: T0 + 2 });
    expect(rig.queue.get(item.id)?.attempts).toBe(1);
    expect(rig.queue.get(item.id)?.state).toBe("queued");

    const ledgerLength = rig.society.getLedger().length;
    expect(() => rig.dispatch.dispatchNext("worker-2", { now: T0 + 3 })).toThrowError(SocietyDispatchError);
    expect(rig.queue.get(item.id)?.attempts).toBe(2);
    expect(rig.queue.get(item.id)?.state).toBe("queued");

    expect(() => rig.dispatch.dispatchNext("worker-3", { now: T0 + 4 })).toThrowError(SocietyDispatchError);
    expect(rig.queue.get(item.id)?.attempts).toBe(3);
    expect(rig.queue.get(item.id)?.state).toBe("dead");
    expect(rig.queue.listDead().map((entry) => entry.id)).toContain(item.id);
    expect(rig.society.getLedger()).toHaveLength(ledgerLength);
  });

  it("with the option off budget pressure checks the open member", () => {
    const rig = makeRig({ pressureRetryInMs: 500, pressureReassignUnavailable: false });
    rig.addMember("proc-a", { budget: { maxTokens: 100 } });
    rig.addMember("proc-b");
    rig.society.assign({ id: "w-open-pressure", description: "work w-open-pressure" }, { memberId: "proc-a" });
    const { item } = submit(rig, "w-open-pressure");
    rig.kernel.recordSpend("proc-a", { tokens: 150 });

    expect(rig.dispatch.dispatchNext("worker-1", { now: T0 + 1 })).toBeUndefined();
    expect(rig.queue.get(item.id)).toMatchObject({ state: "queued", attempts: 0, notBefore: T0 + 501 });
  });
});
