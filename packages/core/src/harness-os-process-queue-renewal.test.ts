import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createWorkQueue, createWorkQueueSqliteEventStore, WorkQueueLeaseExpiredError, WorkQueueStaleLeaseError, WorkQueueUnknownLeaseError,
  type WorkQueueEvent } from "./harness-os/process-queue/index.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("persists renewal under the same token without attempts or another fairness turn", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-queue-renewal-")); roots.push(root);
  const filePath = join(root, "queue.jsonl");
  const queue = createWorkQueue({ filePath, now: () => 1_000 });
  queue.enqueue({ idempotencyKey: "a1", kind: "work", payload: {}, tenantId: "a" });
  queue.enqueue({ idempotencyKey: "a2", kind: "work", payload: {}, tenantId: "a" });
  queue.enqueue({ idempotencyKey: "b1", kind: "work", payload: {}, tenantId: "b" });
  const lease = queue.lease("worker")!;
  expect(lease.item.leaseExpiresAt).toBe(31_000);
  const renewed = queue.renewLease(lease.leaseId, { now: 20_000 });
  expect(renewed).toEqual({ ...lease.item, leaseExpiresAt: 50_000 });
  expect(queue.listEvents().filter((event) => event.type === "leased")).toHaveLength(1);
  expect(queue.listEvents().at(-1)).toMatchObject({ type: "lease_renewed", leaseId: lease.leaseId });
  const restarted = createWorkQueue({ filePath, now: () => 40_000 });
  expect(restarted.get(renewed.id)).toEqual(renewed);
  expect(restarted.expireLeases()).toEqual([]);
  restarted.complete(lease.leaseId);
  expect(restarted.lease("worker")!.item.tenantId).toBe("b");
});

it("cannot renew unknown, expired, settled, or superseded leases and never changes their state", () => {
  const queue = createWorkQueue({ now: () => 1_000 });
  queue.enqueue({ idempotencyKey: "item", kind: "work", payload: {} });
  const first = queue.lease("first")!;
  const before = JSON.stringify(queue.listEvents());
  expect(() => queue.renewLease("unknown")).toThrow(WorkQueueUnknownLeaseError);
  expect(() => queue.renewLease(first.leaseId, { now: 31_001 })).toThrow(WorkQueueLeaseExpiredError);
  expect(JSON.stringify(queue.listEvents())).toBe(before);
  expect(queue.expireLeases({ now: 31_001 })[0]).toMatchObject({ state: "queued", attempts: 1 });
  const successor = queue.lease("second", { now: 31_001 })!;
  const after = JSON.stringify(queue.listEvents());
  expect(successor.leaseId).not.toBe(first.leaseId);
  expect(() => queue.renewLease(first.leaseId, { now: 31_001 })).toThrow(WorkQueueStaleLeaseError);
  expect(JSON.stringify(queue.listEvents())).toBe(after);
  queue.complete(successor.leaseId, { now: 31_002 });
  expect(() => queue.renewLease(successor.leaseId, { now: 31_002 })).toThrow(WorkQueueStaleLeaseError);
});

it("keeps memory behind persistence when a renewal append fails", () => {
  const records: WorkQueueEvent[] = [];
  const queue = createWorkQueue({ now: () => 1_000, eventStore: {
    load: () => records,
    append: (event) => {
      if (event.type === "lease_renewed") throw new Error("disk append refused");
      records.push(event);
    },
  } });
  queue.enqueue({ idempotencyKey: "item", kind: "work", payload: {} });
  const lease = queue.lease("worker")!;
  const before = JSON.stringify(queue.listEvents());
  expect(() => queue.renewLease(lease.leaseId, { now: 20_000 })).toThrow("disk append refused");
  expect(queue.get(lease.item.id)).toEqual(lease.item);
  expect(JSON.stringify(queue.listEvents())).toBe(before);
  expect(records).toEqual(queue.listEvents());
});

it("never shortens an existing deadline when the clock moves backwards", () => {
  const queue = createWorkQueue({ now: () => 1_000 });
  queue.enqueue({ idempotencyKey: "item", kind: "work", payload: {} });
  const lease = queue.lease("worker")!;
  expect(queue.renewLease(lease.leaseId, { now: 0 }).leaseExpiresAt).toBe(31_000);
  expect(() => queue.renewLease(lease.leaseId, { now: Number.NaN })).toThrow("finite");
});

it("replays renewed ownership through the actual SQLite store and completes after the original expiry", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-queue-renewal-sqlite-")); roots.push(root);
  const databasePath = join(root, "queue.sqlite");
  const queue = createWorkQueue({ now: () => 1_000, eventStore: createWorkQueueSqliteEventStore({ databasePath }) });
  queue.enqueue({ idempotencyKey: "item", kind: "work", payload: {} });
  const lease = queue.lease("worker")!;
  const renewed = queue.renewLease(lease.leaseId, { now: 20_000 });
  queue.close?.();
  const restarted = createWorkQueue({ now: () => 40_000, eventStore: createWorkQueueSqliteEventStore({ databasePath }) });
  expect(restarted.get(renewed.id)).toEqual(renewed);
  expect(restarted.listEvents().at(-1)?.type).toBe("lease_renewed");
  expect(restarted.complete(lease.leaseId)).toMatchObject({ state: "done", attempts: 0 });
  restarted.close?.();
});
