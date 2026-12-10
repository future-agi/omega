// TenantLeaseReleaseInput: `store.release(input)` expires the lease at once when the owner and token
// are current, and does nothing otherwise. The row stays, so the next owner gets the next token.
import { createTenantLeaseSqliteStore } from "@omega/core";

export function main() {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const lines: string[] = [];
  const holder = () => {
    const lease = store.read("acme");
    return `${lease?.ownerId} token ${lease?.token}, expires t=${lease?.expiresAtMs}`;
  };
  const lease = store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 30_000 })!;

  store.release({ tenantId: "acme", ownerId: "node-b", token: lease.token }); // (1)
  lines.push(`node-b releases: ${holder()}`);
  store.release({ tenantId: "acme", ownerId: "node-a", token: lease.token }); // (2)
  lines.push(`node-a releases: ${holder()}`);
  const next = store.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: 10, ttlMs: 30_000 });
  lines.push(`t=10 node-b acquires: token ${next?.token}`); // (3)
  store.release({ tenantId: "acme", ownerId: "node-a", token: lease.token }); // (4)
  lines.push(`node-a releases again: ${holder()}`);
  store.close();
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
