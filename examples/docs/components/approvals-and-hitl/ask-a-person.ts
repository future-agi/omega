// Wait for a person: the handler returns a promise, and the run waits until someone decides.
import {
  runAgent,
  tool,
  type ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolApprovalRequest
} from "@omega/core";

export function createReviewQueue(notify: (request: ToolApprovalRequest) => void) {
  const waiting = new Map<string, (decision: ToolApprovalDecision) => void>();
  const approveTool: ToolApprovalHandler = (request) =>
    new Promise((resolve) => { // (1)
      waiting.set(request.id, resolve);
      notify(request); // (2)
    });
  const decide = (approvalId: string, decision: ToolApprovalDecision) => { // (3)
    waiting.get(approvalId)?.(decision);
    waiting.delete(approvalId);
  };
  return { approveTool, decide };
}

export const wireMoney = tool({
  name: "wire_money",
  description: "Wire money to a supplier.",
  inputSchema: { supplier: "string", amountUsd: "number" },
  annotations: { risk: "critical" },
  execute: ({ supplier, amountUsd }: { supplier: string; amountUsd: number }) => ({
    supplier,
    paidUsd: amountUsd
  })
});

export async function main(queue: ReturnType<typeof createReviewQueue>, signal?: AbortSignal) {
  return runAgent(
    {
      name: "Payables agent",
      instructions: "Pay suppliers when asked.",
      model: "openai:gpt-4o-mini",
      tools: [wireMoney]
    },
    "Pay Acme $1,200.",
    { approveTool: queue.approveTool, run: signal !== undefined ? { signal } : {} } // (4)
  );
}

if (process.argv[1] === import.meta.filename) {
  const queue = createReviewQueue((request) => {
    console.log(`waiting for a person: ${request.toolName} ${JSON.stringify(request.arguments)}`);
    setTimeout(() => queue.decide(request.id, { approved: false, reason: "Nobody is on duty." }), 1000);
  });
  await main(queue);
}
