// The smoke functions: each starts the provider, runs the checks, stops it, and throws when a check
// fails. The resume and session smokes take the options below.
import {
  runOmegaGraphWorkflowRuntimeResumeSmoke,
  runOmegaGraphWorkflowRuntimeSessionCommunicationSmoke,
  runOmegaGraphWorkflowRuntimeSmoke
} from "@omega/workflow-graph-provider";
import { runOmegaLocalWorkflowRuntimeSmoke } from "@omega/workflow-local-provider";
import { releaseNotes } from "../../serve-a-graph.ts";

const statusOf = (record: unknown) => (record as { status?: string } | undefined)?.status;

/** The release-notes workflow without its approval: it runs straight through. */
const draftOnly = {
  ...releaseNotes,
  id: "draft-only",
  nodes: releaseNotes.nodes.filter((node) => node.id !== "review"),
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-publish", source: "draft", target: "publish" }
  ]
};

export async function main() {
  const local = await runOmegaLocalWorkflowRuntimeSmoke({ id: "invoice-batch" }); // (1)
  console.log(`local smoke: dispatch ${statusOf(local.invocation)}, poll ${statusOf(local.poll)}`);

  const graph = await runOmegaGraphWorkflowRuntimeSmoke({ workflow: draftOnly });
  console.log(`graph smoke: dispatch ${statusOf(graph.invocation)}`);

  const resumed = await runOmegaGraphWorkflowRuntimeResumeSmoke({
    workflow: releaseNotes,
    input: "Sync is twice as fast.",
    resumeInput: "Sync is twice as fast.", // (2)
    conversationId: "release-2.4",
    resumeApprovals: [{ approvalId: "publish", approved: true, approver: "release-bot" }] // (3)
  });
  console.log(`resume smoke: ${statusOf(resumed.invocation)} then ${statusOf(resumed.resume)}`);

  const session = await runOmegaGraphWorkflowRuntimeSessionCommunicationSmoke({
    workflow: draftOnly,
    input: "Sync is twice as fast.",
    conversationId: "release-2.4-session",
    expectedEvidence: ["eval:release-notes-session"], // (4)
    passThreshold: 0.5
  });
  console.log(`session smoke: eval passed ${session.communicationEval.passed}`);
  return { local, graph, resumed, session };
}

if (process.argv[1] === import.meta.filename) await main();
