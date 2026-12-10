// OmegaLocalWorkflowRuntimeProviderKitOptions and OmegaGraphWorkflowRuntimeProviderKitOptions: the
// job the kit sends, the evidence it names, and the graph kit's runtime-session proof.
import { runOmegaGraphWorkflowRuntimeProviderKit } from "@omega/workflow-graph-provider";
import { runOmegaLocalWorkflowRuntimeProviderKit } from "@omega/workflow-local-provider";
import { releaseNotes } from "../../serve-a-graph.ts";

export async function main() {
  const local = await runOmegaLocalWorkflowRuntimeProviderKit({
    id: "invoice-batch",
    checkedAt: "2026-09-25T09:00:00.000Z", // (1)
    input: "batch 2026-09-25",
    conversationId: "billing-2026-09-25",
    expectedEvidence: ["eval:invoice-smoke"], // (2)
    releaseEvidence: { id: "invoice-batch-kit", uri: "s3://evidence/invoice-batch.json" },
    proofReceipt: { surface: "billing-runtimes" },
    forbiddenSubstrings: ["batch 2026-09-25"] // (3)
  });
  const gate = local.report.gates.find((item) => item.id === "no_secret_values");
  const { id, fingerprint } = local.releaseEvidence;
  console.log(`local: ${local.status}; ${id} ${/^[0-9a-f]{64}$/.test(fingerprint ?? "") ? "(fingerprint: a sha256 of the report)" : fingerprint}`);
  console.log(`  no_secret_values ${gate?.status}; receipt ${local.proofReceipt.surface}`);

  const graph = await runOmegaGraphWorkflowRuntimeProviderKit({
    workflow: releaseNotes,
    input: "Sync is twice as fast.",
    resumeInput: "Sync is twice as fast. Fixed the login loop.", // (4)
    resumeApprovals: [{ approvalId: "publish", approved: true, approver: "release-bot" }],
    runtimeSessionCommunicationProof: true, // (5)
    runtimeSessionPassThreshold: 0.5
  });
  const proof = graph.summary.runtimeSessionCommunicationProof as { workflowRuns: number };
  console.log(`graph: ${graph.status}; resume ${graph.summary.resumeStatus}`);
  const passed = graph.communicationEval?.passed;
  console.log(`  session proof: ${proof.workflowRuns} workflow runs, eval ${passed}`);
  return { local, graph };
}

if (process.argv[1] === import.meta.filename) await main();
