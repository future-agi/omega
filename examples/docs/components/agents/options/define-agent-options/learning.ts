// DefineAgentOptions: `learning`. With no policy the learning engine records candidate items from a
// run's tool results; "off" records nothing. The presets expand to full policies on the spec.
import { agent, runAgent, tool } from "@omega/core";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const base = {
    name: "Support",
    instructions: "Call lookup_order, then answer.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder]
  };

  const question = "Where is order A-1042?";
  const unset = await runAgent(base, question); // (1)
  const off = await runAgent({ ...base, learning: "off" as const }, question); // (2)
  const reviewed = agent({ ...base, learning: "reviewed" }); // (3)
  return { unset, off, reviewedPolicy: reviewed.spec.learning };
}

if (process.argv[1] === import.meta.filename) await main();
