// OmegaEvidenceProofReceiptInput: one receipt with its status derived from the checks, and the same
// receipt with `status: "passed"` written over a failed check. The summary that
// `omega proof validate --require-passed` uses still refuses the second one.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import {
  createOmegaEvidenceProofReceipt,
  summarizeOmegaProofReceiptStatus,
  type OmegaEvidenceProofReceiptInput
} from "@omega/core";

const input: OmegaEvidenceProofReceiptInput = {
  surface: "support-bot-release-gate", // (1)
  subject: { kind: "agent", id: "support-bot", ref: "2.1.0" },
  checks: [
    { id: "eval-suite", status: "passed", assertions: ["omega eval: 12/12 cases passed"] },
    { id: "latency-p95", status: "failed", assertions: ["p95 latency 3100 ms, budget 2000 ms"] }
  ],
  generatedAt: "2026-09-25T09:00:00.000Z", // (2)
  evidenceRefs: { eval: ["eval-results.json", "eval-results.json"], latency: ["p95.json"] }, // (3)
  metrics: { latencyP95Ms: 3100 },
  metadata: { pipeline: "release" }
};

export function main() {
  const derived = createOmegaEvidenceProofReceipt(input);
  const claimed = createOmegaEvidenceProofReceipt({ ...input, status: "passed" }); // (4)
  return { derived, claimed, summaries: [derived, claimed].map(summarizeOmegaProofReceiptStatus) };
}

if (process.argv[1] === import.meta.filename) {
  const { derived, claimed, summaries } = main();
  const rows = [["derived", derived, summaries[0]], ["claimed", claimed, summaries[1]]] as const;
  for (const [label, receipt, summary] of rows) {
    console.log(`${label}: status ${receipt.status}; passes --require-passed: ${summary?.passed}`);
    console.log(`  ${summary?.summary}`);
  }
}
