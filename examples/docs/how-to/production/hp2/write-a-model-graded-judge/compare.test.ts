// Tests the "Baseline against candidate" variation of "Write a model-graded judge": one evaluator
// grades each model's answers, looked up by model id, with the same judge; the judge sees each answer
// once. The judge is the real OpenAI provider code against recorded responses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { compare } from "./compare.ts";
import { REFERENCES, RUBRIC } from "./judge.ts";

const baseline = {
  "refund-window": "You can return things.",
  "refund-timing": "Refunds take a while.",
  damaged: "Send a photo of the damage and we will ship a replacement."
};
const candidate = {
  "refund-window": "You have 30 days from purchase to ask for a refund.",
  "refund-timing": "It reaches your original payment method within 5 business days.",
  damaged: "Please send a photo of the damage; we'll ship a replacement."
};

test("the same judge grades both models' answers, and the candidate passes more rows", async () => {
  const verdicts = { baseline: ["SCORE: 0", "SCORE: 0.5", "SCORE: 1"], candidate: ["SCORE: 1", "SCORE: 1", "SCORE: 1"] };
  const exchanges = (["baseline", "candidate"] as const).flatMap((model) => REFERENCES.map((row, index) =>
    replyExchange(MODELS.openai, { id: `${model}${index}`, text: verdicts[model][index]! }, {
      system: RUBRIC,
      userIncludes: [`Reference answer:\n${row.correction}`, `Candidate answer:\n${({ baseline, candidate })[model][row.rowId as keyof typeof baseline]}`]
    })));
  const { result, requests } = await withReplay({ exchanges }, () => compare({ baseline, candidate }));
  assert.deepEqual(result, { baseline: 1 / 3, candidate: 1 });
  assert.equal(requests.length, 6, "one verdict per row per model");
});
