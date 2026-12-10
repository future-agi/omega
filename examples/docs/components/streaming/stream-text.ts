// Print an agent's answer while the model is still writing it. The callback receives every model
// stream event; text arrives in `model.stream.delta` events.
import { runAgent, tool } from "@omega/core";

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main(write: (text: string) => void = (text) => process.stdout.write(text)) {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    {
      run: {
        onModelStreamEvent: (event, context) => { // (1)
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            write(event.content); // (2)
          } else if (event.kind === "model.stream.tool_call") {
            write(`[turn ${context.turn}: ${event.toolCall?.name}]\n`); // (3)
          } else if (event.kind === "model.stream.completed" && context.turn > 0) {
            write("\n");
          }
        }
      }
    }
  );
  return result; // (4)
}

if (process.argv[1] === import.meta.filename) await main();
