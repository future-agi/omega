// The smallest prompt registry: publish two versions of an agent's instructions, then run the agent
// on the latest one. The model is sent the version's text as its system message.
import {
  agent,
  applyPromptVersionToAgentSpec,
  InMemoryPromptRegistry,
  runAgent
} from "@omega/core";

export async function main() {
  const prompts = new InMemoryPromptRegistry();
  await prompts.createVersion({
    promptId: "support-triage",
    name: "Support triage",
    template: "Classify the ticket as billing, bug or other, and explain why."
  });
  await prompts.createVersion({
    promptId: "support-triage",
    name: "Support triage",
    template: "Classify the ticket. Reply with one word: billing, bug or other."
  });

  const latest = await prompts.latestVersion("support-triage");
  if (latest === undefined) throw new Error("No version of support-triage");

  const triage = agent({
    name: "Triage",
    instructions: "Classify tickets.",
    model: "openai:gpt-4o-mini"
  });
  const spec = applyPromptVersionToAgentSpec(triage.spec, latest);
  const result = await runAgent({ spec, tools: [] }, "I was charged twice for order A-1042.");

  console.log(`v${latest.version} ${latest.id}: ${result.content}`);
  return { latest, spec, result };
}

if (process.argv[1] === import.meta.filename) await main();
