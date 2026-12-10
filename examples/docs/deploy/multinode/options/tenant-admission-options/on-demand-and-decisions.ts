// `acquireOnDemand` decides whether a node takes a free tenant it is asked about; `onDecision`
// sees every admission decision, which is where metrics and logs attach.
import {
  createTenantAdmission,
  createTenantLeaseManager,
  createTenantLeaseSqliteStore,
  TenantLeaseError,
  type TenantAdmissionDecision
} from "@omega/core";

export async function main() {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const decisions: TenantAdmissionDecision[] = [];
  const onDemand = createTenantAdmission({
    manager: createTenantLeaseManager({ store, ownerId: "node-a" }), // (1)
    onDecision: (decision) => decisions.push(decision) // (2)
  });
  const assignedOnly = createTenantAdmission({
    manager: createTenantLeaseManager({ store, ownerId: "node-b" }),
    acquireOnDemand: false, // (3)
    onDecision: (decision) => decisions.push(decision)
  });

  onDemand.admit("acme");
  const refuse = (tenantId: string) => {
    try {
      assignedOnly.admit(tenantId);
    } catch (error) {
      return (error as TenantLeaseError).code;
    }
    return "admitted";
  };
  console.log(`node-b, acme (held by node-a): ${refuse("acme")}`);
  console.log(`node-b, globex (free): ${refuse("globex")}`);
  for (const decision of decisions) {
    const reason = decision.reason === undefined ? "" : ` (${decision.reason})`;
    console.log(`decision: ${decision.ownerId} ${decision.tenantId} ${decision.admitted}${reason}`);
  }
  store.close();
  return { decisions };
}

if (process.argv[1] === import.meta.filename) await main();
