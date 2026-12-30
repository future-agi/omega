// Tutorial "Summarize a week of feedback", step 2: fan out over the folder. A map step runs the
// step 1 workflow once per item, three at a time, and returns the summaries in input order.
import { defineWorkflow, inputStep, mapStep, outputStep } from "@future-agi/omega-core";
import {
  expectStatus,
  feedbackApp,
  readFeedback,
  summarizeOne,
  type ItemSummary
} from "./01-summarize-one.ts";

export const summarizeWeek = defineWorkflow({
  name: "Summarize the week",
  steps: [
    inputStep(),
    mapStep("summaries", summarizeOne, { inputFrom: "input.items", maxConcurrency: 3 }), // (1)
    outputStep("final", { inputFrom: "nodes.summaries" }) // (2)
  ]
});

export async function main() {
  const items = await readFeedback();
  const run = await feedbackApp().runWorkflow(summarizeWeek, { items });
  for (const item of expectStatus(run, "succeeded").output as ItemSummary[]) {
    const urgent = item.urgent ? "URGENT " : "";
    console.log(`${item.id} ${item.sentiment.padEnd(8)} ${urgent}${item.summary}`);
  }
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
