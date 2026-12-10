// RunInput: `signal`. Aborting it rejects the run; a signal that is already aborted stops the run
// before any model call.
import { runAgent, tool } from "@omega/core";

export async function main() {
  const controller = new AbortController();
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      controller.abort(); // (1)
      return { orderId, status: "shipped" };
    }
  });
  const support = {
    name: "Support",
    instructions: "Call lookup_order.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder]
  };
  const input = "Where is order A-1042?";

  const cancelled = await runAgent(support, { input, signal: controller.signal }) // (2)
    .catch((error: Error) => error);
  const neverStarted = await runAgent(support, { input, signal: AbortSignal.abort() }) // (3)
    .catch((error: Error) => error);
  return { cancelled, neverStarted };
}

if (process.argv[1] === import.meta.filename) await main();
