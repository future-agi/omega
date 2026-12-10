// The code behind "Share a queue fairly": one durable work queue for every tenant, a share per
// tenant, and a worker loop that leases, runs and settles each job. Each `### Step` on the page
// includes one range of this file, in page order.
import {
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  type WorkQueue,
  type WorkQueueItem
} from "@omega/core";

// Step 1: one queue for every tenant, with a share per tenant.
export function openQueue(logPath: string, now: () => number = Date.now) {
  return createWorkQueue({
    filePath: logPath, // (1)
    tenantWeights: { acme: 2 }, // (2)
    leaseVisibilityMs: 60_000, // (3)
    now
  });
}

// Step 2: each tenant submits its jobs under its own tenant id.
export function submit(queue: WorkQueue, tenantId: string, tickets: readonly string[]) {
  return tickets.map((ticket) =>
    queue.enqueue({
      tenantId, // (1)
      idempotencyKey: ticket, // (2)
      kind: "triage",
      payload: { ticket }
    })
  );
}

// Step 3: a worker leases the next job, runs it, and settles the lease.
export async function work(
  queue: WorkQueue,
  workerId: string,
  handle: (job: WorkQueueItem) => Promise<void>
) {
  const served: string[] = [];
  for (let lease = queue.lease(workerId); lease; lease = queue.lease(workerId)) { // (1)
    try {
      await handle(lease.item); // (2)
      queue.complete(lease.leaseId);
      served.push(`${lease.item.tenantId}/${lease.item.idempotencyKey}`);
    } catch (error) {
      queue.fail(lease.leaseId, (error as Error).message, { retryInMs: 30_000 }); // (3)
      served.push(`${lease.item.tenantId}/${lease.item.idempotencyKey} failed, retry in 30 s`);
    }
  }
  return served;
}

// Variation: the same queue with its event log in SQLite.
export function openSqliteQueue(databasePath: string, now: () => number = Date.now) {
  return createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({ databasePath }),
    tenantWeights: { acme: 2 },
    leaseVisibilityMs: 60_000,
    now
  });
}

export async function main(logPath = ".omega/triage-queue.jsonl") {
  let clock = Date.parse("2026-09-25T09:00:00.000Z");
  const queue = openQueue(logPath, () => clock);
  submit(queue, "acme", ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"]);
  submit(queue, "beta", ["B-1", "B-2", "B-3"]);
  submit(queue, "gamma", ["G-1", "G-2", "G-3"]);

  let crmDown = true;
  const handle = async (job: WorkQueueItem) => {
    clock += 1_000; // each job takes one second
    if (job.idempotencyKey === "G-2" && crmDown) throw new Error("CRM returned 503");
  };
  const first = await work(queue, "worker-1", handle);
  crmDown = false;
  clock += 30_000;
  const later = await work(queue, "worker-1", handle);
  [...first, ...later].forEach((job, n) => console.log(`${String(n + 1).padStart(2)}  ${job}`));
  return { first, later, queue };
}

if (process.argv[1] === import.meta.filename) await main();
