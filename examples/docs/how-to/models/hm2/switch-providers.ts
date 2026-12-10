// How-to "Switch providers": the agent's model comes from configuration, so moving it to another
// vendor is a change of environment, not of code. Each vendor's key and price travel with it.
import { runAgent, tool } from "@omega/core";

const PLACEHOLDER = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // (1)
const PRICES = {
  "openai:gpt-4o-mini": PLACEHOLDER,
  "anthropic:claude-sonnet-4-6": PLACEHOLDER,
  "google:gemini-3.5-flash": PLACEHOLDER // (2)
};

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main(model = process.env.AGENT_MODEL ?? "openai:gpt-4o-mini") { // (1)
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model,
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    { spendBudget: { maxRunUsd: 0.05, priceTable: PRICES } } // (2)
  );
  console.log(`${model}: ${result.content}`);
  console.log(`  cost: $${result.usage?.costUsd?.toFixed(6)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
