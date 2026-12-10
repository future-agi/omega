// AgentWorkflowResumeOptions: `checkpoint` is where the resume starts. `previousSteps` and
// `previousCheckpoints` are the history carried into the resumed run's output.
import {
  AgentWorkflowRunner,
  approvalStep,
  createOmega,
  decisionStep,
  defineWorkflow,
  inputStep
} from "@omega/core";

export async function main() {
  const flow = defineWorkflow({
    name: "History",
    steps: [inputStep(), decisionStep("prepare"), approvalStep("sign"), decisionStep("ship")]
  });
  const app = createOmega();
  const waiting = await app.runWorkflow(flow, "order A-1042");
  const checkpoint = waiting.checkpoints.at(-1)!;
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const input = { input: "order A-1042", metadata: { workflowApprovals: { sign: true } } };

  const bare = await runner.resume(flow.workflow, input, { checkpoint }); // (1)
  const full = await runner.resume(flow.workflow, input, {
    checkpoint,
    previousSteps: waiting.steps, // (2)
    previousCheckpoints: waiting.checkpoints
  });
  let foreign = "";
  try {
    const other = defineWorkflow({ name: "Other", steps: [inputStep(), decisionStep("pack")] });
    await runner.resume(other.workflow, input, { checkpoint }); // (3)
  } catch (error) {
    foreign = (error as Error).message;
  }
  return { waiting, bare, full, foreign };
}

if (process.argv[1] === import.meta.filename) await main();
