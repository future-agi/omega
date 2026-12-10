// SkillManifest: a skill defined in code. Only `instructions` reaches the model; the other fields
// describe the skill to registries, reviews and signatures.
import { defineSkill, runAgent, SkillRegistry } from "@omega/core";

export const refunds = defineSkill({
  name: "refunds", // (1)
  version: "1.2.0",
  description: "Decide refund requests under the store's refund policy.",
  instructions: "Refund within 30 days of delivery; then offer store credit.", // (2)
  tools: [{ name: "lookup_order", description: "Find an order.", inputSchema: { type: "object" } }],
  memorySeeds: [{ scope: "agent", content: "Credit never expires.", tags: [], importance: 0.5 }],
  dependencies: ["orders-api"],
  metadata: { owner: "support" } // (3)
});

export async function main() {
  const skills = new SkillRegistry().register(refunds);
  return runAgent(
    {
      name: "Support desk",
      instructions: "Answer customers in one sentence.",
      model: "openai:gpt-4o-mini",
      skills: ["refunds"]
    },
    "Can I get my money back after 40 days?",
    { skills }
  );
}

if (process.argv[1] === import.meta.filename) await main();
