// CreateSyscallTableOptions: `policy` grants a capability to every principal with a role, `nowIso`
// stamps each decision, and `recordUnprivileged` puts calls of tools that declare nothing in the
// ledger too.
import {
  capabilitySet,
  createSyscallTable,
  InMemoryOmegaAuditLogStore,
  runAgent,
  tool,
  type ToolPermissionRequirement
} from "@omega/core";

const sendOnNetwork: ToolPermissionRequirement = {
  id: "network.send",
  label: "Send email",
  reason: "Emails the customer.",
  surface: "network",
  grants: ["send"],
  scope: "app",
  risk: "low",
  duration: "per-call"
};

export async function main(recordUnprivileged = true) {
  const lookupOrder = tool({
    name: "lookup_order", // (1)
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const emailCustomer = tool({
    name: "email_customer",
    description: "Email the customer.",
    inputSchema: { text: "string" },
    annotations: { permissions: [sendOnNetwork] },
    execute: () => ({ sent: true })
  });

  const auditLog = new InMemoryOmegaAuditLogStore();
  const syscallTable = createSyscallTable({
    policy: {
      roles: [{ role: "notifier", grants: [{ resource: "network", actions: ["send"] }] }] // (2)
    },
    auditLog,
    grantsFor: () => capabilitySet([]), // (3)
    nowIso: () => "2026-09-25T09:00:00.000Z", // (4)
    recordUnprivileged // (5)
  });
  const support = {
    name: "Support",
    instructions: "Look up the order, then email the customer.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder, emailCustomer]
  };
  const result = await runAgent(support, "Tell the customer where order A-1042 is.", {
    syscallTable,
    syscallPrincipal: { id: "agent:support", roles: ["notifier"] } // (6)
  });

  const ledger = (await auditLog.list()).map((entry) => {
    const { decision, action, resource, resourceId, matchedRole } = entry.authorization;
    const what = `${decision} ${action} on ${resource} for ${resourceId}`;
    return `${entry.recordedAt} ${what} (${matchedRole})`;
  });
  return { result, ledger };
}

if (process.argv[1] === import.meta.filename) await main();
