// PromptVersionCreateInput: `template`, `role` and `model`, and what applyPromptVersionToAgentSpec
// does with a version: its template becomes the instructions, its model and label the agent's.
import {
  agent,
  applyPromptVersionToAgentSpec,
  InMemoryPromptRegistry,
  runAgent
} from "@omega/core";

export async function main() {
  const prompts = new InMemoryPromptRegistry();
  const version = await prompts.createVersion({
    promptId: "support-triage",
    name: "Support triage",
    template: "Classify the ticket. Reply with one word: billing, bug or other.", // (1)
    role: "system", // (2)
    model: "anthropic:claude-sonnet-4-6", // (3)
    label: "2026-09"
  });

  const triage = agent({
    name: "Triage",
    instructions: "Classify tickets.",
    model: "openai:gpt-4o-mini"
  });
  const spec = applyPromptVersionToAgentSpec(triage.spec, version); // (4)
  const result = await runAgent({ spec, tools: [] }, "I was charged twice for order A-1042.");
  return { version, spec, result };
}

if (process.argv[1] === import.meta.filename) await main();
