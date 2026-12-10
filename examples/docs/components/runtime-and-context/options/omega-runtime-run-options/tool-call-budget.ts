// OmegaRuntimeRunOptions: `toolCallBudget`, one tool-call cap that your code holds and several runs
// share.
// Each turn claims its planned calls, and calls the budget does not admit get a failed result.
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool,
  type RuntimeToolCallBudget
} from "@omega/core";

function sharedBudget(total: number): RuntimeToolCallBudget {
  let remaining = total;
  return {
    claim(requested) { // (1)
      const admitted = Math.min(requested, remaining);
      remaining -= admitted;
      return { admitted, remaining };
    }
  };
}

export async function main() {
  const searched: string[] = [];
  const search = tool({
    name: "search",
    description: "Search the catalogue.",
    inputSchema: { query: "string" },
    execute: ({ query }: { query: string }) => {
      searched.push(query);
      return { query, hits: 1 };
    }
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(search)
  });
  const agent = {
    id: "shop",
    name: "Shop",
    instructions: "Search.",
    model: provider.id,
    tools: ["search"]
  };
  const budget = sharedBudget(3); // (2)
  const options = { toolCallBudget: budget };
  const first = await runtime.run(agent, { input: "Find lamps and chairs." }, options);
  const second = await runtime.run(agent, { input: "Find desks and rugs." }, options); // (3)
  for (const call of [...first.toolResults, ...second.toolResults]) {
    console.log(`${call.name}: ${call.ok ? JSON.stringify(call.content) : call.error}`);
  }
  console.log(`ran: ${searched.join(", ")}`);
  return { first, second, searched };
}

if (process.argv[1] === import.meta.filename) await main();
