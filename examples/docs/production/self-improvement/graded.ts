// Self-improvement: a graded change. A proposer prepares a change, a separate grader measures it on
// a held-out signal, and the verdict is sealed into a receipt that chains to the attempt before it.
import {
  runGradedSelfImprove,
  verifySelfImproveReceiptChain,
  type IndependentGrader,
  type SelfImproveProposer
} from "@omega/core";

const proposer: SelfImproveProposer = { // (1)
  propose: async ({ goal }) => ({
    summary: `Add a retry around the order lookup (${goal})`,
    head: "improve/order-lookup-retry",
    title: "Retry the order lookup once",
    diffHash: "sha256:9f2c1e"
  })
};

function graderScoring(candidateFitness: number): IndependentGrader {
  return { // (2)
    grade: async () => ({
      pass: candidateFitness >= 0.8,
      baselineFitness: 0.8,
      candidateFitness,
      evidence: `held-out suite: ${candidateFitness * 100}% of order questions answered`,
      gradedBy: "held-out order suite"
    })
  };
}

export async function main() {
  const common = {
    owner: "acme",
    repo: "support-bot",
    goal: "fewer failed order lookups",
    repoRoot: "/path/to/support-bot",
    base: "main",
    proposer,
    now: () => Date.parse("2026-09-25T06:00:00.000Z")
  };
  const first = await runGradedSelfImprove({ ...common, grader: graderScoring(0.9) });
  if (first.kind !== "graded") throw new Error("no change proposed");
  const second = await runGradedSelfImprove({
    ...common,
    grader: graderScoring(0.7),
    prevReceiptHash: first.receipt.receiptHash // (3)
  });
  if (second.kind !== "graded") throw new Error("no change proposed");

  const chain = verifySelfImproveReceiptChain([first.receipt, second.receipt]); // (4)
  const lines = [first, second].map(({ receipt, grade }, index) => {
    const change = `${grade.baselineFitness} -> ${grade.candidateFitness}`;
    return `attempt ${index + 1}: ${receipt.verdict} (${change})`;
  });
  lines.push(`receipt chain: ok ${chain.ok}, ${chain.checked} receipts`);
  for (const line of lines) console.log(line);
  return { first, second };
}

if (process.argv[1] === import.meta.filename) await main();
