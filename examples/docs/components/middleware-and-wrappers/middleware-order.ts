// Two middleware that only record when each of their hooks runs: before-hooks run in list order,
// after-hooks in reverse, so the first middleware in the list is the outermost.
import { runAgent, tool, type RuntimeMiddleware } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function main() {
  const calls: string[] = [];
  const recorder = (name: string): RuntimeMiddleware => ({
    name,
    beforeModel: (_request, { turn }) => { calls.push(`turn ${turn} ${name}.beforeModel`); },
    afterModel: (_response, { turn }) => { calls.push(`turn ${turn} ${name}.afterModel`); },
    beforeTool: (_call, { turn }) => { calls.push(`turn ${turn} ${name}.beforeTool`); },
    afterTool: (_result, { turn, state }) => { // (1)
      state.set(name, ((state.get(name) as number | undefined) ?? 0) + 1);
      calls.push(`turn ${turn} ${name}.afterTool`);
    }
  });
  await runAgent(
    {
      name: "Order support",
      instructions: "Call lookup_order, then answer.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?",
    { middleware: [recorder("first"), recorder("second")] } // (2)
  );
  for (const line of calls) console.log(line);
  return calls;
}

if (process.argv[1] === import.meta.filename) await main();
