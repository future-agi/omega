// Before (OpenAI Agents SDK for TypeScript): a manager that calls a specialist agent as a tool, for
// "Agents as tools" on docs/public-docs/get-started/migrate/from-openai-agents-sdk.md. Written for
// that page, not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against the SDK's docs sources:
// https://github.com/openai/openai-agents-js/blob/main/docs/src/content/docs/guides/agents.mdx
// and https://github.com/openai/openai-agents-js/blob/main/examples/docs/agents/agentsAsTools.ts

import { Agent, run } from "@openai/agents";

export async function main() {
  const spanishAgent = new Agent({
    name: "Spanish agent",
    instructions: "You translate the user's message to Spanish.",
    model: "gpt-4o-mini"
  });
  const orchestrator = new Agent({
    name: "Orchestrator",
    instructions: "You are a translation agent. Use the tools given to you to translate.",
    model: "gpt-4o-mini",
    tools: [
      spanishAgent.asTool({
        toolName: "translate_to_spanish",
        toolDescription: "Translate the user's message to Spanish."
      })
    ]
  });

  const result = await run(orchestrator, "Say 'Hello, how are you?' in Spanish.");
  console.log(result.finalOutput);
  return result;
}
