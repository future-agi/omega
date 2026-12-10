// The work queue: submit a job once, lease it to a worker, and settle the lease. A failed job
// comes back after its backoff until its retries run out, then moves to the dead-letter list.
// Every change is appended to the log first, so a queue reopened on the file has the same state.
import { createWorkQueue } from "@omega/core";

export async function main(logPath = ".omega/work-queue.jsonl") {
  let now = 0;
  const clock = () => now;
  const queue = createWorkQueue({ filePath: logPath, now: clock }); // (1)

  const job = {
    tenantId: "acme",
    idempotencyKey: "invoice-42",
    kind: "send_invoice",
    payload: { id: 42 }
  };
  const first = queue.enqueue({ ...job, maxAttempts: 1 }); // (2)
  const repeat = queue.enqueue(job);

  const log: string[] = [];
  for (const retryInMs of [5_000, 5_000]) {
    const lease = queue.lease("worker-1"); // (3)
    if (lease === undefined) break;
    const after = queue.fail(lease.leaseId, "mail server down", { retryInMs }); // (4)
    log.push(`attempt ${after.attempts}: ${after.state}`);
    log.push(`lease right away: ${queue.lease("worker-1") === undefined ? "nothing" : "a job"}`);
    now += retryInMs;
  }

  const reopened = createWorkQueue({ filePath: logPath, now: clock }); // (5)
  const dead = reopened.listDead().map((item) => item.idempotencyKey);
  log.push(`reopened: ${reopened.size()} job(s), dead-lettered: ${dead}`);
  console.log(log.join("\n"));
  return { first, repeat, log, reopened };
}

if (process.argv[1] === import.meta.filename) await main();
