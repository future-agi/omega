// One agent, run once: runAgent builds a one-agent app, and the provider for the model string.
import { runAgent } from "@future-agi/omega-core";
import { getWeather } from "./hello.ts";

export async function main() {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "openai:gpt-6-luna",
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
