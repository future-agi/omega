// When the ledger cannot record a decision, the call it decides does not run, and the run fails.
import {
  InMemoryOmegaAuditLogStore,
  capabilitySet,
  createSyscallTable,
  runAgent,
  type OmegaAuditLogStore
} from "@omega/core";
import { outbox, postWebhook, readTicket } from "./tools.ts";

export async function main() {
  const memory = new InMemoryOmegaAuditLogStore();
  const failing: OmegaAuditLogStore = {
    record: async () => {
      throw new Error("audit disk full"); // (1)
    },
    get: (id) => memory.get(id),
    list: (filter) => memory.list(filter)
  };
  const syscallTable = createSyscallTable({
    policy: { roles: [] },
    auditLog: failing,
    grantsFor: () => capabilitySet([{ surface: "network", grants: ["send"] }])
  });
  const agent = {
    name: "Support desk",
    instructions: "Notify on-call with post_webhook.",
    model: "openai:gpt-4o-mini",
    tools: [readTicket, postWebhook]
  };
  const principal = { id: "agent:support-desk", roles: [] };
  const outcome = await runAgent(agent, "Ticket T-42 just came in.", {
    syscallTable,
    syscallPrincipal: principal
  }).then(
    () => "finished",
    (error: Error) => `rejected: ${error.message}` // (2)
  );
  console.log(`run: ${outcome}`);
  console.log(`webhook posts: ${outbox.length}`);
  return { outcome, posts: outbox.length };
}

if (process.argv[1] === import.meta.filename) await main();
