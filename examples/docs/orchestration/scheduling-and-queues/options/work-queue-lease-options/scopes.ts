// WorkQueueLeaseOptions and ListWorkFilter: a worker can lease only jobs of one `kind` or one
// `tenantId`; `list` reads jobs by state, tenant and kind. `now` overrides the clock for one call.
import { createWorkQueue } from "@omega/core";

export async function main() {
  const queue = createWorkQueue({ now: () => 0 });
  queue.enqueue({ tenantId: "acme", idempotencyKey: "a1", kind: "pdf", payload: {} });
  queue.enqueue({ tenantId: "acme", idempotencyKey: "a2", kind: "email", payload: {} });
  queue.enqueue({ tenantId: "beta", idempotencyKey: "b1", kind: "email", payload: {} });

  const betaEmail = queue.lease("mailer", { kind: "email", tenantId: "beta" })!; // (1)
  const acmeEmail = queue.lease("mailer", { kind: "email" })!;
  const noMoreEmail = queue.lease("mailer", { kind: "email" });
  queue.complete(betaEmail.leaseId, { now: 5 }); // (2)

  const keys = (items: readonly { idempotencyKey: string }[]) => items.map((i) => i.idempotencyKey);
  return {
    leased: [betaEmail.item.idempotencyKey, acmeEmail.item.idempotencyKey],
    noMoreEmail,
    queued: keys(queue.list({ state: "queued" })), // (3)
    acme: keys(queue.list({ tenantId: "acme" })),
    emailDone: keys(queue.list({ kind: "email", state: "done" })),
    events: queue.listEvents().map((e) => `${e.type}@${e.at}`)
  };
}

if (process.argv[1] === import.meta.filename) await main();
