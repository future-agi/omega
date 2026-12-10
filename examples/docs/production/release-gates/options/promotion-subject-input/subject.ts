// PromotionSubjectInput: what a promotion is about. Its references are recorded on the decision;
// its process names the producer when you pass none; its declared risk raises the tier required.
import { createGroundTruthReceipt, decidePromotion, type PromotionSubjectInput } from "@omega/core";

const receipt = (subject: PromotionSubjectInput, trustTier: "medium" | "strong") =>
  createGroundTruthReceipt({
    subject,
    verifier: { id: "ci-runner", kind: "execution", trustTier, independent: true },
    checks: [{ id: "tool-tests", status: "passed", assertions: ["the new tool's tests pass"] }]
  });

export function main() {
  const subject: PromotionSubjectInput = {
    kind: "tool", // (1)
    id: "tool:csv-export",
    ref: "git:4f2c9e1", // (2)
    artifactRefs: [{ protocol: "omega-artifact-ref/v0", id: "csv-export.ts", kind: "file" }],
    processRef: {
      protocol: "omega-agent-process-ref/v0",
      id: "run-7",
      agentId: "builder-agent" // (3)
    },
    metadata: { requestedBy: "ops" }
  };
  const recorded = decidePromotion({ subject, receipts: [receipt(subject, "medium")] });
  const selfGraded = decidePromotion({
    subject,
    receipts: [createGroundTruthReceipt({
      subject,
      verifier: { id: "builder-agent", kind: "execution", trustTier: "strong", independent: false },
      checks: [{ id: "self-test", status: "passed", assertions: ["it works"] }]
    })]
  });

  const risky = { ...subject, riskTier: "strong" as const }; // (4)
  const blastRadius = { scope: "org" as const, description: "every workspace" };
  const wide = { ...subject, blastRadius }; // (5)
  const hygiene = { ...subject, metadata: { evidenceHygiene: { benchmarkGoldUsed: true } } }; // (6)
  return {
    recorded,
    selfGraded,
    risky: decidePromotion({ subject: risky, receipts: [receipt(risky, "medium")] }),
    wide: decidePromotion({ subject: wide, receipts: [receipt(wide, "medium")] }),
    wideStrong: decidePromotion({ subject: wide, receipts: [receipt(wide, "strong")] }),
    hygiene: decidePromotion({ subject: hygiene, receipts: [receipt(hygiene, "medium")] })
  };
}

if (process.argv[1] === import.meta.filename) main();
