// Step 2 of "Plan, execute and check": the same writer as a node of a verified task tree. A check
// you wrote decides whether the node's answer counts; a wrong answer is never accepted.
import {
  createProviderFromModel,
  runAgent,
  runVerifiedTaskTree,
  type ModelProvider,
  type NodeCertifier,
  type NodeSolver,
  type TreeEvent
} from "@future-agi/omega-core";
import { GOAL, idsIn, problemsIn, writerAgent } from "./01-fixed-plan.ts";

export const WRITER_ID = { id: "writer", lineage: ["docs-team"] };

export function solveOnce(provider: ModelProvider): NodeSolver {
  return async (node) => {
    const run = await runAgent(writerAgent(provider.id), node.goal, { providers: [provider] });
    return { output: String(run.content), producer: WRITER_ID }; // (1)
  };
}

export const certify: NodeCertifier = async (node) => {
  const asked = idsIn(node.goal);
  if (asked.length === 0) {
    const evidence = "the goal names no change";
    return { verdict: "insufficient", evidence, certificateKind: "execute" };
  }
  const problems = problemsIn(asked, String(node.output ?? "")); // (2)
  const passed = problems.length === 0;
  return {
    verdict: passed ? "pass" : "fail",
    evidence: passed ? `all ${asked.length} changes, no others` : problems.join("; "),
    certificateKind: "execute" // (3)
  };
};

const SHOWN = ["certify", "decompose", "compose_certify", "abandon"];

/** Prints what the tree decided about the whole release, in order. */
export function logRelease(event: TreeEvent) {
  if (event.goal !== GOAL || !SHOWN.includes(event.kind)) return;
  console.log(`${event.kind}: ${event.detail}`);
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const tree = await runVerifiedTaskTree(GOAL, {
    solve: solveOnce(provider),
    certify,
    decompose: async () => ({ subgoals: [] }), // (1)
    maxAttemptsPerNode: 1,
    maxDepth: 0,
    onEvent: logRelease
  });
  console.log(`verified=${tree.verified} evidence: ${tree.root.evidence}`); // (2)
  return tree;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
