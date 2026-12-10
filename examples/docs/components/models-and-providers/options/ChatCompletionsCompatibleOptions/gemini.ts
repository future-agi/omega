// Gemini's OpenAI-compatible endpoint rejects a replayed tool call that has no thought signature.
// thoughtSignatureFallback fills a missing one with Google's documented placeholder.
import { chatCompletionsModel, runAgent, tool } from "@omega/core";

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main(thoughtSignatureFallback = true) {
  const gemini = chatCompletionsModel({
    id: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.5-flash",
    apiKey: process.env.GEMINI_API_KEY ?? "",
    thoughtSignatureFallback // (1)
  });
  return runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: gemini.id,
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    { providers: [gemini] }
  );
}

if (process.argv[1] === import.meta.filename) await main();
