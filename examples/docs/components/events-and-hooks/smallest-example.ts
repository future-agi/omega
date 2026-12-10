// A trace sink is any object with a `record(event)` method. The runtime calls it for every event of
// every run, in order, and waits for it. This one prints the run's lifecycle and skips the rest.
import { runAgent, tool, type TraceEvent } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

const WATCH = new Set([
  "run.started",
  "model.requested",
  "tool.started",
  "tool.finished",
  "run.finished"
]);

export async function main() {
  const lines: string[] = [];
  const printer = {
    record(event: TraceEvent) { // (1)
      if (!WATCH.has(event.kind)) return;
      const name = typeof event.data.name === "string" ? ` ${event.data.name}` : "";
      lines.push(`${event.kind}${name}`);
    }
  };
  const result = await runAgent(
    {
      name: "Order support",
      instructions: "Call lookup_order, then answer.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?",
    { trace: printer } // (2)
  );
  for (const line of lines) console.log(line);
  console.log(`answer: ${result.content}`);
  return { result, lines };
}

if (process.argv[1] === import.meta.filename) await main();
