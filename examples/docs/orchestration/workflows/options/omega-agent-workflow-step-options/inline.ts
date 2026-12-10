// OmegaAgentWorkflowStepOptions: `inline: true` stores the whole agent spec in the step, so the
// bare graph carries its agent with it. Without it the step names the agent by id, and whoever
// runs the graph must know that agent.
import {
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep
} from "@omega/core";

export async function main() {
  const triage = agent({
    name: "Triage",
    instructions: "Classify the ticket as billing, bug or other. Answer with one word.",
    model: "openai:gpt-4o-mini",
    tools: []
  });
  const steps = (options = {}) => [
    inputStep(),
    agentStep("triage", triage, options),
    outputStep("final", { inputFrom: "nodes.triage.content" })
  ];
  const byId = defineWorkflow({ name: "By id", steps: steps() });
  const inline = defineWorkflow({ name: "Inline", steps: steps({ inline: true }) }); // (1)

  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const unknown = await app.runWorkflow(byId.workflow, "I was charged twice."); // (2)
  const carried = await app.runWorkflow(inline.workflow, "I was charged twice.");
  return { byId, inline, unknown, carried };
}

if (process.argv[1] === import.meta.filename) await main();
