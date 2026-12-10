// A ToolLoopAgent, ported: define the agent once with agent(), register it on an app, and call the
// app as often as you like. The app holds the providers and tools every call shares.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

const weather = tool({
  name: "weather",
  description: "Get the weather in a location (in Fahrenheit)",
  inputSchema: { location: "string" },
  execute: ({ location }: { location: string }) => ({ location, temperature: 72 })
});

export const weatherAgent = agent({ // (1)
  id: "weather-agent",
  name: "Weather agent",
  instructions: "Answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [weather]
});

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [weatherAgent],
    maxTurns: 20 // (2)
  });
  const first = await app.run("What is the weather in San Francisco?"); // (3)
  const second = await app.run("weather-agent", "What is the weather in Oslo?"); // (4)
  console.log(first.content);
  console.log(second.content);
  return { first, second };
}

if (process.argv[1] === import.meta.filename) await main();
