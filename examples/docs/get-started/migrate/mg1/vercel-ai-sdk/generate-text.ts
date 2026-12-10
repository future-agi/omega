// generateText with a weather tool and stopWhen, ported. The tools object becomes a list of tool()
// definitions, each named by its old key; `instructions` is the system prompt; maxTurns bounds the loop.
import { runAgent, tool } from "@omega/core";

const weather = tool({
  name: "weather", // (1)
  description: "Get the weather in a location (in Fahrenheit)",
  inputSchema: {
    location: { type: "string", description: "The location to get the weather for" }
  },
  execute: ({ location }: { location: string }) => ({ location, temperature: 72 })
});

export async function main() {
  const result = await runAgent(
    {
      name: "Weather",
      instructions: "Answer in one sentence.", // (2)
      model: "openai:gpt-4o-mini", // (3)
      tools: [weather]
    },
    "What is the weather in San Francisco?",
    { maxTurns: 5 } // (4)
  );
  console.log(`text: ${result.content}`); // (5)
  for (const call of result.toolResults) {
    console.log(`tool ${call.name}: ${JSON.stringify(call.content)}`); // (6)
  }
  console.log(`tokens: ${result.usage?.inputTokens} in, ${result.usage?.outputTokens} out`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
