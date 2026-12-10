// The code behind "Export traces to OTLP". Each `### Step` on the page includes one range of this
// file. Nothing in it names the collector: the OTEL_* environment variables do.
import { closeDefaultTraceEgress, runAgent, teeWithDefaultTraceEgress, tool } from "@omega/core";
import type { TraceSink } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export const orderDesk = {
  id: "order-desk",
  name: "Order desk",
  instructions: "Call lookup_order, then answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [lookupOrder]
};

// Step 2: run the agent as usual. With no `trace` option, the environment decides where traces go.
export async function main(question = "Where is order A-1042?") {
  const result = await runAgent(orderDesk, question);
  console.log(`answer: ${result.content}`);
  return result;
}

// Step 3: in a server, send what is still queued before the process stops.
export async function shutdown() {
  await closeDefaultTraceEgress();
}

// Variation: keep a sink of your own, and add the exporter beside it.
export async function runWithMySink(mine: TraceSink, question = "Where is order A-1042?") {
  return runAgent(orderDesk, question, { trace: teeWithDefaultTraceEgress(mine) });
}
