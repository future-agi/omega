// "Agents asking agents": the trip planner asks the travel desk, which answers from its own memory.
// Run it on OpenAI with OPENAI_API_KEY set: node --import tsx examples/docs/how-to/multi-agent/ask-agent/agents-asking-agents.ts
import { agent, createOmega, createProviderFromModel, InMemoryMemoryStore, type AskAgentResult, type ModelProvider } from "@omega/core";

export async function createExample(provider: ModelProvider) {
  const memory = new InMemoryMemoryStore();
  await memory.put({
    scope: "agent", agentId: "travel-desk", kind: "semantic", tags: [], importance: 0.9,
    content: "Rowan Vale prefers aisle seats and the 7:40 train to Lisbon."
  });

  const planner = agent({
    id: "trip-planner",
    name: "Trip Planner",
    instructions: "Plan trips. Ask the travel desk about a traveller's preferences.",
    model: "openai:gpt-4o-mini"
  });
  const desk = agent({
    id: "travel-desk",
    name: "Travel Desk",
    description: "Knows each traveller's seat and train preferences.",
    instructions: "Answer from your notes.",
    model: "openai:gpt-4o-mini",
    memory: { enabled: true, scopes: ["agent"] }, // (1)
    askPolicy: { from: ["trip-planner"] } // (2)
  });
  return createOmega({ providers: [provider], memory, agents: [planner, desk] }); // (3)
}

export async function main(provider: ModelProvider = createProviderFromModel("openai:gpt-4o-mini")) {
  const app = await createExample(provider);
  const result = await app.run("trip-planner", "Book Rowan Vale's usual trip to Lisbon.");
  const call = result.toolResults.find((toolResult) => toolResult.name === "ask_agent");
  const ask = call?.content as AskAgentResult | undefined;
  console.log(`asked: ${ask?.agent.name}`);
  console.log(`status: ${ask?.status}`);
  console.log(`answer: ${ask?.answer}`);
  console.log(`reply: ${String(result.content)}`);
  return { result, ask };
}

if (process.argv[1] === import.meta.filename) await main();
