// A two-agent workflow: a triage agent classifies a ticket, and a writer on another vendor's model
// answers it. support-flow.test.ts runs it with one scripted model per agent.
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  type ModelProvider
} from "@omega/core";

const triage = {
  id: "triage",
  name: "Triage",
  instructions: "Classify the ticket as billing, bug or other. Reply with the class only.",
  model: "openai:gpt-4o-mini",
  tools: []
};
const writer = {
  id: "writer",
  name: "Reply writer",
  instructions: "Write a one-sentence reply to the customer.",
  model: "anthropic:claude-sonnet-4-6",
  tools: []
};

export const supportFlow = defineWorkflow({
  name: "Support reply",
  steps: [
    inputStep(),
    agentStep("triage", triage, { input: "{{input.ticket}}" }),
    agentStep("reply", writer, { input: "A {{nodes.triage.content}} ticket: {{input.ticket}}" }),
    outputStep("final", { inputFrom: "nodes.reply.content" })
  ]
});

export async function main(providers: ModelProvider[] = [
  createProviderFromModel("openai:gpt-4o-mini"),
  createProviderFromModel("anthropic:claude-sonnet-4-6")
]) {
  const app = createOmega({ providers });
  return app.runWorkflow(supportFlow, { ticket: "I was charged twice for order A-100." });
}

if (process.argv[1] === import.meta.filename) console.log((await main()).output);
