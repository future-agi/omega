// OmegaPrepareFrameworkOptions: the conformance cases (`cases`, `agentCases`, `workflowCases`).
import { agent, createOmega, defineTeam } from "@omega/core";

const triage = agent({
  name: "Triage",
  instructions: "Decide whether a message is about a refund.",
  model: "openai:gpt-4o-mini"
});
const support = agent({
  name: "Support",
  instructions: "Answer questions about the refund policy.",
  model: "openai:gpt-4o-mini"
});
const app = createOmega({ agents: [triage, support] });
const refundTeam = defineTeam({ name: "Refund Team", agents: [triage, support] });

export async function main() {
  const noCases = await app.prepareFramework({ name: "Desk", agents: [support] }); // (1)

  const shared = await app.prepareFramework({
    name: "Desk",
    workflows: [refundTeam],
    cases: [{ id: "gift", input: "Can I return a gift?", expectedOutputContains: "30 days" }] // (2)
  });

  const split = await app.prepareFramework({
    name: "Desk",
    workflows: [refundTeam],
    agentCases: [{ id: "gift", input: "Can I return a gift?", expectedOutputContains: "30 days" }],
    workflowCases: [{ id: "routed", input: "I want my money back.", tags: ["routing"] }] // (3)
  });

  return { noCases: noCases.bundle, shared: shared.bundle, split: split.bundle };
}

if (process.argv[1] === import.meta.filename) await main();
