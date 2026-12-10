// RunAgentOptions: `rotDetector`. Inspects each tool result before the next model turn. The
// built-in detector flags a successful but empty result, and an unattended run stops instead of
// planning on it.
import { createContextRotDetector, runAgent, tool } from "@omega/core";

export async function main() {
  const searchOrders = tool({
    name: "search_orders",
    description: "Find orders for a customer email.",
    inputSchema: { email: "string" },
    execute: () => [] // (1)
  });
  const support = {
    name: "Support",
    instructions: "Find the order, then answer.",
    model: "openai:gpt-4o-mini",
    tools: [searchOrders]
  };
  return runAgent(support, "Where is my order? I am ana@example.com.", {
    rotDetector: createContextRotDetector() // (2)
  });
}

if (process.argv[1] === import.meta.filename) await main();
