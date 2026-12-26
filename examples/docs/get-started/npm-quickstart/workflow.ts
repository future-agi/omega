import {
  agentStep,
  createOmega,
  defineWorkflow,
  EchoModelProvider,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";

const checkRefund = tool({
  name: "check_refund",
  description: "Decide whether a refund needs a person.",
  inputSchema: { order: "string", amount: "number" },
  execute: ({ order, amount }: { order: string; amount: number }) => ({
    order,
    decision: amount <= 100 ? "pay now" : "ask a person",
  }),
});

export const workflow = defineWorkflow({
  id: "refunds",
  name: "Refund desk",
  metadata: {
    inputSchema: {
      type: "object",
      properties: { order: { type: "string" }, amount: { type: "number" } },
      required: ["order", "amount"],
    },
  },
  steps: [
    inputStep(),
    toolStep("check", checkRefund, {
      arguments: { order: "{{input.order}}", amount: "{{input.amount}}" },
    }),
    agentStep(
      "reply",
      {
        id: "writer",
        name: "Writer",
        instructions: "Tell the customer what happens next.",
        model: "echo",
        tools: [],
      },
      { input: "Order {{nodes.check.content.order}}: {{nodes.check.content.decision}}" },
    ),
    outputStep("answer", { inputFrom: "nodes.reply.content" }),
  ],
});

export const app = (studio: Record<string, unknown> = {}) =>
  createOmega({ ...studio, providers: [new EchoModelProvider()] });
