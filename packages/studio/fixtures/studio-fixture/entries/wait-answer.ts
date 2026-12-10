// Omega Studio fixture entry `wait-answer` (one file per entry in the Studio fixture project).
//
//   input -> plan (wait: "Which plan should the customer move to?", answer checked against ANSWER_SCHEMA) -> final
//
// The run waits at `plan` until it is answered. The wait node declares the shape its answer must have
// (`config.answerSchema`), so Studio refuses an answer that breaks it and names each failing path. No model
// is involved: the run is deterministic and never leaves the machine.
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep } from "@omega/core";

export const QUESTION = "Which plan should the customer move to?";
export const ANSWER_SCHEMA = {
  type: "object",
  title: "Plan change",
  properties: {
    plan: { type: "string", title: "Plan", enum: ["basic", "pro", "team"] },
    seats: { type: "integer", title: "Seats", minimum: 1 },
    note: { type: "string", title: "Note" }
  },
  required: ["plan", "seats"],
  additionalProperties: false
};

export const workflow = defineWorkflow({
  id: "wait-answer",
  name: "Wait for an answer",
  steps: [
    inputStep("input"),
    waitStep("plan", { label: "Plan", resumeKey: "plan-change", reason: QUESTION, config: { answerSchema: ANSWER_SCHEMA } }),
    outputStep("final")
  ]
});

export const app = createOmega({ trace: new InMemoryTraceSink() });
