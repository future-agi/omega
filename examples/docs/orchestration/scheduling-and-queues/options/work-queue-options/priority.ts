// WorkQueueOptions: `ageUpMs`. Higher priority is served first, but a waiting job climbs one
// priority band per `ageUpMs` waited, so low-priority work is not starved forever.
import { createWorkQueue } from "@omega/core";

export async function main() {
  let now = 0;
  const order = (ageUpMs: number) => {
    now = 0;
    const queue = createWorkQueue({ now: () => now, ageUpMs }); // (1)
    queue.enqueue({ idempotencyKey: "cleanup", kind: "job", payload: {}, priority: "low" });
    now = 50_000;
    queue.enqueue({ idempotencyKey: "invoice", kind: "job", payload: {}, priority: "normal" });
    queue.enqueue({ idempotencyKey: "outage", kind: "job", payload: {}, priority: "critical" });
    now = 60_000;
    const served: string[] = [];
    for (let lease = queue.lease("w"); lease; lease = queue.lease("w")) {
      served.push(lease.item.idempotencyKey);
      queue.complete(lease.leaseId);
    }
    return served;
  };
  return { strict: order(Number.POSITIVE_INFINITY), agedUp: order(20_000) }; // (2)
}

if (process.argv[1] === import.meta.filename) await main();
