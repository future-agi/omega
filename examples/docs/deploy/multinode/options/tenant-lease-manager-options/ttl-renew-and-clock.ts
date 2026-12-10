// How long a lease lasts (`ttlMs`), how it is kept alive (`renewIntervalMs`), whose clock decides
// (`clock`), and how a node learns it lost a tenant (`onFenced`). A test clock makes it exact.
import {
  createTenantLeaseManager,
  createTenantLeaseSqliteStore,
  TenantLeaseError
} from "@omega/core";

export async function main() {
  let now = 0;
  const lost: string[] = [];
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const nodeA = createTenantLeaseManager({
    store,
    ownerId: "node-a", // (1)
    ttlMs: 1_000, // (2)
    renewIntervalMs: 300, // (3)
    clock: () => now, // (4)
    onFenced: (tenantId, reason) => lost.push(`${tenantId}: ${reason}`) // (5)
  });
  const nodeB = createTenantLeaseManager({
    store,
    ownerId: "node-b",
    ttlMs: 1_000,
    clock: () => now
  });
  const ask = () => nodeB.tryAcquire("acme")?.token ?? "refused";

  nodeA.acquire("acme");
  now = 900;
  nodeA.renewAll(); // what the heartbeat does every renewIntervalMs
  now = 1_000;
  console.log(`t=1000, after a renew at t=900: node-b asks for acme: ${ask()}`);
  now = 1_900;
  console.log(`t=1900, no renew since: node-b asks for acme: ${ask()}`);
  try {
    nodeA.write("acme", { note: "late" });
  } catch (error) {
    console.log(`node-a writes: ${(error as TenantLeaseError).code}`);
  }
  console.log(`node-a's onFenced: ${lost.join("; ")}`);
  store.close();
  return { lost };
}

if (process.argv[1] === import.meta.filename) await main();
