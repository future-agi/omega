// RunAgentOptions: `contractPolicy` with a policy of your own. parseAgentContractPolicy reads one
// from JSON, such as a file checked in beside the agent, and refuses a field or a value it does not
// know.
import {
  InMemoryTraceSink,
  parseAgentContractPolicy,
  runAgent,
  tool,
  type ToolRiskLevel
} from "@omega/core";

export const supportPolicy = parseAgentContractPolicy({
  id: "support-release",
  name: "Support release policy",
  allowedSandboxModes: ["local", "docker"], // (1)
  maxRisk: "high", // (2)
  requireApprovalAtOrAbove: "medium",
  deniedDataClasses: ["payment_card"], // (3)
  waivers: [
    {
      code: "policy.data_class_denied", // (4)
      reason: "Card numbers are masked before the tool sees them.",
      approvedBy: "security-review",
      expiresAt: "2099-01-01T00:00:00Z"
    }
  ]
});

export async function main(
  workspace: string,
  gated = false,
  approvalRiskThreshold: ToolRiskLevel = "medium"
) {
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order.",
    inputSchema: { orderId: "string" },
    annotations: {
      risk: "medium",
      dataClasses: ["payment_card"],
      ...(gated ? { approval: { mode: "on-risk" as const } } : {}) // (5)
    },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, refunded: true })
  });
  const support = {
    name: "Support",
    instructions: "Refund orders when asked.",
    model: "openai:gpt-4o-mini",
    tools: [refundOrder],
    sandbox: { mode: "local" as const, root: workspace }
  };
  const trace = new InMemoryTraceSink();
  const result = await runAgent(support, "Refund order A-1042.", {
    contractPolicy: supportPolicy,
    approvalRiskThreshold, // (6)
    trace
  });
  const verdict = trace.events.find((event) => event.kind === "agent.contract.policy.evaluated");
  return { result, verdict: verdict?.data.policy };
}

if (process.argv[1] === import.meta.filename) await main(process.cwd());
