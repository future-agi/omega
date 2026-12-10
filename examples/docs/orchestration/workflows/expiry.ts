// An approval nobody answers in time. The step records when it expires; a sweep finds the stored
// runs past that time and resumes them, and each expired step takes its declared default.
import {
  AgentWorkflowRunner,
  InMemoryWorkflowRunStore,
  approvalStep,
  continueWorkflowRunRecord,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  workflowRunsPastExpiry
} from "@omega/core";

export async function main() {
  const release = defineWorkflow({
    name: "Release sign-off",
    steps: [
      inputStep(),
      approvalStep("sign-off", {
        expiresAfterMs: 50, // (1)
        onExpire: { value: { approved: false, reason: "No one signed off in time." } } // (2)
      }),
      outputStep("final", { inputFrom: "nodes.sign-off" })
    ]
  });

  const store = new InMemoryWorkflowRunStore();
  const app = createOmega();
  const input = { input: { version: "2.4.0" } };
  const started = await app.runWorkflow(release, input.input);
  await store.save({ workflow: release.workflow, input, run: started });
  console.log(started.status);
  await new Promise((resolve) => setTimeout(resolve, 80)); // nobody answers

  // A sweep, run on a timer:
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  for (const record of workflowRunsPastExpiry(await store.list("waiting"))) { // (3)
    const checkpoint = workflowRunCheckpoint(record, "latest");
    const run = await runner.resume(record.workflow, record.input, {
      checkpoint,
      previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
    });
    await store.save(continueWorkflowRunRecord({
      record, workflow: record.workflow, input: record.input, run,
      checkpointId: checkpoint.id, source: "expiry-sweep"
    }));
  }

  const [record] = await store.list();
  const { approved, expired, reason } = record!.run.output as Record<string, unknown>; // (4)
  console.log(`${record!.status}: ${JSON.stringify({ approved, expired, reason })}`);
  return { started, record: record! };
}

if (process.argv[1] === import.meta.filename) await main();
