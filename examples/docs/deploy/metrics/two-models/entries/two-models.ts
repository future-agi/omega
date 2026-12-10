import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { functionModel } from "@omega/core/testing";

// Two keyless models that report token counts, so Studio can price their calls.
const model = (id: string, inputTokens: number, outputTokens: number) =>
  functionModel({ id, respond: () => ({ content: `Answer from ${id}`, usage: { inputTokens, outputTokens } }) });
const flow = (id: string, modelId: string) => defineWorkflow({
  id, name: id,
  steps: [inputStep("input"), agentStep(id, agent({ id, name: id, model: modelId, instructions: "Answer briefly.", memory: false })), outputStep("final")]
});

export const triage = flow("triage", "model-a");
export const summarize = flow("summarize", "model-b");
export const app = createOmega({ providers: [model("model-a", 100, 20), model("model-b", 40, 8)], trace: new InMemoryTraceSink() });
