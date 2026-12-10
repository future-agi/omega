// Keep workflow runs in a store, list the approvals they wait on, and answer one from another
// process. continueWorkflowRunRecord folds the resumed run back into the same record.
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  approvalStep,
  continueWorkflowRunRecord,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowApprovalQueue,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough
} from "@omega/core";

const discount = defineWorkflow({
  name: "Discount approval",
  steps: [
    inputStep(),
    approvalStep("manager", {
      approvalId: "manager-ok",
      reason: "Discounts over 20% need a manager."
    }),
    outputStep("final", { input: { approved: "{{nodes.manager.approved}}" } })
  ]
});

export async function main(storePath = ".omega/workflow-runs.json") {
  const store = new FileWorkflowRunStore(storePath); // (1)
  const app = createOmega();

  // Process 1: start the run and save it, waiting.
  const input = { input: { customer: "acme", percent: 30 } };
  const started = await app.runWorkflow(discount, input.input);
  await store.save({ workflow: discount.workflow, input, run: started });

  // Process 2: list what is waiting for a person, then answer it.
  const queue = workflowApprovalQueue(await store.list("waiting")); // (2)
  const request = queue[0]!;
  const record = (await store.get(request.runId))!;
  const checkpoint = workflowRunCheckpoint(record, "latest");
  const answer = {
    ...record.input,
    metadata: { workflowApprovals: { [request.approvalId]: true } }
  };
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const run = await runner.resume(record.workflow, answer, {
    checkpoint,
    previousSteps: record.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
    previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
  });
  const saved = await store.save(continueWorkflowRunRecord({ // (3)
    record,
    workflow: record.workflow,
    input: answer,
    run,
    checkpointId: checkpoint.id,
    source: "manager-inbox"
  }));

  const all = await store.list();
  return { queue, saved, remaining: workflowApprovalQueue(all), all };
}

if (process.argv[1] === import.meta.filename) await main();
