// The learning loop's inputs from outside a run: a benchmark outcome becomes a review-gated
// learning experience, and a promoted dispatch policy becomes a memory the agents recall.
import {
  InMemoryMemoryStore,
  benchmarkOutcomeToLearningExperience,
  createWorkflowDispatchPolicyPromotionReceipt,
  workflowDispatchPolicyPromotionReceiptToMemoryRecordInput
} from "@omega/core";

export async function main() {
  const experience = benchmarkOutcomeToLearningExperience({ // (1)
    benchmark: "terminal-bench",
    taskId: "fix-permissions",
    resolved: false,
    failureMode: "agent_timeout",
    lesson: "Check file permissions before editing a script."
  });
  const noLesson = benchmarkOutcomeToLearningExperience({ // (2)
    benchmark: "terminal-bench", taskId: "fix-permissions", resolved: false
  });
  const isPrivate = experience?.metadata?.benchmarkPrivate;
  console.log(`benchmark: ${experience?.outcome}, private ${isPrivate}`);
  console.log(`without a lesson: ${noLesson === undefined ? "nothing to learn" : "experience"}`);

  const receipt = createWorkflowDispatchPolicyPromotionReceipt({ // (3)
    candidateId: "route-refunds-to-billing",
    policyPatch: "Send refund questions to the billing agent, not the order desk.",
    evidence: "held-out routing eval 18/20 vs 12/20",
    promotionGate: "adaptation-promotion-gate",
    currentScore: 0.6,
    expectedScore: 0.9,
    scoreDelta: 30,
    promotedAt: "2026-09-27T09:00:00.000Z"
  });
  const memory = new InMemoryMemoryStore();
  const record = workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(receipt, {
    agentId: "router" // (4)
  });
  await memory.put(record);
  const query = { text: "refund questions", scopes: ["agent" as const], agentId: "router" };
  const [hit] = await memory.search(query);
  console.log(`${receipt.receiptId}: ${hit?.record.kind} memory "${hit?.record.content}"`);
  return { experience, noLesson, receipt, hit };
}

if (process.argv[1] === import.meta.filename) await main();
