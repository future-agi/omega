// How-to: read a stored workflow run's history from code: its summary, what each step did in which
// superstep, and its lineage, the continuations (approvals and resumes) saved over the same record.
import {
  FileWorkflowRunStore,
  summarizeWorkflowRunLineage,
  workflowRunContinuations,
  workflowRunEvidence,
  workflowRunLineageRunIds
} from "@omega/core";

// Step 4: read one run's steps and lineage from code.
export async function history(runId: string, storePath = ".omega/workflow-runs.json") {
  const record = await new FileWorkflowRunStore(storePath).get(runId);
  if (record === undefined) throw new Error(`No workflow run ${runId} in ${storePath}`);
  const steps = workflowRunEvidence(record).steps.map( // (1)
    (step) => `${step.superstep} ${step.nodeId} ${step.status}`);
  const lineage = summarizeWorkflowRunLineage(record); // (2)
  const continuations = workflowRunContinuations(record).map( // (3)
    (item) => `${item.source} from ${item.checkpointId} -> ${item.status}`);
  return { steps, lineage, continuations, runIds: workflowRunLineageRunIds(record) }; // (4)
}

export async function main(runId: string, storePath = ".omega/workflow-runs.json") {
  const { steps, lineage, continuations, runIds } = await history(runId, storePath);
  const lines = [
    `run ${lineage.runId}: ${lineage.status}, ${lineage.continuationCount} continuation(s)`,
    `steps: ${steps.join(" | ")}`,
    ...continuations.map((line) => `continuation: ${line}`),
    `run ids: ${runIds.join(", ")}`
  ];
  console.log(lines.join("\n"));
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]!, process.argv[3]);
