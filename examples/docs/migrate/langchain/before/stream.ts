// Before (LangChain.js v1.3+): an agent's tokens and tool calls through event streaming, for
// "Streaming" on docs/public-docs/get-started/migrate/from-langchain.md. Written for that page,
// not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langchain/streaming
// and https://docs.langchain.com/oss/javascript/langchain/event-streaming

import { createAgent, tool } from "langchain";
import * as z from "zod";

const getWeather = tool(({ city }) => `It's always sunny in ${city}!`, {
  name: "get_weather",
  description: "Get the weather for a given city",
  schema: z.object({ city: z.string() })
});

export async function main(write = (text: string) => process.stdout.write(text)) {
  const agent = createAgent({
    model: "openai:gpt-4o-mini",
    systemPrompt: "Answer weather questions. Use get_weather.",
    tools: [getWeather]
  });
  const stream = await agent.streamEvents(
    { messages: [{ role: "user", content: "What's the weather in San Francisco?" }] },
    { version: "v3" }
  );
  await Promise.all([
    (async () => {
      for await (const message of stream.messages) {
        for await (const delta of message.text) write(delta);
      }
    })(),
    (async () => {
      for await (const call of stream.toolCalls) write(`[calling ${call.name}]\n`);
    })()
  ]);
  write("\n");
  return await stream.output;
}
