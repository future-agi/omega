// Before (AI SDK 7): streamText with a tool, reading text deltas and tool calls from the stream,
// for "Streaming" on docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md. Written for that
// page, not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://ai-sdk.dev/docs/ai-sdk-core/generating-text and
// https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0 (fullStream is now stream)

import { openai } from "@ai-sdk/openai";
import { isStepCount, streamText, tool } from "ai";
import { z } from "zod";

const getWeather = tool({
  description: "Get the weather for a given city",
  inputSchema: z.object({ city: z.string() }),
  execute: async ({ city }) => `It's always sunny in ${city}!`
});

export async function main(write = (text: string) => process.stdout.write(text)) {
  const result = streamText({
    model: openai("gpt-4o-mini"),
    instructions: "Answer weather questions. Use get_weather.",
    tools: { get_weather: getWeather },
    stopWhen: isStepCount(5),
    prompt: "What's the weather in San Francisco?"
  });
  for await (const part of result.stream) {
    if (part.type === "text-delta") write(part.text);
    else if (part.type === "tool-call") write(`[calling ${part.toolName}]\n`);
  }
  write("\n");
  return result;
}
