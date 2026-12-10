// Omega Studio fixture entry `slow-steps` (one file per entry in the Studio fixture project).
//
//   input -> step1 (agent) -> step2 (agent) -> final (output)
//
// Each agent's model answers after STEP_DELAY_MS, so a client can act while a given step runs: cancel during
// step 2, drop a stream mid-run, start a second run on the same thread. The model is a function model from
// @omega/core/testing: deterministic, keyless, and it never leaves the machine; traces stay in memory.
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { functionModel } from "@omega/core/testing";

export const STEP_DELAY_MS = 1_200;
const MODEL_ID = "slow-steps-function-deterministic";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Deterministic: every call answers "done" after STEP_DELAY_MS. */
const model = functionModel({
  id: MODEL_ID,
  respond: async () => {
    await sleep(STEP_DELAY_MS);
    return "done";
  }
});

const stepAgent = (id: string, name: string) => agent({ id, name, model: MODEL_ID, instructions: `Do ${name}.`, memory: false });

export const workflow = defineWorkflow({
  id: "slow-steps",
  name: "Slow steps",
  steps: [
    inputStep("input"),
    agentStep("step1", stepAgent("step-one-agent", "step one")),
    agentStep("step2", stepAgent("step-two-agent", "step two")),
    outputStep("final")
  ]
});

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
