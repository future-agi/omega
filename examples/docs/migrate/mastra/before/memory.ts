// Before (Mastra 1.x): agent memory with the last messages, and a resource and a thread on each
// call, for "Memory" on docs/public-docs/get-started/migrate/from-mastra.md. Written for that page,
// not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://mastra.ai/docs/memory/overview and
// https://mastra.ai/reference/agents/generate

import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { LibSQLStore } from "@mastra/libsql";
import { Memory } from "@mastra/memory";

const memoryAgent = new Agent({
  id: "memory-agent",
  name: "Memory Agent",
  instructions: "Answer in one sentence, from memory when you can.",
  model: "openai/gpt-4o-mini",
  memory: new Memory({ options: { lastMessages: 20 } })
});

export const mastra = new Mastra({
  agents: { memoryAgent },
  storage: new LibSQLStore({ id: "mastra-storage", url: ":memory:" })
});

export async function main() {
  const agent = mastra.getAgentById("memory-agent");
  const thread = { resource: "user-123", thread: "conversation-123" };
  const other = { resource: "user-123", thread: "conversation-456" };

  const turns = [
    await agent.generate("Remember my favorite color is blue.", { memory: thread }),
    await agent.generate("What's my favorite color?", { memory: thread }),
    await agent.generate("What's my favorite color?", { memory: other })
  ];
  for (const turn of turns) console.log(turn.text);
  return turns;
}
