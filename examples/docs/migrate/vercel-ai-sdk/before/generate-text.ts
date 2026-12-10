// Before (AI SDK 7): generateText with a weather tool and a stop condition, for "Port a working
// agent" on docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling,
// https://ai-sdk.dev/docs/reference/ai-sdk-core/generate-text and
// https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0 (result.usage covers every step;
// totalUsage is deprecated)

import { openai } from "@ai-sdk/openai";
import { generateText, isStepCount, tool } from "ai";
import { z } from "zod";

const weather = tool({
  description: "Get the weather in a location (in Fahrenheit)",
  inputSchema: z.object({
    location: z.string().describe("The location to get the weather for")
  }),
  execute: async ({ location }) => ({ location, temperature: 72 })
});

export async function main() {
  const result = await generateText({
    model: openai("gpt-4o-mini"),
    instructions: "Answer in one sentence.",
    tools: { weather },
    stopWhen: isStepCount(5),
    prompt: "What is the weather in San Francisco?"
  });
  console.log(`text: ${result.text}`);
  for (const step of result.steps) {
    for (const call of step.toolResults) {
      console.log(`tool ${call.toolName}: ${JSON.stringify(call.output)}`);
    }
  }
  const { inputTokens, outputTokens } = result.usage;
  console.log(`tokens: ${inputTokens} in, ${outputTokens} out`);
  return result;
}
