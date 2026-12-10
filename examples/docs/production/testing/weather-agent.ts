// The code under test on the testing page: an agent with one tool, on OpenAI. Nothing in it knows
// about tests; the tests swap the model through the options.
import { agent, runAgent, tool, type RunAgentOptions } from "@omega/core";

export const getWeather = tool({
  name: "get_weather",
  description: "Today's weather for a city.",
  inputSchema: { city: "string" },
  annotations: { readOnly: true },
  execute: ({ city }: { city: string }) => ({
    city,
    forecast: city === "Lisbon" ? "sunny, 24 °C" : "unknown"
  })
});

export const weatherAgent = agent({
  name: "Weather helper",
  instructions: "Call get_weather, then answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [getWeather]
});

export async function main(options: RunAgentOptions = {}) {
  return runAgent(weatherAgent, "What's the weather in Lisbon today?", options);
}

if (process.argv[1] === import.meta.filename) await main();
