// RunAgentOptions: `syscallTable` and `syscallPrincipal`. Before a tool runs, the capabilities it
// declares are checked against the ones the principal holds. Each decision goes to an audit ledger.
import {
  capabilitySet,
  createSyscallTable,
  InMemoryOmegaAuditLogStore,
  runAgent,
  tool,
  type ToolPermissionGrant,
  type ToolPermissionRequirement,
  type ToolPermissionSurface
} from "@omega/core";

/** One declared requirement: the tool needs `grant` on `surface`. */
function needs(surface: ToolPermissionSurface, grant: ToolPermissionGrant) {
  const id = `${surface}.${grant}`;
  const requirement: ToolPermissionRequirement = {
    id,
    label: id,
    reason: id,
    surface,
    grants: [grant],
    scope: "app",
    risk: "low",
    duration: "per-call"
  };
  return requirement;
}

export async function main(withPrincipal = true) {
  const posted: string[] = [];
  const readTicket = tool({
    name: "read_ticket",
    description: "Read a support ticket by id.",
    inputSchema: { ticketId: "string" },
    annotations: { permissions: [needs("document", "read")] }, // (1)
    execute: ({ ticketId }: { ticketId: string }) => ({ ticketId, text: "Checkout fails." })
  });
  const postWebhook = tool({
    name: "post_webhook",
    description: "Post a message to the on-call channel.",
    inputSchema: { text: "string" },
    annotations: { permissions: [needs("network", "send")] },
    execute: ({ text }: { text: string }) => {
      posted.push(text);
      return { delivered: true };
    }
  });

  const auditLog = new InMemoryOmegaAuditLogStore(); // (2)
  const syscallTable = createSyscallTable({
    policy: { roles: [] },
    auditLog,
    grantsFor: () => capabilitySet([{ surface: "document", grants: ["read"] }]) // (3)
  });
  const support = {
    name: "Support desk",
    instructions: "Read the ticket, then notify on-call.",
    model: "openai:gpt-4o-mini",
    tools: [readTicket, postWebhook]
  };
  const principal = { id: "agent:support-desk", roles: [] };
  const result = await runAgent(support, "Ticket T-42 just came in.", {
    syscallTable,
    ...(withPrincipal ? { syscallPrincipal: principal } : {}) // (4)
  });

  const ledger = (await auditLog.list()).map((entry) => { // (5)
    const { decision, action, resource, resourceId } = entry.authorization;
    return `${decision} ${action} on ${resource} for ${resourceId}`;
  });
  return { result, posted, ledger, chain: await auditLog.verifyChain() };
}

if (process.argv[1] === import.meta.filename) await main();
