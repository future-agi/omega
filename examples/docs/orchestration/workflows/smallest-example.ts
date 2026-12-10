// The smallest workflow: a tool step looks an order up, an agent step writes the reply, and an
// output step returns it. With no edges, defineWorkflow runs the steps in the order given.
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@omega/core";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({
      orderId,
      status: "delayed",
      eta: "4 October"
    })
  });
  const writer = {
    id: "reply-writer",
    name: "Reply writer",
    instructions: "Write a one-sentence reply to the customer.",
    model: "openai:gpt-4o-mini",
    tools: [] // (1)
  };

  const orderReply = defineWorkflow({
    name: "Order status reply",
    steps: [
      inputStep(),
      toolStep("lookup", lookupOrder, { arguments: { orderId: "{{input.orderId}}" } }), // (2)
      agentStep("reply", writer, {
        input: "Order {{nodes.lookup.content.orderId}} is {{nodes.lookup.content.status}}, " +
          "now due {{nodes.lookup.content.eta}}. Tell the customer."
      }),
      outputStep("final", { inputFrom: "nodes.reply.content" }) // (3)
    ]
  });

  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(orderReply, { orderId: "A-1042" });
  console.log(`${run.status}: ${run.steps.map((step) => step.nodeId).join(" -> ")}`);
  console.log(run.output);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
