import { describe, expect, it } from "vitest";

import {
  createSocietyDispatchPlane,
  type SocietyDispatchPlane
} from "./harness-os/runtime/society-dispatch-plane.js";

const T0 = 1_000;
const work = (id: string) => ({ id, description: `work ${id}` });

function makePlane(budgetPressure?: boolean): SocietyDispatchPlane {
  return createSocietyDispatchPlane({
    societyId: "budget-admission",
    members: [{ id: "proc-a", budget: { maxTokens: 100 } }],
    now: () => T0,
    nowIso: () => new Date(T0).toISOString(),
    ...(budgetPressure !== undefined ? { budgetPressure } : {})
  });
}

describe.each(["dispatchNext", "dispatchItem"] as const)("society budget admission through %s", (method) => {
  function dispatch(plane: SocietyDispatchPlane, workItemId: string, now = T0) {
    return method === "dispatchNext"
      ? plane.dispatch.dispatchNext("worker", { now })
      : plane.dispatch.dispatchItem("worker", workItemId, { now });
  }

  it.each([undefined, true])("backs off fresh unassigned work with budgetPressure=%s", (enabled) => {
    const plane = makePlane(enabled);
    plane.processes.recordSpend("proc-a", { tokens: 150 });
    expect(plane.processes.getProcess("proc-a")?.status).toBe("running");
    const ledger = plane.scheduler.getLedger();

    for (const id of ["new-1", "new-2", "new-3"]) {
      const { item } = plane.dispatch.submitWork({ workItem: work(id) });
      expect(item.processId).toBeUndefined();
      expect(plane.scheduler.listAssignments({ workItemId: id })).toEqual([]);

      expect(dispatch(plane, id)).toBeUndefined();
      const held = plane.queue.get(item.id)!;
      expect(held.state).toBe("queued");
      expect(held.notBefore).toBeGreaterThan(T0);
      expect(held.attempts).toBe(0);
      expect(held.leaseId).toBeUndefined();
    }

    expect(plane.queue.list({ state: "leased" })).toEqual([]);
    expect(plane.scheduler.listAssignments()).toEqual([]);
    expect(plane.scheduler.getLedger()).toEqual(ledger);
    expect(plane.queue.listEvents().filter((event) => event.type === "rescheduled")).toHaveLength(3);
  });

  it("reads the prospective member's spend at lease time, not submission time", () => {
    const plane = makePlane();
    const { item } = plane.dispatch.submitWork({ workItem: work("new") });
    plane.processes.recordSpend("proc-a", { tokens: 150 });

    expect(dispatch(plane, "new")).toBeUndefined();
    expect(plane.queue.get(item.id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(plane.scheduler.listAssignments({ workItemId: "new" })).toEqual([]);
  });

  it("checks the least-loaded prospective member and reselects after the roster changes", () => {
    const plane = makePlane();
    plane.ensureMember("proc-b", "worker", { maxTokens: 100 });
    plane.scheduler.assign(work("busy-a"), { memberId: "proc-a" });
    plane.processes.recordSpend("proc-b", { tokens: 150 });
    const { item } = plane.dispatch.submitWork({ workItem: work("new") });

    // proc-a has headroom but is full; the scheduler's next choice is exhausted proc-b.
    expect(dispatch(plane, "new")).toBeUndefined();
    expect(plane.scheduler.listAssignments({ workItemId: "new" })).toEqual([]);
    const retryAt = plane.queue.get(item.id)!.notBefore!;
    expect(retryAt).toBeGreaterThan(T0);

    plane.scheduler.pause("proc-b");
    const grant = dispatch(plane, "new", retryAt);
    expect(grant?.assignment.memberId).toBe("proc-a");
    expect(grant?.assignment.status).toBe("in_progress");
    expect(plane.queue.get(item.id)?.attempts).toBe(0);
  });

  it("checks the oversubscribed fallback when the only active member is full", () => {
    const plane = makePlane();
    plane.scheduler.assign(work("busy-a"), { memberId: "proc-a" });
    plane.processes.recordSpend("proc-a", { tokens: 150 });
    const { item } = plane.dispatch.submitWork({ workItem: work("new") });

    expect(dispatch(plane, "new")).toBeUndefined();
    expect(plane.queue.get(item.id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(plane.scheduler.listAssignments({ workItemId: "new" })).toEqual([]);
    expect(plane.scheduler.listAssignments({ workItemId: "busy-a", open: true })).toHaveLength(1);
  });

  it("checks a fresh assignment's prospective owner instead of a closed episode's enqueue pin", () => {
    const plane = makePlane();
    plane.ensureMember("proc-b", "worker", { maxTokens: 100 });
    plane.scheduler.assign(work("new"), { memberId: "proc-a" });
    const { item } = plane.dispatch.submitWork({ workItem: work("new") });
    expect(item.processId).toBe("proc-a");
    plane.scheduler.startAssignment("new");
    plane.scheduler.completeAssignment("new");
    plane.scheduler.pause("proc-a");
    plane.processes.recordSpend("proc-b", { tokens: 150 });
    expect(plane.scheduler.listAssignments({ workItemId: "new", open: true })).toEqual([]);

    expect(dispatch(plane, "new")).toBeUndefined();
    expect(plane.queue.get(item.id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(plane.scheduler.listAssignments({ workItemId: "new", open: true })).toEqual([]);
  });

  it("keeps dispatch unchanged when budget pressure is disabled", () => {
    const plane = makePlane(false);
    plane.processes.recordSpend("proc-a", { tokens: 150 });

    for (const id of ["new-1", "new-2", "new-3"]) {
      const { item } = plane.dispatch.submitWork({ workItem: work(id) });
      expect(item.processId).toBeUndefined();
      const grant = dispatch(plane, id);
      expect(grant?.assignment.memberId).toBe("proc-a");
      expect(grant?.assignment.status).toBe("in_progress");
      expect(plane.queue.get(item.id)).toMatchObject({ state: "leased", attempts: 0 });
      const settled = plane.dispatch.completeDispatch(grant!.lease.leaseId, { result: "completed" });
      expect(settled.item.state).toBe("done");
    }

    expect(plane.queue.listEvents().filter((event) => event.type === "rescheduled")).toEqual([]);
  });

  it.each([0, 100])("admits unassigned work at %s tokens within the strict budget limit", (tokens) => {
    const plane = makePlane();
    plane.processes.recordSpend("proc-a", { tokens });
    plane.dispatch.submitWork({ workItem: work("new") });

    const grant = dispatch(plane, "new");
    expect(grant?.assignment.memberId).toBe("proc-a");
    expect(grant?.assignment.status).toBe("in_progress");
    expect(plane.queue.listEvents().filter((event) => event.type === "rescheduled")).toEqual([]);
  });

  it("preserves spare-capacity selection instead of checking the first or least-loaded full member", () => {
    const plane = makePlane();
    plane.ensureMember("proc-b", "worker", { maxTokens: 100 });
    plane.scheduler.setCapacity("proc-b", 3);
    plane.scheduler.assign(work("busy-a"), { memberId: "proc-a" });
    plane.scheduler.assign(work("busy-b-1"), { memberId: "proc-b" });
    plane.scheduler.assign(work("busy-b-2"), { memberId: "proc-b" });
    plane.processes.recordSpend("proc-a", { tokens: 150 });
    plane.dispatch.submitWork({ workItem: work("new") });

    const grant = dispatch(plane, "new");
    expect(grant?.assignment.memberId).toBe("proc-b");
    expect(grant?.assignment.status).toBe("in_progress");
    expect(plane.queue.listEvents().filter((event) => event.type === "rescheduled")).toEqual([]);
  });
});
