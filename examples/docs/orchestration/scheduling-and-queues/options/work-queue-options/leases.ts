// WorkQueueOptions: `leaseVisibilityMs` is how long a worker holds a job before the queue may give
// it to another; `now` is the queue's clock. renewLease extends a held lease; a late settle throws.
import { createWorkQueue } from "@omega/core";

export async function main() {
  let now = 0;
  const queue = createWorkQueue({ now: () => now, leaseVisibilityMs: 10_000 }); // (1)
  queue.enqueue({ idempotencyKey: "video-7", kind: "transcode", payload: {} });

  const a = queue.lease("worker-a")!;
  now = 8_000;
  const renewed = queue.renewLease(a.leaseId); // (2)
  now = 17_000;
  const stillHeld = queue.lease("worker-b"); // (3)
  now = 19_000;
  const taken = queue.lease("worker-b")!; // (4)

  const refused: string[] = [];
  try {
    queue.complete(a.leaseId); // (5)
  } catch (error) {
    refused.push((error as Error).name);
  }
  now = 30_000;
  try {
    queue.complete(taken.leaseId);
  } catch (error) {
    refused.push((error as Error).name);
  }
  const swept = queue.expireLeases(); // (6)
  return { renewed, stillHeld, taken, refused, swept };
}

if (process.argv[1] === import.meta.filename) await main();
