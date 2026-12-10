// The command behind "Check that it works" on "Answer a hard question with a heavy swarm": the
// swarm against recorded OpenAI replies (no key, no network). The roles call the model at the same
// time, so each reply is picked by the JSON stage the request's user message carries, not by
// arrival order.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/heavy-swarm/run-a-heavy-swarm-check.ts
import { lastUserText, type ModelRequestView, type ReplyOptions, withRoutedReplay } from "@omega/core/testing";
import { main as swarm } from "./run-a-heavy-swarm.ts";

export const MODEL = "openai:gpt-4o-mini";

export const SUB_QUESTIONS: Readonly<Record<string, string>> = {
  research: "How often are spot instances reclaimed in our region overnight?",
  analysis: "What does a reclaimed instance cost a nightly job that has no checkpoints?",
  alternatives: "Which cheaper options exist besides spot instances?",
  verification: "Which risks would make the move a mistake?"
};
export const ROLE_OUTPUTS: Readonly<Record<string, string>> = {
  research: "Overnight reclaim rates in the region are about 5 percent per hour.",
  analysis: "A job without checkpoints restarts from zero when reclaimed.",
  alternatives: "Reserved capacity saves about 30 percent with no reclaims.",
  verification: "Jobs past the 6 a.m. deadline delay the morning reports."
};
export const FIRST_ANSWER = "Move the batch jobs to spot instances.";
export const OBJECTIONS = "The answer ignores reclaims: jobs without checkpoints can miss the 6 a.m. deadline.";
export const REVISED_ANSWER = "Move the jobs that checkpoint to spot instances; keep the rest on reserved capacity.";

/** The JSON document the swarm sends as a run's user message. */
export function swarmData(view: ModelRequestView): Record<string, unknown> {
  return JSON.parse(lastUserText(view)) as Record<string, unknown>;
}

/** Each generated agent's turn, picked by its stage and, for a role, by its name. */
export function swarmTurn(view: ModelRequestView): ReplyOptions {
  const data = swarmData(view);
  switch (data.stage) {
    case "plan":
      return { text: JSON.stringify({ questions: SUB_QUESTIONS }) };
    case "role":
      return { text: ROLE_OUTPUTS[data.role as string]! };
    case "synthesize":
      return { text: data.previousAnswer === undefined ? FIRST_ANSWER : REVISED_ANSWER };
    case "verify":
      return { text: data.answer === FIRST_ANSWER ? OBJECTIONS : "NO_OBJECTIONS" };
    default:
      throw new Error(`no recorded reply for the stage ${JSON.stringify(data.stage)}`);
  }
}

export async function main() {
  return withRoutedReplay(MODEL, swarmTurn, () => swarm());
}

if (process.argv[1] === import.meta.filename) await main();
