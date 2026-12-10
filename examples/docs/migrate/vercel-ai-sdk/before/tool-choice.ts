// Before (AI SDK 7): force one named tool on the first step only, with prepareStep, activeTools
// and toolChoice, for "Tool choice" on docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md.
// Written for that page, not copied. Not run by Omega's CI and not type-checked (tsconfig
// excludes before/). API checked on 2026-09-26 against
// https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling and
// https://ai-sdk.dev/docs/agents/loop-control (prepareStep)

import { openai } from "@ai-sdk/openai";
import { generateText, isStepCount, tool } from "ai";
import { z } from "zod";

const weather = tool({
  description: "Get the weather in a location (in Fahrenheit)",
  inputSchema: z.object({ location: z.string() }),
  execute: async ({ location }) => ({ location, temperature: 72 })
});
const attractions = tool({
  description: "List the main attractions of a location",
  inputSchema: z.object({ location: z.string() }),
  execute: async ({ location }) => ({ location, attractions: ["Golden Gate Bridge"] })
});

export async function main() {
  const result = await generateText({
    model: openai("gpt-4o-mini"),
    instructions: "Answer in one sentence.",
    tools: { weather, attractions },
    prepareStep: ({ stepNumber }) =>
      stepNumber === 0
        ? {
            activeTools: ["weather"],
            toolChoice: { type: "tool", toolName: "weather" }
          }
        : {},
    stopWhen: isStepCount(5),
    prompt: "Should I visit San Francisco this weekend?"
  });
  console.log(`answer: ${result.text}`);
  return result;
}
