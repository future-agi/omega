// OmegaPrepareFrameworkOptions: what an optimization run must reach before it may replace the
// baseline (`agentOptimizationConstraints`, `workflowOptimizationConstraints`).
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
  const defaults = await app.prepareFramework({ name: "Desk", workflows: [refundTeam] });

  const custom = await app.prepareFramework({
    name: "Desk",
    workflows: [refundTeam],
    agentOptimizationConstraints: {
      minScore: 0.9,
      minImprovement: 0.05,
      requireAllPassed: true,
      maxFailedSuites: 0,
      maxFailedScenarios: 0
    },
    workflowOptimizationConstraints: { minImprovement: 0.1 } // (1)
  });

  const planFile = custom.files.find((file) => file.kind === "workflow_optimization_plan");
  return { defaults: defaults.bundle, custom: custom.bundle, planFile: planFile?.content };
}

if (process.argv[1] === import.meta.filename) await main();
