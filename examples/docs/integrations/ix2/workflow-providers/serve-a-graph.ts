// Workflow runtime providers page: serve an Omega graph workflow behind the bridge. The run stops at
// an approval, the provider restarts on the same run store, the approval call records who approved,
// and the resume continues the run once.
import {
  FileWorkflowRunStore,
  dispatchOmegaRuntimeAdapterBridge,
  type AgentWorkflow
} from "@omega/core";
import { startOmegaGraphWorkflowRuntimeProvider } from "@omega/workflow-graph-provider";

export const releaseNotes: AgentWorkflow = {
  id: "release-notes",
  name: "Release notes",
  entryNodeIds: ["input"],
  outputNodeId: "publish",
  nodes: [
    { id: "input", kind: "input" },
    {
      id: "draft",
      kind: "agent",
      config: {
        agent: { id: "writer", name: "Writer", instructions: "Draft notes.", model: "echo" }
      }
    },
    {
      id: "review",
      kind: "approval",
      config: { approvalId: "publish", reason: "Publish these notes?" }
    },
    { id: "publish", kind: "output", config: { inputFrom: "nodes.draft.content" } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-review", source: "draft", target: "review" },
    {
      id: "review-publish",
      source: "review",
      target: "publish",
      condition: { path: "output.approved", equals: true }
    }
  ]
};

export async function main(storePath: string) {
  const start = () =>
    startOmegaGraphWorkflowRuntimeProvider({
      id: "release-notes-flow",
      workflow: releaseNotes, // (1)
      workflowStore: new FileWorkflowRunStore(storePath) // (2)
    });

  const first = await start();
  const job = {
    operation: "workflow_run" as const,
    objective: "Draft the 2.4 notes",
    input: "Sync is twice as fast.",
    conversationId: "release-2.4"
  };
  const run = await dispatchOmegaRuntimeAdapterBridge(first.manifest, job, { headers: first.headers }); // (3)
  const waiting = run.invocation;
  const { terminalCheckpointId, waitingNodeIds } = waiting.metadata?.responseMetadata as {
    terminalCheckpointId: string;
    waitingNodeIds: string[];
  };
  console.log(`run: ${waiting.status} at ${waitingNodeIds.join(", ")}`);
  await first.close(); // (4)

  const second = await start();
  const approval = await second.approve({ // (5)
    invocationId: waiting.id,
    approvalId: "publish",
    approved: true,
    approver: "ana@example.com",
    reason: "Reviewed"
  });
  console.log(`approval: ${approval.approvalId} by ${approval.approver}`);
  const resume = {
    operation: "workflow_resume" as const,
    objective: "Publish after review",
    conversationId: "release-2.4",
    metadata: { previousInvocationId: waiting.id, checkpointId: terminalCheckpointId } // (6)
  };
  const call = { headers: second.headers };
  const done = (await dispatchOmegaRuntimeAdapterBridge(second.manifest, resume, call)).invocation;
  console.log(`resume after restart: ${done.status}: ${done.output}`);
  // (7) The same resume again: the checkpoint was already answered.
  const again = (await dispatchOmegaRuntimeAdapterBridge(second.manifest, resume, call)).invocation;
  console.log(`second resume: ${again.status}`);
  await second.close();

  const records = await new FileWorkflowRunStore(storePath).list();
  console.log(`run store: ${records.map((record) => record.status).join(", ")}`);
  return { waiting, done, again, records };
}
