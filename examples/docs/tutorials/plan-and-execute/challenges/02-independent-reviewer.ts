// Challenge 2 of "Plan, execute and check": a reviewer the writer cannot be. It allows a verdict
// only when an executed check backs it, and the tree refuses it if it shares the writer's lineage.
import {
  ORGAN_HOOK_CONTRACT_VERSION,
  createProviderFromModel,
  runVerifiedTaskTree,
  type ModelProvider,
  type OrganHook
} from "@future-agi/omega-core";
import { GOAL } from "../01-fixed-plan.ts";
import { releaseTree } from "../04-split-the-work.ts";

export function reviewer(lineage: string[] = ["release-review"]): OrganHook {
  return {
    version: ORGAN_HOOK_CONTRACT_VERSION,
    id: "reviewer",
    mode: "gate", // (1)
    points: ["verdict"],
    producer: { id: "reviewer", lineage }, // (2)
    invoke: ({ certificate }) => {
      const executed = certificate?.certificateKind === "execute";
      const evidence = executed ? "an executed check backs it" : "no executed check behind it";
      return { effects: [{ kind: "gate", decision: executed ? "allow" : "deny", evidence }] };
    }
  };
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  gate: OrganHook = reviewer()
) {
  const tree = await runVerifiedTaskTree(GOAL, { ...releaseTree(provider), hooks: [gate] });
  const tally = new Map<string, number>();
  for (const event of tree.lifecycleEvents ?? []) {
    const effect = event.effects?.find((each) => each.kind === "gate");
    const outcome = effect?.kind === "gate" ? effect.decision : `${event.kind} (${event.reason})`;
    if (event.kind !== "activated") tally.set(outcome, (tally.get(outcome) ?? 0) + 1); // (3)
  }
  for (const [outcome, count] of tally) console.log(`reviewer ${outcome}: ${count} verdict(s)`);
  console.log(`verified=${tree.verified}`);
  return tree;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
