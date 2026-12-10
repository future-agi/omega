// AuthorizeOmegaOperationOptions: the time, id and metadata a decision record carries.
import { InMemoryOmegaAuditLogStore, authorizeOmegaOperation } from "@omega/core";

const policy = {
  roles: [{ role: "operator", grants: [{ resource: "release", actions: ["promote"] }] }]
};
const ana = { id: "user:ana", roles: ["operator"] };
const request = { action: "promote", resource: "release", resourceId: "r-42" };

export async function main() {
  const plain = authorizeOmegaOperation(ana, request, policy);
  const stamped = authorizeOmegaOperation(ana, request, policy, {
    at: "2026-09-25T09:00:00.000Z", // (1)
    authorizationId: "change-7731", // (2)
    metadata: { ticket: "CHG-7731", approvedBy: "user:lee" } // (3)
  });

  const ledger = new InMemoryOmegaAuditLogStore();
  const entry = await ledger.record(stamped);
  return { plain, stamped, entry };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
