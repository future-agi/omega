// Output truncation fixture entry `big`: input -> big-answerer (agent) -> final.
//
// The model is a streaming function model from @omega/core/testing: deterministic, keyless. It answers with a
// 1 MiB string so a served run exceeds the default output byte limit.
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const MODEL_ID = "output-truncation-big";

const model = functionModel({
  id: MODEL_ID,
  stream: true,
  respond: () => "x".repeat(1_048_576)
});

export const answerer = agent({
  id: "big-answerer",
  name: "Big answerer",
  model: MODEL_ID,
  instructions: "Answer with a very long reply.",
  memory: false
});

export const workflow = defineWorkflow({
  id: "big",
  name: "Big",
  steps: [inputStep("input"), agentStep("big-answerer", answerer), outputStep("final")]
});

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
