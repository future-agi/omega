// A finance team's shared memory: a scope tree (org, team, one node per agent), grants on the
// nodes, writes checked against those grants, and a read that shows only what a grant reaches.
import {
  ManagedMemoryError,
  createManagedMemoryService,
  createMemoryEventLog,
  createMemoryScopeTree
} from "@omega/memory";

export async function main() {
  const admin = "admin@acme";
  const service = createManagedMemoryService({
    eventLog: createMemoryEventLog(), // (1)
    tree: createMemoryScopeTree(),
    superAdminIds: [admin] // (2)
  });

  const team = "org:acme/team:finance";
  const apBot = `${team}/agent:ap-bot`;
  const auditBot = `${team}/agent:audit-bot`;
  for (const path of ["org:acme", team, apBot, auditBot]) service.addNode(admin, { path });
  service.grant(admin, team, "dana", ["read", "write"], { inherited: true }); // (3)
  service.grant(admin, team, "ap-bot", ["read"]);
  service.grant(admin, apBot, "ap-bot", ["read", "write"]);

  service.write({ id: "dana" }, team, {
    kind: "lesson",
    content: { text: "Quarter close is on the 3rd business day." }
  });
  service.write({ id: "ap-bot", kind: "agent" }, apBot, {
    kind: "observe",
    content: { text: "INV-204 for 62,000 USD was paid with one approver." }
  });
  service.write({ id: "dana" }, auditBot, {
    kind: "observe",
    content: { text: "3 of 40 invoices over 50,000 USD had one approver." }
  });

  const view = service.read("ap-bot", { node: team }); // (4)
  for (const entry of view.entries) console.log(`ap-bot sees ${entry.scopeId}: ${entry.text}`);
  try {
    service.read("ap-bot", { node: auditBot }); // (5)
  } catch (error) {
    if (!(error instanceof ManagedMemoryError)) throw error;
    console.log(`${error.code}: ${error.message}`);
  }
  const decision = service.evaluateAccess("dana", auditBot, "write");
  console.log(`dana may write ${decision.node}: ${decision.allowed}, ${decision.reason}`);
  return { view, tree: service.listTree() };
}

if (process.argv[1] === import.meta.filename) await main();
