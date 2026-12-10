// Before (Mastra 1.x): the weather agent, registered on a Mastra instance and run by id, for "Port a
// working agent" on docs/public-docs/get-started/migrate/from-mastra.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://mastra.ai/docs/agents/overview and
// https://mastra.ai/docs/agents/tools

import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

export const weatherTool = createTool({
  id: "get-weather",
  description: "Get current weather for a location",
  inputSchema: z.object({ location: z.string().describe("City name") }),
  outputSchema: z.object({
    location: z.string(),
    temperatureCelsius: z.number(),
    conditions: z.string()
  }),
  execute: async ({ location }) => ({ location, temperatureCelsius: 21, conditions: "sunny" })
});

export const weatherAgent = new Agent({
  id: "weather-agent",
  name: "Weather Agent",
  instructions: "You are a helpful weather assistant.",
  model: "openai/gpt-4o-mini",
  tools: { weatherTool }
});

export const mastra = new Mastra({ agents: { weatherAgent } });

export async function main() {
  const response = await mastra.getAgentById("weather-agent").generate("Weather in SF");
  console.log(response.text);
  return response;
}
