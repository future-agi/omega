// TenantLeaseAcquireInput: `store.acquire(input)` takes a tenant that is free, expired or already
// this owner's, under a new token, and returns undefined while another owner's lease is live. The
// store decides "expired" with the `nowMs` you pass, never with a clock of its own.
import { createTenantLeaseSqliteStore, TenantLeaseError } from "@omega/core";

export function main() {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const lines: string[] = [];
  const take = (ownerId: string, nowMs: number) => {
    const lease = store.acquire({ tenantId: "acme", ownerId, nowMs, ttlMs: 1_000 }); // (1)
    const outcome = lease === undefined
      ? "refused"
      : `token ${lease.token}, expires t=${lease.expiresAtMs}, handovers ${lease.handoverCount}`;
    lines.push(`t=${nowMs} ${ownerId}: ${outcome}`);
  };

  take("node-a", 0); // (2)
  take("node-b", 500); // (3)
  take("node-a", 600); // (4)
  take("node-b", 1_600); // (5)
  try {
    store.acquire({ tenantId: "acme corp", ownerId: "node-a", nowMs: 0, ttlMs: 1_000 }); // (6)
  } catch (error) {
    lines.push(`tenant "acme corp": ${(error as TenantLeaseError).code}`);
  }
  store.close();
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
