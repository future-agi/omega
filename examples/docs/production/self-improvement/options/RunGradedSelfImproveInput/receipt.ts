// RunGradedSelfImproveInput: what the receipt seals (owner, repo, goal, proposalId and the time
// from `now`), what only the proposer and grader see (repoRoot, base), and a proposer with nothing
// to do.
import {
  runGradedSelfImprove,
  type IndependentGrader,
  type SelfImproveProposer
} from "@omega/core";

export async function main() {
  const seen: string[] = [];
  const proposer: SelfImproveProposer = {
    propose: async ({ goal, repoRoot, base }) => { // (1)
      seen.push(`proposer saw: "${goal}" in ${repoRoot}, against ${base}`);
      const summary = "Retry the order lookup once";
      return { summary, head: "improve/retry", title: summary, diffHash: "sha256:9f2c1e" };
    }
  };
  const grader: IndependentGrader = {
    grade: async ({ proposal, base }) => { // (2)
      seen.push(`grader saw: ${proposal.head} against ${base}`);
      return { pass: true, baselineFitness: 0.8, candidateFitness: 0.9, evidence: "held-out: 90%" };
    }
  };
  const input = {
    owner: "acme",
    repo: "support-bot",
    goal: "fewer failed order lookups",
    repoRoot: "/path/to/support-bot",
    base: "main",
    proposer,
    grader,
    proposalId: "proposal-42", // (3)
    now: () => Date.parse("2026-09-25T06:00:00.000Z") // (4)
  };
  const graded = await runGradedSelfImprove(input);
  if (graded.kind !== "graded") throw new Error("no change proposed");
  const { receipt } = graded;
  const nothing: SelfImproveProposer = { propose: async () => undefined };
  const idle = await runGradedSelfImprove({ ...input, proposer: nothing }); // (5)
  const lines = [
    ...seen,
    `receipt: ${receipt.owner}/${receipt.repo}, "${receipt.goal}", ${receipt.proposalId}, ` +
      `${receipt.gradedAt}`,
    `receipt fields: ${Object.keys(receipt).join(", ")}`,
    `a proposer that returns nothing: ${idle.kind}`
  ];
  for (const line of lines) console.log(line);
  return { graded, idle, lines };
}

if (process.argv[1] === import.meta.filename) await main();
