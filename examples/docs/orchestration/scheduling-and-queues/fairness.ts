// What happens when three tenants share one work queue: four jobs each, all enqueued at once,
// and acme weighted 2. Each lease goes to the tenant with the lowest served / weight, ties to the
// one served least recently. Printed as a table, one row per lease.
import { createWorkQueue } from "@omega/core";

export async function main() {
  let now = 0;
  let ids = 0;
  const queue = createWorkQueue({
    now: () => now,
    tenantWeights: { acme: 2 }, // (1)
    mintItemId: () => `job-${++ids}`,
    mintLeaseId: () => `lease-${ids}-${now}`
  });
  for (const tenantId of ["acme", "beta", "gamma"]) {
    for (let n = 1; n <= 4; n += 1) {
      const idempotencyKey = `${tenantId}-${n}`;
      queue.enqueue({ tenantId, idempotencyKey, kind: "report", payload: { n } });
    }
  }

  const served: Record<string, number> = { acme: 0, beta: 0, gamma: 0 };
  const rows = [
    "| Lease | Tenant | Job | acme | beta | gamma |",
    "| --- | --- | --- | --- | --- | --- |"
  ];
  for (let lease = 1; ; lease += 1) {
    now += 1_000;
    const granted = queue.lease("worker-1"); // (2)
    if (granted === undefined) break;
    const tenant = granted.item.tenantId!;
    served[tenant]! += 1;
    queue.complete(granted.leaseId);
    const counts = [served.acme, served.beta, served.gamma].join(" | ");
    rows.push(`| ${lease} | ${tenant} | ${granted.item.idempotencyKey} | ${counts} |`);
  }
  console.log(rows.join("\n"));
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();
