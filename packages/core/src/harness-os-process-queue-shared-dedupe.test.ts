import { describe, expect, it } from "vitest";
import {
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  type WorkQueueEventStore
} from "./harness-os-process-queue.js";

// Independent queue views share the shipped SQLite adapter without a database server or disk fixture.
function sharedStore(readMode: "incremental" | "load-only"): WorkQueueEventStore {
  const sqlite = createWorkQueueSqliteEventStore({ databasePath: ":memory:" });
  if (readMode === "incremental") return sqlite;
  return {
    load: () => sqlite.load(),
    append: (event) => sqlite.append(event),
    close: () => sqlite.close?.()
  };
}

const job = { idempotencyKey: "shared-key", tenantId: "tenant-a", kind: "job", payload: {}, maxAttempts: 1 };

describe.each(["incremental", "load-only"] as const)("shared-store enqueue dedupe (%s)", (readMode) => {
  it.each(["failed", "dead"] as const)("starts a new lineage after another queue releases a %s item's key", (terminalState) => {
    const eventStore = sharedStore(readMode);
    try {
      const producer = createWorkQueue({ eventStore });
      const worker = createWorkQueue({ eventStore });
      const original = producer.enqueue(job, { now: 1 }).item;
      const leased = worker.lease("worker", { now: 2 })!;
      expect(leased.item.id).toBe(original.id);
      let settled = worker.fail(leased.leaseId, "rejected", { now: 3, retryable: terminalState === "dead" });
      if (terminalState === "dead") {
        const retried = worker.lease("worker", { now: 4 })!;
        settled = worker.fail(retried.leaseId, "retries exhausted", { now: 5 });
      }
      expect(settled.state).toBe(terminalState);
      expect(worker.getLiveByIdempotencyKey(job.idempotencyKey, job.tenantId)).toBeUndefined();
      // Plain reads are intentionally local; do not refresh the producer before the regression assertion.
      expect(producer.get(original.id)?.state).toBe("queued");

      const replacement = producer.enqueue(job, { now: 6 });
      expect(replacement.deduped).toBe(false);
      expect(replacement.item.id).not.toBe(original.id);
      expect(replacement.item).toMatchObject({ state: "queued", attempts: 0 });

      const replayed = createWorkQueue({ eventStore });
      expect(replayed.get(original.id)).toMatchObject({ state: terminalState, attempts: terminalState === "dead" ? 2 : 1 });
      expect(replayed.get(replacement.item.id)).toEqual(replacement.item);
      expect(replayed.getLiveByIdempotencyKey(job.idempotencyKey, job.tenantId)?.id).toBe(replacement.item.id);
      const events = replayed.listEvents();
      expect(events.filter((event) => event.type === "enqueued")).toHaveLength(2);
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
      expect(worker.lease("worker", { now: 7 })?.item.id).toBe(replacement.item.id);
    } finally {
      eventStore.close?.();
    }
  });

  it.each(["queued", "leased", "done"] as const)("still dedupes a %s holder without appending an event", (state) => {
    const eventStore = sharedStore(readMode);
    try {
      const producer = createWorkQueue({ eventStore });
      const worker = createWorkQueue({ eventStore });
      const original = producer.enqueue(job, { now: 1 }).item;
      if (state !== "queued") {
        const leased = worker.lease("worker", { now: 2 })!;
        if (state === "done") worker.complete(leased.leaseId, { now: 3 });
      }
      const before = eventStore.load().length;
      const duplicate = producer.enqueue(job, { now: 4 });
      expect(duplicate.deduped).toBe(true);
      expect(duplicate.item.id).toBe(original.id);
      expect(eventStore.load()).toHaveLength(before);
      expect(createWorkQueue({ eventStore }).size()).toBe(1);
    } finally {
      eventStore.close?.();
    }
  });
});
