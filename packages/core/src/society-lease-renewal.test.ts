import { afterEach, expect, it, vi } from "vitest";
import { createWorkQueue, WorkQueueLeaseExpiredError } from "./harness-os/process-queue/index.js";
import { startSocietyLeaseRenewal } from "./society-lease-renewal.js";

afterEach(() => { vi.useRealTimers(); });

it("renews only during ownership and leaves stopped leases subject to normal expiry", async () => {
  vi.useFakeTimers();
  const queue = createWorkQueue();
  queue.enqueue({ idempotencyKey: "item", kind: "work", payload: {} });
  const lease = queue.lease("worker")!;
  const onLost = vi.fn();
  const renewal = startSocietyLeaseRenewal(queue, lease.leaseId, onLost);
  await vi.advanceTimersByTimeAsync(95_000);
  expect(queue.expireLeases()).toEqual([]);
  expect(queue.listEvents().filter((event) => event.type === "lease_renewed")).toHaveLength(9);
  expect(onLost).not.toHaveBeenCalled();
  renewal.stop(); renewal.stop();
  const events = queue.listEvents().length;
  await vi.advanceTimersByTimeAsync(30_001);
  expect(queue.listEvents()).toHaveLength(events);
  expect(queue.expireLeases()[0]).toMatchObject({ state: "queued", attempts: 1 });
  expect(vi.getTimerCount()).toBe(0);
});

it("reports lost authority once without reviving an expired lease or leaving a timer", async () => {
  vi.useFakeTimers();
  const queue = createWorkQueue();
  queue.enqueue({ idempotencyKey: "item", kind: "work", payload: {} });
  const lease = queue.lease("worker")!;
  const onLost = vi.fn();
  const renewal = startSocietyLeaseRenewal(queue, lease.leaseId, onLost);
  vi.setSystemTime(Date.now() + 31_000);
  await vi.advanceTimersByTimeAsync(10_000);
  await renewal.lost;
  expect(onLost).toHaveBeenCalledExactlyOnceWith(expect.any(WorkQueueLeaseExpiredError));
  expect(queue.get(lease.item.id)).toEqual(lease.item);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(onLost).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("prefers non-blocking renewLeaseAsync when provided by the work queue", async () => {
  vi.useFakeTimers();
  const base = createWorkQueue();
  base.enqueue({ idempotencyKey: "async-item", kind: "work", payload: {} });
  const lease = base.lease("worker")!;
  let syncCalls = 0;
  let asyncCalls = 0;
  const wrappedQueue = {
    ...base,
    renewLease(leaseId: string, opts?: Parameters<typeof base.renewLease>[1]) {
      syncCalls += 1;
      return base.renewLease(leaseId, opts);
    },
    async renewLeaseAsync(leaseId: string, opts?: Parameters<typeof base.renewLease>[1]) {
      asyncCalls += 1;
      return base.renewLease(leaseId, opts);
    }
  };
  const onLost = vi.fn();
  const renewal = startSocietyLeaseRenewal(wrappedQueue, lease.leaseId, onLost);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(asyncCalls).toBe(2);
  expect(syncCalls).toBe(0);
  expect(onLost).not.toHaveBeenCalled();
  renewal.stop();
});
