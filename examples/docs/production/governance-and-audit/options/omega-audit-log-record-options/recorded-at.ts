// OmegaAuditLogRecordOptions: `recordedAt` stamps an entry with a time you choose instead of now.
import { InMemoryOmegaAuditLogStore, authorizeOmegaOperation } from "@omega/core";

const policy = {
  roles: [{ role: "operator", grants: [{ resource: "release", actions: ["promote"] }] }]
};
const ana = { id: "user:ana", roles: ["operator"] };
const promote = (resourceId: string) =>
  authorizeOmegaOperation(ana, { action: "promote", resource: "release", resourceId }, policy);

export async function main() {
  const ledger = new InMemoryOmegaAuditLogStore();
  await ledger.record(promote("r-42")); // (1)
  await ledger.record(promote("r-41"), { recordedAt: "2026-09-25T09:00:00.000Z" }); // (2)

  const listed = (await ledger.list()).map((e) => `${e.recordedAt} ${e.authorization.resourceId}`);
  return { listed, chain: await ledger.verifyChain() }; // (3)
}

if (process.argv[1] === import.meta.filename) console.log(await main());
