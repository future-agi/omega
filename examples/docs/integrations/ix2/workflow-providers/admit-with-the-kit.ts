// Workflow runtime providers page: the conformance kits. Each starts its provider, runs it through
// manifest, readiness, lifecycle, dispatch, status and (for graphs) checkpoint resume checks, stops
// it, and returns release evidence and a proof receipt.
import { runOmegaGraphWorkflowRuntimeProviderKit } from "@omega/workflow-graph-provider";
import { runOmegaLocalWorkflowRuntimeProviderKit } from "@omega/workflow-local-provider";
import { releaseNotes } from "./serve-a-graph.ts";

export async function main() {
  const local = await runOmegaLocalWorkflowRuntimeProviderKit({
    id: "invoice-batch",
    handler: (request) => ({ status: "succeeded", output: `checked ${request.objective}` })
  });
  const graph = await runOmegaGraphWorkflowRuntimeProviderKit({
    id: "release-notes-flow",
    workflow: releaseNotes,
    input: "Sync is twice as fast.",
    resumeApprovals: [{ approvalId: "publish", approved: true, approver: "release-bot" }] // (1)
  });

  for (const kit of [local, graph]) {
    const { passedGates, gates, invocationStatus, pollStatus, resumeStatus } = kit.summary;
    const counted = `${passedGates}/${gates} gates`;
    console.log(`${kit.adapterId}: ${kit.status}, ready ${kit.ready}, ${counted}`);
    const resume = resumeStatus ?? "-";
    console.log(`  dispatch ${invocationStatus}, poll ${pollStatus}, resume ${resume}`);
    const receipt = kit.proofReceipt.subject.kind;
    console.log(`  evidence ${kit.releaseEvidence.kind}, receipt ${receipt}`); // (2)
  }
  return { local, graph };
}

if (process.argv[1] === import.meta.filename) await main();
