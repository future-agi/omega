// Challenge 1 of "Plan, execute and check": plan before the first draft, as a plan-and-execute
// agent does, instead of splitting only after drafts fail.
import {
  createProviderFromModel,
  runVerifiedTaskTree,
  type ModelProvider,
  type TreeEvent
} from "@future-agi/omega-core";
import { GOAL } from "../01-fixed-plan.ts";
import { logRelease } from "../02-check-each-answer.ts";
import { printTree, releaseTree } from "../04-split-the-work.ts";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const tree = await runVerifiedTaskTree(GOAL, {
    ...releaseTree(provider),
    fanOut: { decide: () => ({ kind: "fan-out", reason: "plan before any draft" }) }, // (1)
    onEvent: (event: TreeEvent) => {
      if (event.kind === "fanout_decided") console.log(`plan: ${event.detail}`); // (2)
      logRelease(event);
    }
  });
  printTree(tree);
  return tree;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
