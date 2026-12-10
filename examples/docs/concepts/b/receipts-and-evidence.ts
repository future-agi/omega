// Receipts and the promotion rules: the same change is decided from three sets of evidence. An
// independent pass promotes it; adding a failed check rejects it; a pass graded by the change's own
// author rejects it too.
import { createGroundTruthReceipt, decidePromotion, type GroundTruthReceipt } from "@omega/core";

const subject = { kind: "code", id: "fix-login-timeout" };

function receipt(verifierId: string, status: "passed" | "failed"): GroundTruthReceipt {
  return createGroundTruthReceipt({
    subject,
    verifier: { id: verifierId, kind: "execution", trustTier: "strong", independent: true }, // (1)
    checks: [{ id: "tests", status, assertions: ["the login suite exits 0"] }]
  });
}

export async function main() {
  const evidence: Record<string, GroundTruthReceipt[]> = {
    "a pass from ci-runner": [receipt("ci-runner", "passed")],
    "a pass from ci-runner and a fail from fuzzer": [
      receipt("ci-runner", "passed"),
      receipt("fuzzer", "failed")
    ],
    "a pass graded by coding-agent": [receipt("coding-agent", "passed")]
  };
  const decisions = [];
  for (const [label, receipts] of Object.entries(evidence)) {
    const producer = { id: "coding-agent" };
    const decision = decidePromotion({ subject, producer, receipts }); // (2)
    const policy = decision.metadata?.promotionPolicy as { reasonCodes: string[] }; // (3)
    console.log(`${label}: ${decision.decision} [${policy.reasonCodes.join(", ")}]`);
    decisions.push(decision);
  }
  return decisions;
}

if (process.argv[1] === import.meta.filename) await main();
