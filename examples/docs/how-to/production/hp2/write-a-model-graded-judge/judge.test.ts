// Tests "Write a model-graded judge": the desk answers each question and the judge grades each
// answer, both through the real OpenAI provider code against recorded responses; the judge sees the
// rubric, the reference and the answer; the word-overlap scorer fails the paraphrases.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWERS, main as withRecordedAnswers } from "./judge-output.ts";
import { REFERENCES, RUBRIC, judge, main } from "./judge.ts";

test("check that it works: the judge passes both paraphrases; word overlap passes none", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRecordedAnswers();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "refund-window: judge 1 pass, word overlap 0.00 fail",
    "refund-timing: judge 0 fail, word overlap 0.00 fail",
    "damaged: judge 1 pass, word overlap 0.50 fail",
    "pass rate: judge 0.67, word overlap 0.00"
  ]);
  assert.equal(requests.length, 6, "one answer and one verdict per question");
  const judgeRequests = requests.filter((request) => request.view.system === RUBRIC);
  assert.equal(judgeRequests.length, 3);
  assert.deepEqual(result.judged.rowResults.map((row) => row.actualOutput), REFERENCES.map((row) => ANSWERS[row.rowId]));
  assert.deepEqual(result.judged.rowResults.map((row) => row.expectedOutput), REFERENCES.map((row) => row.correction));
  assert.equal(typeof main, "function");
});

test("step 2: a verdict with no SCORE line comes back as NaN", async () => {
  const { withReplay } = await import("@omega/core/testing");
  const { replyExchange } = await import("@omega/core/testing");
  const { MODELS } = await import("../../../../_shared/models.ts");
  const { result } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { text: "The answer looks fine to me." })] },
    async () => judge("Refunds are allowed within 30 days.", "You have 30 days.")
  );
  assert.ok(Number.isNaN(result));
});
