// GroundTruthQuorumPolicy: how many independent, diverse checks must agree. The contract records
// it; decidePromotion (in @omega/core) is what refuses a promotion that does not meet it.
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  decidePromotion,
  type GroundTruthQuorumPolicy
} from "@omega/core";

export async function main() {
  const withQuorum = (quorum: GroundTruthQuorumPolicy, escalate = false) =>
    createGroundTruthContract({
      subjectKind: "memory", requiredTrustTier: "medium",
      allowedOracleKinds: ["human_review", "execution"], quorum,
      ...(escalate ? { insufficientDisposition: "needs_human" as const } : {})
    });
  const contract = withQuorum({
    minDecisiveOracles: 2.9, // (1)
    minDistinctKinds: 2,
    minIndependentOracles: 1,
    requireRefutation: false, // (2)
    rejectWarnings: true,
    maxOracles: 4
  });
  console.log(`stored quorum: ${JSON.stringify(contract.quorum)}`);

  const subject = { kind: "memory", id: "mev_terms" };
  const receipt = createGroundTruthReceipt({ // (3)
    subject, contract,
    verifier: { id: "dana", kind: "human_review", trustTier: "strong", independent: true },
    checks: [{ id: "review", status: "passed", assertions: ["30 days"] }]
  });
  const producer = { id: "billing-agent" };
  const policy = (decision: ReturnType<typeof decidePromotion>) =>
    (decision.metadata?.promotionPolicy as { reasonCodes: string[] }).reasonCodes;
  const demanded = decidePromotion({ subject, producer, receipts: [receipt], contract }); // (4)
  const escalated = decidePromotion({
    subject, producer, receipts: [receipt], contract: withQuorum({ minDecisiveOracles: 2 }, true)
  });
  const plain = decidePromotion({ subject, producer, receipts: [receipt] });
  console.log(`receipt: ${receipt.status}`);
  console.log(`with the quorum: ${demanded.decision} ${JSON.stringify(policy(demanded))}`);
  console.log(`with needs_human as the disposition: ${escalated.decision}`);
  console.log(`without a contract: ${plain.decision} ${JSON.stringify(policy(plain))}`);

  let refused = "";
  try {
    withQuorum({ minDistinctKinds: -1 }); // (5)
  } catch (error) {
    refused = (error as Error).message;
  }
  console.log(refused);
  return { contract, receipt, demanded, escalated, plain, refused };
}

if (process.argv[1] === import.meta.filename) await main();
