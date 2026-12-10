// Before (OpenAI Agents SDK for TypeScript): the quickstart homework desk, a triage agent that hands
// off to two tutors, for "Port a working agent" on
// docs/public-docs/get-started/migrate/from-openai-agents-sdk.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against the SDK's docs sources:
// https://github.com/openai/openai-agents-js/blob/main/docs/src/content/docs/guides/quickstart.mdx
// and https://github.com/openai/openai-agents-js/blob/main/examples/docs/quickstart/index.ts

import { Agent, run, tool } from "@openai/agents";
import { z } from "zod";

export async function main() {
  const historyFunFact = tool({
    name: "history_fun_fact",
    description: "Give a fun fact about a historical event.",
    parameters: z.object({}),
    execute: async () => "Sharks are older than trees."
  });

  const historyTutor = new Agent({
    name: "History Tutor",
    instructions: "You provide assistance with historical queries. Explain events clearly.",
    model: "gpt-4o-mini",
    tools: [historyFunFact]
  });
  const mathTutor = new Agent({
    name: "Math Tutor",
    instructions: "You provide help with math problems. Explain your reasoning at each step.",
    model: "gpt-4o-mini"
  });
  const triage = Agent.create({
    name: "Triage Agent",
    instructions: "You determine which agent to use based on the user's homework question.",
    model: "gpt-4o-mini",
    handoffs: [historyTutor, mathTutor]
  });

  const result = await run(triage, "Why did the Roman Empire fall?");
  console.log(`route: ${triage.name} -> ${result.lastAgent?.name}`);
  console.log(`answer: ${result.finalOutput}`);
  return result;
}
