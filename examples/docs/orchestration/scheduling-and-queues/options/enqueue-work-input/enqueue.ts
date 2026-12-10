// EnqueueWorkInput: `idempotencyKey` is the job's identity within its `tenantId`: a second
// submission of a live job returns it. `notBefore` holds a job back; `maxAttempts` counts retries.
import { createWorkQueue } from "@omega/core";

export async function main() {
  let now = 0;
  const queue = createWorkQueue({ now: () => now });
  const report = { idempotencyKey: "report-sept", kind: "report", payload: { month: 9 } };

  const acme = queue.enqueue({ ...report, tenantId: "acme", processId: "proc-17" }); // (1)
  const acmeAgain = queue.enqueue({ ...report, tenantId: "acme" });
  const beta = queue.enqueue({ ...report, tenantId: "beta" }); // (2)
  const later = queue.enqueue({
    idempotencyKey: "reminder",
    kind: "email",
    payload: { to: "ops" },
    priority: "high",
    maxAttempts: 5,
    notBefore: 3_600_000 // (3)
  });

  const leasable: string[] = [];
  for (let lease = queue.lease("w"); lease; lease = queue.lease("w")) {
    leasable.push(`${lease.item.tenantId ?? "-"}/${lease.item.idempotencyKey}`);
    queue.complete(lease.leaseId);
  }
  const doneAgain = queue.enqueue({ ...report, tenantId: "acme" }); // (4)
  let invalid = "";
  try {
    queue.enqueue({ idempotencyKey: "", kind: "report", payload: {} });
  } catch (error) {
    invalid = (error as Error).message;
  }
  return { acme, acmeAgain, beta, later, leasable, doneAgain, invalid };
}

if (process.argv[1] === import.meta.filename) await main();
