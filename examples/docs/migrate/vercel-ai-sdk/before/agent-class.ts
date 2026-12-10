// Before (AI SDK 7): a ToolLoopAgent defined once and called twice, for "Agents" on
// docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://ai-sdk.dev/docs/agents/overview and
// https://ai-sdk.dev/docs/agents/loop-control (it stops after 20 steps by default)

import { openai } from "@ai-sdk/openai";
import { ToolLoopAgent, tool } from "ai";
import { z } from "zod";

const weather = tool({
  description: "Get the weather in a location (in Fahrenheit)",
  inputSchema: z.object({ location: z.string() }),
  execute: async ({ location }) => ({ location, temperature: 72 })
});

export const weatherAgent = new ToolLoopAgent({
  model: openai("gpt-4o-mini"),
  instructions: "Answer in one sentence.",
  tools: { weather }
});

export async function main() {
  const first = await weatherAgent.generate({ prompt: "What is the weather in San Francisco?" });
  const second = await weatherAgent.generate({ prompt: "What is the weather in Oslo?" });
  console.log(first.text);
  console.log(second.text);
  return { first, second };
}
