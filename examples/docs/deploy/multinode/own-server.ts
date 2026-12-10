// Use the lease plane inside your own server: take a tenant's lease before a turn, and commit the
// turn's result through a fenced write that the store refuses once the tenant has moved.
import {
  agent,
  createTenantAdmission,
  createTenantLeaseManager,
  createTenantLeaseSqliteStore,
  runAgent,
  type OmegaAgent,
  type TenantAdmission
} from "@omega/core";

/** One node: the lease store every node shares, this node's leases, and its admission check. */
export function openNode(databasePath: string, nodeId: string, ttlMs = 30_000) {
  const store = createTenantLeaseSqliteStore({ databasePath }); // (1)
  const manager = createTenantLeaseManager({ store, ownerId: nodeId, ttlMs }); // (2)
  const admission = createTenantAdmission({ manager });
  manager.startHeartbeat(); // (3)
  const close = () => {
    manager.close(); // (4)
    store.close();
  };
  return { admission, manager, close };
}

/** Answer one message for a tenant; commit the answer only while this node owns the tenant. */
export async function serveTurn(
  admission: TenantAdmission,
  desk: OmegaAgent,
  tenantId: string,
  message: string
) {
  const tenant = admission.admit(tenantId); // (5)
  const result = await runAgent(desk, message);
  return tenant.write({ message, answer: result.content }); // (6)
}

export async function main(databasePath = ":memory:") {
  const desk = agent({ name: "Desk", instructions: "Answer billing questions.", model: "echo" });
  const node = openNode(databasePath, "node-a");
  try {
    const entry = await serveTurn(node.admission, desk, "acme", "Where is my invoice?");
    console.log(`acme, token ${entry.token}: ${JSON.stringify(entry.payload)}`);
    return entry;
  } finally {
    node.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
