// OmegaWorkflowRuntimeAdapterConformanceOptions resume and resumePoll, run against a graph provider
// whose workflow stops at an approval (answered in beforeResume through the provider's approval call),
// then the report turned into release evidence and a receipt.
import {
  omegaWorkflowRuntimeAdapterConformanceReportToProofReceipt,
  omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence,
  runOmegaWorkflowRuntimeAdapterConformance
} from "@omega/workflow-runtime-adapter";
import { startOmegaGraphWorkflowRuntimeProvider } from "@omega/workflow-graph-provider";
import { releaseNotes } from "../../serve-a-graph.ts";

export async function main() {
  const provider = await startOmegaGraphWorkflowRuntimeProvider({ workflow: releaseNotes });
  try {
    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest: provider.manifest,
      readinessOptions: { requiredProtocols: ["webhook"], rollbackRef: "rollback:notes-1.0" },
      tags: ["release-notes"], // (1)
      evidenceRefs: ["eval:notes-smoke"],
      checkedAt: "2026-09-25T09:00:00.000Z",
      headers: provider.headers,
      dispatch: { input: "Sync is twice as fast.", conversationId: "release-2.4" }, // (2)
      resume: {
        beforeResume: async ({ previousInvocationId }) => { // (3)
          await provider.approve({
            invocationId: previousInvocationId,
            approvalId: "publish",
            approved: true,
            approver: "release-bot"
          });
        }
      },
      resumePoll: false // (4)
    });
    for (const gate of report.gates) console.log(`${gate.id.padEnd(26)} ${gate.status}`);
    console.log(`report: ${report.status}`); // (5)
    const evidence = omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence(report, {
      uri: "s3://evidence/notes.json" // (6)
    });
    const receipt = omegaWorkflowRuntimeAdapterConformanceReportToProofReceipt(report, {
      surface: "release-notes"
    });
    console.log(`evidence ${evidence.kind} score ${evidence.score}; receipt ${receipt.surface}`);
    return { report, evidence, receipt };
  } finally {
    await provider.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
