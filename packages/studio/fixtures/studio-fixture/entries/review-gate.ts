// Omega Studio fixture entry `review-gate` (one file per entry in the Studio fixture project).
//
//   input -> review (approval: the run waits here for a decision) -> final
//
// A run waits at `review` until it is resumed with an approval decision. No model is involved: the run is
// deterministic and never leaves the machine.
import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";

export const workflow = defineWorkflow({
  id: "review-gate",
  name: "Review gate",
  steps: [inputStep("input"), approvalStep("review", { approvalId: "release", reason: "Check the answer before it goes out." }), outputStep("final")]
});

export const app = createOmega({ trace: new InMemoryTraceSink() });
