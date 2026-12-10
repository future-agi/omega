// The LangChain quickstart agent, ported: createAgent becomes an agent object run with runAgent, and
// the Zod-schema tool becomes tool() with a JSON Schema input. Same tool name, same question.
import { runAgent, tool } from "@omega/core";

export const getWeather = tool({
  name: "get_weather",
  description: "Get the weather for a given city",
  inputSchema: {
    city: { type: "string", description: "The city to get the weather for" } // (1)
  },
  execute: ({ city }: { city: string }) => `It's always sunny in ${city}!` // (2)
});

export async function main() {
  const result = await runAgent(
    {
      name: "Weather agent",
      instructions: "Answer weather questions. Use get_weather.", // (3)
      model: "openai:gpt-4o-mini", // (4)
      tools: [getWeather]
    },
    "What's the weather in San Francisco?" // (5)
  );
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`); // (6)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
