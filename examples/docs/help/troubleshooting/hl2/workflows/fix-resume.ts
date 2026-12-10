// Resume a parked run with the key the run asked for, read from its own output, and with the same
// workflow definition that saved the checkpoint.
import {
  AgentWorkflowRunner,
  type AgentWorkflowRunOutput,
  type OmegaApp,
  type OmegaWorkflow
} from "@omega/core";

export async function main(
  app: OmegaApp,
  support: OmegaWorkflow,
  parked: AgentWorkflowRunOutput,
  answer: string
) {
  const { resumeKey } = (parked.output as { waiting: { resumeKey: string } }).waiting; // (1)
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  return runner.resume(
    support.workflow, // (2)
    { input: { ticket: "T-77" }, metadata: { workflowResumes: { [resumeKey]: answer } } },
    { checkpoint: parked.checkpoints.at(-1)! }
  );
}
