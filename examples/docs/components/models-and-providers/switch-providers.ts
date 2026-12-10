// One agent on three vendors. The `model` string chooses the vendor, its wire format and the
// environment variable its key comes from; nothing else in the agent changes.
import { runAgent, tool } from "@omega/core";

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main(
  models = ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6", "google:gemini-3.5-flash"]
) {
  const answers: Record<string, string> = {};
  for (const model of models) {
    const result = await runAgent(
      {
        name: "Weather helper",
        instructions: "Call get_weather, then answer in one sentence.",
        model, // (1)
        tools: [getWeather]
      },
      "What's the weather in Lisbon today?"
    );
    answers[model] = String(result.content);
    console.log(`${model}: ${result.content}`);
  }
  return answers;
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv.length > 2 ? process.argv.slice(2) : undefined);
}
