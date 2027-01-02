// The quickstart agent on a real model, with a hard cap on what one run may spend. Pass a
// `vendor:model` string to choose the vendor; its key comes from the vendor's environment variable.
import { runAgent, tool } from "@future-agi/omega-core";

const FORECASTS: Record<string, string> = {
  lisbon: "sunny, 24 degrees",
  oslo: "light rain, 9 degrees"
};

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({
    city,
    forecast: FORECASTS[city.toLowerCase()] ?? "no forecast available"
  })
});

// Your vendor's price per million tokens. Omega has built-in prices only for Vertex AI, so a
// budget on any other vendor needs this entry. A price above the real one makes the cap stricter.
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };

export async function main(model = "openai:gpt-6-luna") {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model,
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    { spendBudget: { maxRunUsd: 0.05, priceTable: { [model]: PRICE } } } // (1)
  );
  console.log(`answer: ${result.content}`);
  console.log(`usage: ${JSON.stringify(result.usage)}`); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
