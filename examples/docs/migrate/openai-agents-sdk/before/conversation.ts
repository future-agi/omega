// Before (OpenAI Agents SDK for TypeScript): a session that stores the conversation and replays it
// into each run, for "Sessions and conversation history" on
// docs/public-docs/get-started/migrate/from-openai-agents-sdk.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against the SDK's docs sources:
// https://github.com/openai/openai-agents-js/blob/main/docs/src/content/docs/guides/sessions.mdx
// and https://github.com/openai/openai-agents-js/blob/main/examples/docs/sessions/memorySession.ts

import { Agent, MemorySession, run } from "@openai/agents";

export async function main() {
  const agent = new Agent({
    name: "Assistant",
    instructions: "Reply very concisely.",
    model: "gpt-4o-mini"
  });
  const session = new MemorySession();

  for (const input of ["What city is the Golden Gate Bridge in?", "What state is it in?"]) {
    const result = await run(agent, input, { session });
    console.log(`${input} -> ${result.finalOutput}`);
  }
  return session;
}
