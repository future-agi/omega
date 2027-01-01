// The quickstart agent: one tool, run once with runAgent. Pass a `vendor:model` string to choose
// the model; the default is OpenAI's. Each vendor's key comes from its own environment variable.
import { runAgent, tool } from "@future-agi/omega-core";
import { runExample } from "./run-example.ts";

const FORECASTS: Record<string, string> = {
  lisbon: "sunny, 24 degrees",
  oslo: "light rain, 9 degrees"
};

export const getWeather = tool({
  name: "get_weather", // (1)
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" }, // (2)
  execute: ({ city }: { city: string }) => ({
    city,
    forecast: FORECASTS[city.toLowerCase()] ?? "no forecast available"
  })
});

export async function main(model = "openai:gpt-6-luna") {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model, // (3)
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?"
  );
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await runExample(main);
