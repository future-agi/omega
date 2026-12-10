// The pause-in-a-tool-step workflow as a module that Studio loads: `omega dev --workflow ./refund-flow.ts`.
// Studio runs it through the exported app, so the run has the tool that the step calls.
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowInterrupt } from "@omega/core";

const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order once a person says yes.",
  inputSchema: { order: "string", amount: "number" },
  execute: ({ order, amount }: { order: string; amount: number }) => {
    const answer = workflowInterrupt({ question: `Refund ${amount} USD for ${order}?`, order });
    return answer === "yes" ? { refunded: true, order, amount } : { refunded: false };
  }
});

export const workflow = defineWorkflow({
  name: "Refund with a check",
  steps: [
    inputStep(),
    toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }),
    outputStep("final", { inputFrom: "nodes.refund.content" })
  ]
});

export const app = createOmega({ tools: [refundOrder] });

export async function main() {
  const parked = await app.runWorkflow(workflow, { order: "A-1042" });
  return { status: parked.status, waiting: (parked.output as { waiting: { resumeKey: string; input: unknown } }).waiting };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
