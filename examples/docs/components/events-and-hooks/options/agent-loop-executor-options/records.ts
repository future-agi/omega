// syscall and nestedFindings: an audited capability check on each privileged tool call, and a
// durable record of each member agent's answer.
import { createProviderFromModel, InMemoryOmegaAuditLogStore, tool } from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedNestedAgentRuntime,
  type ManagedTaskExecutionContext,
  type NestedMemberFinding
} from "@omega/core/harness-os-managed-agents";

const permission = (id: string, grant: "read" | "write") => ({
  id,
  label: id,
  surface: "document" as const,
  grants: [grant],
  scope: "account" as const,
  reason: `Needed to ${grant} orders.`,
  risk: "low" as const,
  duration: "per-call" as const
});

export async function main(ctx: ManagedTaskExecutionContext) {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: {
      approval: { mode: "never" },
      permissions: [permission("orders.read", "read")]
    },
    execute: () => ({ status: "delayed" })
  });
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: {
      approval: { mode: "never" },
      permissions: [permission("orders.refund", "write")]
    },
    execute: () => ({ refunded: true })
  });
  const askShipping = (nested: ManagedNestedAgentRuntime) =>
    tool({
      name: "ask_shipping",
      description: "Ask the shipping specialist.",
      inputSchema: { type: "object", properties: { question: { type: "string" } } },
      annotations: { readOnly: true, approval: { mode: "never" } },
      execute: async ({ question }: { question: string }) => {
        const member = await nested.run({
          agentId: "shipping",
          name: "Shipping specialist",
          instructions: "Answer shipping questions.",
          input: question,
          toolNames: [],
          sessionId: "shipping-1"
        });
        return { answer: String(member.content) };
      }
    });

  const auditLog = new InMemoryOmegaAuditLogStore();
  const findings: NestedMemberFinding[] = [];
  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel("openai:gpt-4o-mini"),
    buildTools: (_provider, _spec, _context, nested) => [
      lookupOrder,
      refundOrder,
      askShipping(nested)
    ],
    syscall: {
      auditLog, // (1)
      policy: { roles: [], defaultDecision: "deny" },
      grantsFor: () => ({ capabilities: [{ surface: "document", grants: ["read"] }] }) // (2)
    },
    nestedFindings: { record: (finding) => void findings.push(finding) } // (3)
  });
  const outcome = await executor.executeTask(ctx);

  const decisions = (await auditLog.list()).map((entry) => entry.authorization);
  decisions.sort((a, b) => String(a.resourceId).localeCompare(String(b.resourceId)));
  for (const { action, resourceId, decision } of decisions) {
    console.log(`audit: ${decision} ${action} for ${resourceId}`);
  }
  for (const step of outcome.kind === "completed" ? outcome.result.stepResults : []) {
    console.log(`step ${step.command[0]}: ${step.status}`);
  }
  for (const finding of findings) {
    console.log(`finding: ${finding.agentId} ${finding.status}, "${finding.finalMessage}"`);
  }
  return { outcome, auditLog, findings };
}
