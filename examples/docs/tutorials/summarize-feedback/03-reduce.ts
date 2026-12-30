// Tutorial "Summarize a week of feedback", step 3: reduce. An agent writes the weekly digest from
// the item summaries and cites the ids of the items behind each line; your code checks the ids.
import {
  agentStep,
  defineWorkflow,
  inputStep,
  mapStep,
  outputStep,
  type OmegaWorkflowLike
} from "@future-agi/omega-core";
import {
  MODEL,
  expectStatus,
  feedbackApp,
  readFeedback,
  summarizeOne,
  type ItemSummary
} from "./01-summarize-one.ts";

export const digestWriter = {
  id: "digest-writer",
  name: "Digest writer",
  instructions:
    "Write the team's weekly digest of customer feedback from the item summaries: at most five " +
    "lines, the urgent items first. End each point with the ids of its items in brackets, " +
    "such as [fb-03].",
  model: MODEL,
  tools: []
};

export function weeklyDigest(perItem: OmegaWorkflowLike = summarizeOne) { // (1)
  return defineWorkflow({
    name: "Weekly feedback digest",
    outputNodeId: "result",
    steps: [
      inputStep(),
      mapStep("summaries", perItem, { inputFrom: "input.items", maxConcurrency: 3 }),
      agentStep("digest", digestWriter, {
        input: "This week's feedback summaries: {{nodes.summaries}}", // (2)
        inline: true // (3)
      }),
      outputStep("result", {
        input: { summaries: "{{nodes.summaries}}", digest: "{{nodes.digest.content}}" }
      })
    ]
  });
}

export type Digest = { summaries: ItemSummary[]; digest: string };

/** The ids the digest cites, the ones that name no item, and the items it leaves out. */
export function checkCitations({ summaries, digest }: Digest) {
  const ids = new Set(summaries.map((item) => item.id));
  const cited = new Set([...digest.matchAll(/\[([^\]]+)\]/g)].flatMap((m) => m[1]!.split(/,\s*/)));
  return {
    unknown: [...cited].filter((id) => !ids.has(id)), // (1)
    uncited: [...ids].filter((id) => !cited.has(id))
  };
}

export function tally(summaries: readonly ItemSummary[]) {
  const count = (sentiment: string) => summaries.filter((s) => s.sentiment === sentiment).length;
  const urgent = summaries.filter((s) => s.urgent).map((s) => s.id);
  return `${summaries.length} items: ${count("positive")} positive, ${count("neutral")} neutral, ` +
    `${count("negative")} negative; urgent: ${urgent.join(", ") || "none"}`;
}

export function printDigest(output: Digest) {
  const { unknown, uncited } = checkCitations(output);
  console.log(tally(output.summaries));
  console.log(output.digest);
  const list = (ids: string[]) => ids.join(", ") || "none";
  console.log(`unknown ids: ${list(unknown)}; uncited: ${list(uncited)}`);
}

export async function main() {
  const items = await readFeedback();
  const run = await feedbackApp().runWorkflow(weeklyDigest(), { items });
  printDigest(expectStatus(run, "succeeded").output as Digest);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
