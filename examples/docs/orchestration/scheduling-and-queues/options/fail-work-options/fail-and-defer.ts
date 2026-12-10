// FailWorkOptions and DeferWorkOptions: `fail` counts an attempt and requeues the job after
// `retryInMs`, or ends it with `retryable: false`; `defer` hands the job back without counting an
// attempt, for work that waits on something that has not failed, such as a person.
import { createWorkQueue } from "@omega/core";

export async function main() {
  let now = 0;
  const queue = createWorkQueue({ now: () => now });
  queue.enqueue({ idempotencyKey: "refund-8", kind: "refund", payload: {} });
  queue.enqueue({ idempotencyKey: "refund-9", kind: "refund", payload: {} });
  queue.enqueue({ idempotencyKey: "approve-3", kind: "approval", payload: {} });

  const a = queue.lease("w", { kind: "refund" })!;
  const retried = queue.fail(a.leaseId, "bank timeout", { retryInMs: 30_000 }); // (1)
  const b = queue.lease("w", { kind: "refund" })!;
  const permanent = queue.fail(b.leaseId, "account closed", { retryable: false }); // (2)
  const c = queue.lease("w", { kind: "approval" })!;
  const deferred = queue.defer(c.leaseId, "waiting for a manager", {
    retryInMs: 3_600_000 // (3)
  });

  const again = { idempotencyKey: "refund-9", kind: "refund", payload: {} };
  const reopened = queue.enqueue(again); // (4)
  return { retried, permanent, deferred, reopened };
}

if (process.argv[1] === import.meta.filename) await main();
