// WorkQueueOptions: `pressureOf` is asked before every lease whether to run a job now. A throttled
// job is not dropped: it is pushed back by `retryInMs`, or by `defaultThrottleRetryMs`.
import { createWorkQueue } from "@omega/core";

export async function main() {
  let now = 0;
  let budgetLeft = 0;
  const queue = createWorkQueue({
    now: () => now,
    pressureOf: (item) => ({ throttled: item.kind === "llm" && budgetLeft <= 0 }), // (1)
    defaultThrottleRetryMs: 60_000 // (2)
  });
  queue.enqueue({ idempotencyKey: "summarize-1", kind: "llm", payload: {} });
  queue.enqueue({ idempotencyKey: "resize-1", kind: "image", payload: {} });

  const first = queue.lease("w")!; // (3)
  queue.complete(first.leaseId);
  const none = queue.lease("w");
  const held = queue.get(queue.getLiveByIdempotencyKey("summarize-1")!.id)!;
  budgetLeft = 10;
  now = 60_000;
  const later = queue.lease("w")!;
  const events = queue.listEvents().map((e) => `${e.type}:${e.item.idempotencyKey}`);
  return { first, none, held, later, events };
}

if (process.argv[1] === import.meta.filename) await main();
