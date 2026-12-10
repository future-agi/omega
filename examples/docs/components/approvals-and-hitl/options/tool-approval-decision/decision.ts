// ToolApprovalDecision: approve or refuse, with an optional reason, reviewer and metadata.
import { InMemoryTraceSink, runAgent, tool, type ToolApprovalHandler } from "@omega/core";

export const sendEmail = tool({
  name: "send_email",
  description: "Send an email to a customer.",
  inputSchema: { to: "string", body: "string" },
  annotations: { approval: { mode: "always" } },
  execute: ({ to }: { to: string; body: string }) => ({ sent: to })
});

export const reviewer: ToolApprovalHandler = (request) => {
  if (String(request.arguments.to).endsWith("@example.com")) {
    return {
      approved: true, // (1)
      reason: "Internal address.",
      reviewerId: "ops-lead",
      metadata: { ticket: "OPS-12" }
    };
  }
  return {
    approved: false,
    reason: "Ask the customer to confirm their address first.", // (2)
    reviewerId: "ops-lead",
    metadata: { declineCause: "denied" } // (3)
  };
};

export async function main(approveTool: ToolApprovalHandler = reviewer) {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Mailer",
      instructions: "Send the emails you are asked to.",
      model: "openai:gpt-4o-mini",
      tools: [sendEmail]
    },
    "Email ada@example.com and bob@elsewhere.test.",
    { approveTool, trace }
  );
  return { result, trace };
}

if (process.argv[1] === import.meta.filename) await main();
