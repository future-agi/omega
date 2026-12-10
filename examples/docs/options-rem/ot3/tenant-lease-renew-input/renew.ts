// TenantLeaseRenewInput: `store.renew(input)` moves the lease's expiry to nowMs + ttlMs while the
// owner and token are still current, and returns undefined once they are not. A renew never takes a
// tenant.
import { createTenantLeaseSqliteStore } from "@omega/core";

export function main() {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const lines: string[] = [];
  const lease = store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 1_000 })!;
  const renew = (ownerId: string, token: number, nowMs: number) => {
    const renewed = store.renew({ tenantId: "acme", ownerId, token, nowMs, ttlMs: 1_000 }); // (1)
    const outcome = renewed === undefined ? "refused" : `expires t=${renewed.expiresAtMs}`;
    lines.push(`t=${nowMs} ${ownerId} renews token ${token}: ${outcome}`);
  };

  renew("node-a", lease.token, 900); // (2)
  renew("node-a", lease.token, 2_500); // (3)
  renew("node-b", lease.token, 2_600); // (4)
  store.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: 3_600, ttlMs: 1_000 }); // token 2
  renew("node-a", lease.token, 3_700); // (5)
  store.close();
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
