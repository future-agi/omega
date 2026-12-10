// OmegaWaitWorkflowStepOptions: `resumeKey` names where the resume value is looked up, in the run
// input's metadata.workflowResumes; `reason` is recorded on the waiting state. Both have defaults.
import { AgentWorkflowRunner, createOmega, defineWorkflow, inputStep, waitStep } from "@omega/core";
import type { JsonObject } from "@omega/core";

export async function main() {
  const flow = defineWorkflow({
    name: "Two waits",
    steps: [
      inputStep(),
      waitStep("signature", {
        resumeKey: "docusign-envelope-42",
        reason: "Waiting for the signed contract."
      }),
      waitStep("payment") // (1)
    ]
  });

  const app = createOmega();
  const first = await app.runWorkflow(flow, null);
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const resume = (workflowResumes: JsonObject, from: typeof first) =>
    runner.resume(flow.workflow, { input: null, metadata: { workflowResumes } }, {
      checkpoint: from.checkpoints.at(-1)!
    });
  const signed = { "docusign-envelope-42": { signedBy: "Ana" } }; // (2)
  const second = await resume(signed, first);
  const third = await resume({ payment: { paid: 120 } }, second);
  return { first, second, third };
}

if (process.argv[1] === import.meta.filename) await main();
