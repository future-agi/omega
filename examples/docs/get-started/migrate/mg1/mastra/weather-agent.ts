// The Mastra weather agent, ported. createTool becomes tool() (its id becomes the name), the Agent
// becomes agent(), the Mastra instance becomes an app, and getAgentById(...).generate() becomes
// app.run(agentId, input).
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export const weatherTool = tool({
  name: "get-weather", // (1)
  description: "Get current weather for a location",
  inputSchema: { location: { type: "string", description: "City name" } },
  execute: ({ location }: { location: string }) => ({
    location,
    temperatureCelsius: 21,
    conditions: "sunny"
  })
});

export const weatherAgent = agent({
  id: "weather-agent",
  name: "Weather Agent",
  instructions: "You are a helpful weather assistant. Use get-weather for current weather data.",
  model: "openai:gpt-4o-mini", // (2)
  tools: [weatherTool]
});

export const app = () =>
  createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")], // (3)
    agents: [weatherAgent]
  });

export async function main() {
  const response = await app().run("weather-agent", "Weather in SF"); // (4)
  console.log(response.content); // (5)
  return response;
}

if (process.argv[1] === import.meta.filename) await main();
