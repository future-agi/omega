// WorkflowRunContinuationInput: continueWorkflowRunRecord takes the stored record and the resumed
// run, and returns what to save so the record keeps its id. `approval`, `metadata`, `source` and
// `continuedAt` are written onto the record's metadata and lineage.
import {
  AgentWorkflowRunner,
  InMemoryWorkflowRunStore,
  approvalStep,
  continueWorkflowRunRecord,
  createOmega,
  defineWorkflow,
  inputStep,
  workflowRunCheckpoint
} from "@omega/core";

export async function main() {
  const flow = defineWorkflow({ name: "Sign-off", steps: [inputStep(), approvalStep("sign")] });
  const app = createOmega();
  const store = new InMemoryWorkflowRunStore();
  const input = { input: "contract v3" };
  const started = await app.runWorkflow(flow, input.input);
  const record = await store.save({ workflow: flow.workflow, input, run: started });

  const checkpoint = workflowRunCheckpoint(record, "latest");
  const decision = { approved: true, reason: "Legal OK." };
  const answer = { ...input, metadata: { workflowApprovals: { sign: decision } } };
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const run = await runner.resume(record.workflow, answer, { checkpoint });
  const saved = await store.save(continueWorkflowRunRecord({
    record,
    workflow: record.workflow,
    input: answer,
    run,
    checkpointId: checkpoint.id,
    source: "legal-portal",
    approval: { approvalId: "sign", approved: true, reason: "Legal OK." }, // (1)
    metadata: { ticket: "LEG-17" },
    continuedAt: "2026-09-25T10:00:00.000Z", // (2)
    streamEvents: [{ kind: "note", text: "approved in the legal portal" }]
  }));
  return { record, saved };
}

if (process.argv[1] === import.meta.filename) await main();
