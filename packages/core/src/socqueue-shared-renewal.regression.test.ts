import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWorkQueue, createWorkQueueSqliteEventStore, WorkQueueStaleLeaseError,
  type WorkQueue,
} from "./harness-os/process-queue/index.js";

const roots: string[] = [];
const handles: WorkQueue[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close?.();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function pair(backend: "jsonl" | "sqlite") {
  const root = mkdtempSync(join(tmpdir(), "socqueue-renewal-")); roots.push(root);
  const open = () => {
    const queue = createWorkQueue({
      now: () => 0, leaseVisibilityMs: 100,
      ...(backend === "jsonl" ? { filePath: join(root, "events.jsonl") }
        : { eventStore: createWorkQueueSqliteEventStore({ databasePath: join(root, "events.sqlite") }) }),
    });
    handles.push(queue); return queue;
  };
  return { a: open(), b: open(), open };
}
const operations = ["complete", "fail", "defer", "renew"] as const;

describe("SOCQUEUE shared lease renewal", () => {
  for (const backend of ["jsonl", "sqlite"] as const) for (const operation of operations) {
    it(`${backend}: ${operation} honors a peer renewal after the original deadline`, () => {
      const { a, b, open } = pair(backend);
      a.enqueue({ idempotencyKey: "one", kind: "society-work", payload: {} });
      const lease = a.lease("worker", { now: 0 })!;
      b.refresh(); // The heartbeat process learns the lease, then extends the SAME ownership token.
      expect(b.renewLease(lease.leaseId, { now: 50 }).leaseExpiresAt).toBe(150);
      // a has not refreshed since issuing the original 100ms lease. Its mutation must consult
      // committed ownership before declaring expiry, just as enqueue/lease consult the shared log.
      const result = operation === "complete" ? a.complete(lease.leaseId, { now: 120 })
        : operation === "fail" ? a.fail(lease.leaseId, "retry", { now: 120, retryInMs: 10 })
        : operation === "defer" ? a.defer(lease.leaseId, "approval", { now: 120 })
        : a.renewLease(lease.leaseId, { now: 120 });
      expect(result.state).toBe(operation === "complete" ? "done" : operation === "renew" ? "leased" : "queued");
      expect(result.attempts).toBe(operation === "fail" ? 1 : 0);
      if (operation === "renew") expect(result.leaseExpiresAt).toBe(220);
      expect(open().get(lease.item.id)).toEqual(result);
    });
  }
  for (const backend of ["jsonl", "sqlite"] as const) {
    it(`${backend}: renewal prevents a concurrent expiry sweep and a duplicate claim`, () => {
      const { a, b } = pair(backend);
      a.enqueue({ idempotencyKey: "one", kind: "society-work", payload: {} });
      const lease = a.lease("first", { now: 0 })!;
      b.refresh(); b.renewLease(lease.leaseId, { now: 50 });
      expect(a.expireLeases({ now: 120 })).toEqual([]);
      expect(a.lease("second", { now: 120 })).toBeUndefined();
      expect(a.get(lease.item.id)?.attempts).toBe(0);
    });
    it(`${backend}: a superseded lease cannot mutate a new owner's work`, () => {
      const { a, b } = pair(backend);
      a.enqueue({ idempotencyKey: "one", kind: "society-work", payload: {} });
      const first = a.lease("first", { now: 0 })!;
      const second = b.lease("second", { now: 101 })!;
      expect(second.leaseId).not.toBe(first.leaseId);
      // Even if the stale owner's clock is behind, the committed new owner wins.
      expect(() => a.complete(first.leaseId, { now: 80 })).toThrow(WorkQueueStaleLeaseError);
      expect(b.complete(second.leaseId, { now: 102 }).state).toBe("done");
    });
  }
});
