// GroundTruthContractInput: what a subject needs before a success claim about it is believed.
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  type GroundTruthVerifier
} from "@omega/memory";

export async function main() {
  const contract = createGroundTruthContract({
    id: "memory-billing-facts", // (1)
    subjectKind: "memory", // (2)
    requiredTrustTier: "medium", // (3)
    allowedOracleKinds: ["human_review", "execution"], // (4)
    requiredEvidenceRefs: ["terms-page", "terms-page"], // (5)
    freshnessMs: 30 * 24 * 60 * 60 * 1000, // (6)
    coverage: { facts: "payment terms" },
    metadata: { owner: "finance" }
  });
  console.log(`insufficientDisposition: ${contract.insufficientDisposition}`); // (7)
  console.log(`requiredEvidenceRefs: ${JSON.stringify(contract.requiredEvidenceRefs)}`);

  const subject = { kind: "memory", id: "mev_terms" };
  const person: GroundTruthVerifier = {
    id: "dana", kind: "human_review", trustTier: "strong", independent: true
  };
  const attempts: Record<string, GroundTruthVerifier> = {
    "a strong human review": person,
    "a model judge": { ...person, id: "judge", kind: "model_judge" },
    "a weak human review": { ...person, trustTier: "weak" }
  };
  const outcomes: Record<string, string> = {};
  for (const [label, verifier] of Object.entries(attempts)) {
    try {
      const receipt = createGroundTruthReceipt({
        subject, contract, verifier, generatedAt: "2020-01-01T00:00:00.000Z",
        checks: [
          { id: "c1", status: "passed", assertions: ["30 days"], evidenceRefs: ["terms-page"] }
        ]
      });
      outcomes[label] = `built, ${receipt.status}`;
    } catch (error) {
      outcomes[label] = `refused: ${(error as Error).message}`;
    }
  }
  try {
    createGroundTruthReceipt({ subject, contract, verifier: person,
      checks: [{ id: "c1", status: "passed", assertions: ["30 days"] }] }); // (8)
  } catch (error) {
    outcomes["no evidence ref"] = `refused: ${(error as Error).message}`;
  }
  for (const [label, outcome] of Object.entries(outcomes)) console.log(`${label}: ${outcome}`);
  return { contract, outcomes };
}

if (process.argv[1] === import.meta.filename) await main();
