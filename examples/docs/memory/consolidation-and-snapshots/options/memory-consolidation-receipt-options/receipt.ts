// MemoryConsolidationReceiptOptions: the review decision and its evidence decide whether a plan
// may be applied: `ready`, `held` while something is pending, or `blocked`.
import { createMemoryConsolidationReceipt } from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main() {
  const { plan } = await duplicateStore();
  const status = (options = {}) => createMemoryConsolidationReceipt(plan, options).status;
  const receipt = createMemoryConsolidationReceipt(plan, {
    reviewStatus: "approved",
    actorId: "rest-cycle",
    cycleId: "nightly-2026-09-25", // (1)
    metadata: { ticket: "OPS-12" }
  });
  return {
    pending: status(), // (2)
    approved: status({ reviewStatus: "approved" }), // (3)
    rejected: status({ reviewStatus: "rejected" }),
    evalRequired: status({ reviewStatus: "approved", requireEvalEvidence: true }), // (4)
    evalGiven: status({
      reviewStatus: "approved",
      requireEvalEvidence: true,
      evalEvidenceRefs: ["eval:recall-2026-09-25"] // (5)
    }),
    recorded: {
      cycleId: receipt.cycleId,
      actorId: receipt.actorId,
      decision: receipt.applyDecision
    }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
