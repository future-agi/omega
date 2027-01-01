// Step 4 of "Plan, execute and check": re-planning. When the whole release keeps failing its
// check, a model plans it as smaller sub-steps, each sub-step is written and checked on its own,
// and the joined notes must pass the release's check before the tree accepts them.
import {
  createProviderFromModel,
  llmNodeDecomposer,
  runVerifiedTaskTree,
  type ChildComposer,
  type ModelProvider,
  type TreeResult,
  type VerifiedTaskTreeOptions
} from "@future-agi/omega-core";
import { GOAL } from "./01-fixed-plan.ts";
import { certify, logRelease } from "./02-check-each-answer.ts";
import { solveWithFeedback } from "./03-reflect.ts";

export const PLAN =
  "Split these release notes into one sub-step per kind of change, features first. " +
  "Name every change id the sub-step covers.";

export const joinSections: ChildComposer = (_parent, children) =>
  children.map((child) => String(child.output)).join("\n");

export function releaseTree(provider: ModelProvider): VerifiedTaskTreeOptions {
  return {
    solve: solveWithFeedback(provider),
    certify, // (1)
    decompose: llmNodeDecomposer({ model: provider, instructions: PLAN }), // (2)
    compose: joinSections, // (3)
    maxAttemptsPerNode: 2,
    maxDepth: 1, // (4)
    onEvent: logRelease
  };
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const tree = await runVerifiedTaskTree(GOAL, releaseTree(provider));
  printTree(tree);
  return tree;
}

/** One line per node, indented by depth, then the notes the tree accepted. */
export function printTree(tree: TreeResult) {
  for (const node of tree.nodes) {
    const how = node.childIds.length === 0 ? ""
      : node.attempts === 0 ? " (split before any draft)"
      : ` (${node.attempts} drafts rejected, then split)`;
    console.log(`${"  ".repeat(node.depth)}${node.status} ${node.goal}${how}`);
  }
  console.log(String(tree.root.output));
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
