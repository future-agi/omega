// createPromptVersionFromAgentSpec and its options: capture what an agent runs with as a version
// input, so a registry's history starts from the instructions in production.
import { agent, createPromptVersionFromAgentSpec, InMemoryPromptRegistry } from "@omega/core";

export async function main() {
  const triage = agent({
    id: "triage",
    name: "Triage",
    instructions: "Classify the ticket as billing, bug or other.",
    model: "openai:gpt-4o-mini",
    version: "2026-09",
    tools: ["lookup_order"]
  });

  const input = createPromptVersionFromAgentSpec(triage.spec, {
    tags: ["release"], // (1)
    authorId: "ana",
    metadata: { reviewTicket: "OPS-12" }
  });
  const custom = createPromptVersionFromAgentSpec(triage.spec, {
    promptId: "support-triage", // (2)
    label: "baseline"
  });

  const prompts = new InMemoryPromptRegistry();
  const captured = await prompts.createVersion(input);
  return { input, custom, captured };
}

if (process.argv[1] === import.meta.filename) await main();
