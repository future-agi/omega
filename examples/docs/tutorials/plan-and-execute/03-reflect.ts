// Step 3 of "Plan, execute and check": reflection. A rejected answer is retried, and the retry is
// told what the check found, so the writer fixes that instead of guessing again.
import {
  createProviderFromModel,
  runAgent,
  runVerifiedTaskTree,
  type ModelProvider,
  type NodeSolver
} from "@future-agi/omega-core";
import { GOAL, writerAgent } from "./01-fixed-plan.ts";
import { certify, logRelease, WRITER_ID } from "./02-check-each-answer.ts";

export function solveWithFeedback(provider: ModelProvider): NodeSolver {
  return async (node, { feedback }) => {
    const ask = feedback === undefined
      ? node.goal
      : `${node.goal}\nYour last draft was rejected: ${feedback}. Fix that; keep the rest.`; // (1)
    const run = await runAgent(writerAgent(provider.id), ask, { providers: [provider] });
    return { output: String(run.content), producer: WRITER_ID };
  };
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const tree = await runVerifiedTaskTree(GOAL, {
    solve: solveWithFeedback(provider),
    certify,
    decompose: async () => ({ subgoals: [] }),
    maxAttemptsPerNode: 2, // (1)
    maxDepth: 0,
    onEvent: logRelease
  });
  console.log(`verified=${tree.verified} after ${tree.root.attempts} drafts`);
  console.log(String(tree.root.output));
  return tree;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
