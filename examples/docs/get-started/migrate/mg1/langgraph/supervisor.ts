// createSupervisor, ported. The supervisor and its experts are agents on one app. The supervisor's
// handoffs list names the experts, and each expert's list names the supervisor, so its model can hand
// the conversation back. app.run follows each handoff while fewer than maxHandoffs hops have run.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

const model = "openai:gpt-4o-mini";

const webSearch = tool({
  name: "web_search",
  description: "Search the web for information.",
  inputSchema: { query: "string" },
  execute: () =>
    "Headcounts of the FAANG companies in 2024: Meta 67,317; Apple 164,000; Amazon 1,551,000; " +
    "Netflix 14,000; Alphabet 181,269."
});
const sum = tool({
  name: "sum",
  description: "Add a list of numbers.",
  inputSchema: { numbers: { type: "array", items: { type: "number" } } },
  execute: ({ numbers }: { numbers: number[] }) => numbers.reduce((total, n) => total + n, 0)
});

export const supervisor = agent({
  id: "supervisor",
  name: "Supervisor",
  instructions:
    "You are a team supervisor managing a research expert and a math expert. For current events, " +
    "hand off to research_expert. For math problems, hand off to math_expert.",
  model,
  tools: [], // (1)
  handoffs: ["research_expert", "math_expert"] // (2)
});
export const researchExpert = agent({
  id: "research_expert",
  name: "Research expert",
  instructions:
    "You are a researcher with web search. Do no math. Hand your findings to supervisor.",
  model,
  tools: [webSearch],
  handoffs: ["supervisor"] // (3)
});
export const mathExpert = agent({
  id: "math_expert",
  name: "Math expert",
  instructions: "You are a math expert. Hand your result to supervisor.",
  model,
  tools: [sum],
  handoffs: ["supervisor"]
});

export async function main(maxHandoffs = 4) {
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [supervisor, researchExpert, mathExpert]
  });
  const result = await app.run(
    "supervisor",
    "What's the combined headcount of the FAANG companies in 2024?",
    { maxHandoffs } // (4)
  );
  const chain = (result.metadata?.handoffChain as string[] | undefined) ?? [result.agentId]; // (5)
  console.log(chain.join(" -> "));
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
