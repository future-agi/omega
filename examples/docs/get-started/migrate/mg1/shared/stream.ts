// Stream an agent's answer as the model writes it. This replaces LangChain's
// agent.stream(..., { streamMode: "messages" }), the AI SDK's streamText().textStream and Mastra's
// agent.stream(): the run takes a callback, and text arrives in model.stream.delta events.
import { runAgent, tool } from "@omega/core";

const getWeather = tool({
  name: "get_weather",
  description: "Get the weather for a given city",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => `It's always sunny in ${city}!`
});

export async function main(write: (text: string) => void = (text) => process.stdout.write(text)) {
  const result = await runAgent(
    {
      name: "Weather agent",
      instructions: "Answer weather questions. Use get_weather.",
      model: "openai:gpt-4o-mini",
      tools: [getWeather]
    },
    "What's the weather in San Francisco?",
    {
      run: {
        onModelStreamEvent: (event) => { // (1)
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            write(event.content); // (2)
          } else if (event.kind === "model.stream.tool_call") {
            write(`[calling ${event.toolCall?.name}]\n`); // (3)
          }
        }
      }
    }
  );
  write("\n");
  return result; // (4)
}

if (process.argv[1] === import.meta.filename) await main();
