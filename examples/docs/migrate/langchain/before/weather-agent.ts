// Before (LangChain.js v1): the quickstart weather agent, for "Port a working agent" on
// docs/public-docs/get-started/migrate/from-langchain.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langchain/quickstart

import { createAgent, tool } from "langchain";
import * as z from "zod";

export const getWeather = tool(({ city }) => `It's always sunny in ${city}!`, {
  name: "get_weather",
  description: "Get the weather for a given city",
  schema: z.object({
    city: z.string().describe("The city to get the weather for")
  })
});

export async function main() {
  const agent = createAgent({
    model: "openai:gpt-4o-mini",
    systemPrompt: "Answer weather questions. Use get_weather.",
    tools: [getWeather]
  });
  const result = await agent.invoke({
    messages: [{ role: "user", content: "What's the weather in San Francisco?" }]
  });
  console.log(`answer: ${result.messages.at(-1)?.content}`);
  return result;
}
