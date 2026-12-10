// onModelStreamEvent is the one run hook app.run and runAgent accept. It receives each model-stream
// event as it arrives, with the turn it belongs to.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({ name: "Order support", instructions: "Look orders up.", model, tools: [lookupOrder] })
    ]
  });

  const lines: string[] = [];
  let text = "";
  await app.run("Where is order A-1042?", {
    onModelStreamEvent: (event, context) => {
      if (event.kind === "model.stream.tool_call" && event.toolCall !== undefined) {
        lines.push(`turn ${context.turn}: calls ${event.toolCall.name}`); // (1)
      } else if (event.kind === "model.stream.delta" && typeof event.content === "string") {
        text += event.content; // (2)
      } else if (event.kind === "model.stream.completed" && text.length > 0) {
        lines.push(`turn ${context.turn}: ${text}`);
      }
    }
  });
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
