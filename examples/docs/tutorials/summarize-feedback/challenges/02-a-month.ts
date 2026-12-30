// Challenge 2 of "Summarize a week of feedback": summarize several weeks in one run. A map step
// runs the whole weekly digest workflow, its own map step included, once per week.
import { defineWorkflow, inputStep, mapStep, outputStep } from "@future-agi/omega-core";
import { expectStatus, feedbackApp, readFeedback, type Feedback } from "../01-summarize-one.ts";
import { tally, weeklyDigest, type Digest } from "../03-reduce.ts";

export const monthlyDigest = defineWorkflow({
  name: "Monthly feedback digest",
  steps: [
    inputStep(),
    mapStep("weeks", weeklyDigest(), { inputFrom: "input.weeks", maxConcurrency: 1 }), // (1)
    outputStep("result", { inputFrom: "nodes.weeks" })
  ]
});

export async function main() {
  const items = await readFeedback();
  const weeks: { items: Feedback[] }[] = [{ items: items.slice(0, 5) }, { items: items.slice(5) }];
  const run = await feedbackApp().runWorkflow(monthlyDigest, { weeks });
  for (const [index, week] of (expectStatus(run, "succeeded").output as Digest[]).entries()) {
    console.log(`week ${index + 1}: ${tally(week.summaries)}`);
  }
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
