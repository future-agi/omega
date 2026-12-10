// The "Check that it works" block of "Write a model-graded judge": run judge.ts against recorded
// OpenAI responses. For each question the desk answers, then the judge replies with its verdict:
// a correct paraphrase, an answer that misses the facts, and a close paraphrase.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { REFERENCES, RUBRIC, main as grade } from "./judge.ts";

export const ANSWERS: Record<string, string> = {
  "refund-window": "You can get your money back for up to a month after you buy.",
  "refund-timing": "Refunds are processed quickly once we approve them.",
  damaged: "Sorry about that. Please send us a photo of the damage and we'll ship you a replacement."
};
export const VERDICTS: Record<string, string> = {
  "refund-window": "SCORE: 1",
  "refund-timing": "SCORE: 0",
  damaged: "SCORE: 1"
};

/** Per question: the desk's answer, then the judge's verdict on it. */
export const fixture: ReplayFixture = {
  exchanges: REFERENCES.flatMap((row, index) => [
    replyExchange(MODELS.openai, { id: `a${index}`, text: ANSWERS[row.rowId]! }, {
      userIncludes: [row.taskInput]
    }),
    replyExchange(MODELS.openai, { id: `j${index}`, text: VERDICTS[row.rowId]! }, {
      system: RUBRIC,
      userIncludes: [`Reference answer:\n${row.correction}`, `Candidate answer:\n${ANSWERS[row.rowId]}`]
    })
  ])
};

export async function main() {
  return withReplay(fixture, grade);
}

if (process.argv[1] === import.meta.filename) await main();
