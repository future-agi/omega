// Before (LangGraph.js v1 with @langchain/langgraph-supervisor): a supervisor that routes to a
// research expert and a math expert, for "Supervisors and swarms" on
// docs/public-docs/get-started/migrate/from-langgraph.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against the package README,
// https://github.com/langchain-ai/langgraphjs/tree/main/libs/langgraph-supervisor

import { tool } from "@langchain/core/tools";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { createSupervisor } from "@langchain/langgraph-supervisor";
import { ChatOpenAI } from "@langchain/openai";
import * as z from "zod";

const model = new ChatOpenAI({ model: "gpt-4o-mini" });

const webSearch = tool(
  () =>
    "Headcounts of the FAANG companies in 2024: Meta 67,317; Apple 164,000; Amazon 1,551,000; " +
    "Netflix 14,000; Alphabet 181,269.",
  {
    name: "web_search",
    description: "Search the web for information.",
    schema: z.object({ query: z.string() })
  }
);
const sum = tool(({ numbers }) => numbers.reduce((total, n) => total + n, 0), {
  name: "sum",
  description: "Add a list of numbers.",
  schema: z.object({ numbers: z.array(z.number()) })
});

const researchExpert = createReactAgent({
  llm: model,
  tools: [webSearch],
  name: "research_expert",
  prompt: "You are a researcher with web search. Do no math."
});
const mathExpert = createReactAgent({
  llm: model,
  tools: [sum],
  name: "math_expert",
  prompt: "You are a math expert."
});

export async function main() {
  const supervisor = createSupervisor({
    agents: [researchExpert, mathExpert],
    llm: model,
    prompt:
      "You are a team supervisor managing a research expert and a math expert. For current " +
      "events, use research_expert. For math problems, use math_expert."
  }).compile();

  const question = "What's the combined headcount of the FAANG companies in 2024?";
  const result = await supervisor.invoke({ messages: [{ role: "user", content: question }] });
  console.log(result.messages.at(-1)?.content);
  return result;
}
