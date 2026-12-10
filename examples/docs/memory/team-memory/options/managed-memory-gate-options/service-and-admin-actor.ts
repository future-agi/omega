// service and adminActor: back the gate with a managed memory service so there is one set of
// grants, persisted with the service. adminActor is the principal the gate provisions nodes and
// grants as, so it must be one of the service's super-admins.
import {
  ManagedMemoryError,
  createManagedMemoryGate,
  createManagedMemoryService,
  createMemoryEventLog,
  createMemoryScopeTree
} from "@omega/memory";

export async function main() {
  const eventLog = createMemoryEventLog();
  const service = createManagedMemoryService({
    eventLog,
    tree: createMemoryScopeTree(),
    superAdminIds: ["memory-gate"] // (1)
  });
  const gate = createManagedMemoryGate({ eventLog, service }); // (2)
  gate.grant("org:acme/team:ops/agent:bot", "bot", ["read", "write"]);
  gate.grant("ticket-4411", "bot", ["read"]); // (3)

  const stranger = createManagedMemoryGate({ eventLog, service, adminActor: "ops-console" });
  let refused = "allowed";
  try {
    stranger.grant("org:acme/team:ops/agent:bot", "eve", ["read"]); // (4)
  } catch (error) {
    if (!(error instanceof ManagedMemoryError)) throw error;
    refused = error.code;
  }
  return {
    authority: gate.policyAuthority,
    serviceSees: service.evaluateAccess("bot", "org:acme/team:ops/agent:bot", "write").allowed,
    nodes: service.listTree().map((row) => row.path),
    refused
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
