// Before (LangChain.js v1): a chat model class with its constructor settings, for "Model settings"
// on docs/public-docs/get-started/migrate/from-langchain.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langchain/models,
// https://docs.langchain.com/oss/javascript/integrations/chat/openai and
// https://github.com/langchain-ai/langchainjs/blob/main/libs/providers/langchain-openai/src/chat_models/base.ts

import { createAgent } from "langchain";
import { ChatOpenAI } from "@langchain/openai";
import { getWeather } from "./weather-agent.ts";

export async function main() {
  const model = new ChatOpenAI({
    model: "gpt-4o-mini",
    apiKey: process.env.OPENAI_API_KEY,
    configuration: { baseURL: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1" },
    timeout: 30_000,
    maxTokens: 512,
    temperature: 0,
    maxRetries: 6
  });

  const agent = createAgent({
    model,
    systemPrompt: "Answer weather questions. Use get_weather.",
    tools: [getWeather]
  });
  const result = await agent.invoke({
    messages: [{ role: "user", content: "What's the weather in San Francisco?" }]
  });
  console.log(result.messages.at(-1)?.content);
  return result;
}
