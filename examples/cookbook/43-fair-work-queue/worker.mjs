/**
 * The worker that dies. index.mjs runs it as a separate process, waits for its lease line and kills it
 * with SIGKILL, so the lease it holds is never completed or failed.
 *
 *     node examples/cookbook/43-fair-work-queue/worker.mjs <dir> <jsonl|sqlite> <epoch-ms>
 */
import { createClock, openQueue } from "./index.mjs";

const [dir, store, at] = process.argv.slice(2);
const queue = openQueue({ dir, store, clock: createClock(Number(at)) });
const lease = queue.lease("worker-1");
if (lease === undefined) {
  console.error("worker-1: nothing to lease");
  process.exit(1);
}
// lease() appended the `leased` event before it returned, so the lease is on disk when this line prints.
const { item, leaseId } = lease;
console.log(JSON.stringify({ tenantId: item.tenantId, key: item.idempotencyKey, leaseId, leaseExpiresAt: item.leaseExpiresAt }));
setInterval(() => {}, 60_000); // hold the lease until the parent kills this process
