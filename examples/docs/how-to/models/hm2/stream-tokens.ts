// How-to "Stream tokens": print a run's answer while the model writes it, with a line for each tool
// call the model makes and each tool the runtime finishes.
import {
  runAgent,
  teeWithDefaultTraceEgress,
  tool,
  type RuntimeModelStreamEventHandler,
  type TraceEvent
} from "@omega/core";

export function streamToTerminal(write: (text: string) => void): RuntimeModelStreamEventHandler {
  let midLine = false;
  return (event) => {
    if (event.kind === "model.stream.delta" && typeof event.content === "string") {
      write(event.content); // (1)
      midLine = true;
    } else if (event.kind === "model.stream.tool_call" && event.toolCall !== undefined) {
      write(`[calls ${event.toolCall.name} ${JSON.stringify(event.toolCall.arguments)}]\n`); // (2)
    } else if (event.kind === "model.stream.completed" && midLine) {
      write("\n"); // (3)
      midLine = false;
    }
  };
}

export function toolsToTerminal(write: (text: string) => void) {
  return teeWithDefaultTraceEgress({ // (1)
    record(event: TraceEvent) {
      if (event.kind === "tool.finished") {
        const status = event.data.ok === true ? "done" : "failed";
        write(`[${String(event.data.name)} ${status}]\n`); // (2)
      }
    }
  });
}

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main(write: (text: string) => void = (text) => process.stdout.write(text)) {
  return runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    {
      streaming: "required", // (1)
      trace: toolsToTerminal(write), // (2)
      run: { onModelStreamEvent: streamToTerminal(write) } // (3)
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
