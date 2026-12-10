// ToolEvidencePolicy: what evidence a tool's calls should leave. The runtime records the policy; it
// does not redact or trim results because of it.
import { runAgent, tool, type AgentContractPolicy } from "@omega/core";

export function createLookup(required: boolean) {
  return tool({
    name: "lookup_customer",
    description: "Look up a customer's contact details.",
    inputSchema: { customerId: "string" },
    annotations: {
      readOnly: true,
      risk: "high",
      evidence: {
        required, // (1)
        kinds: ["argument_keys", "content_preview"], // (2)
        maxPreviewChars: 20, // (3)
        redact: ["emails"] // (4)
      }
    },
    execute: ({ customerId }: { customerId: string }) => ({
      customerId,
      email: "ada@example.com",
      notes: "Prefers email. Renewal due in March."
    })
  });
}

export async function main({ required = true, contractPolicy }: {
  required?: boolean;
  contractPolicy?: AgentContractPolicy;
} = {}) {
  return runAgent(
    {
      name: "Support agent",
      instructions: "Look customers up.",
      model: "openai:gpt-4o-mini",
      tools: [createLookup(required)]
    },
    "How do I reach customer C-9?",
    {
      approveTool: () => ({ approved: true }),
      ...(contractPolicy !== undefined ? { contractPolicy } : {})
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
