// Tests the "Keep the reasoning" variation of "Write a model-graded judge": the judge is shown the
// rubric and the verdict schema, its JSON verdict becomes the row's score and reasoning, a verdict that
// still breaks the schema after runJson's repair turn scores 0 with the error as its reasoning, and a
// vendor error stops the grading.
// The judge is the real OpenAI provider code against recorded responses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runModelGradedEval } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { ANSWERS } from "./judge-output.ts";
import { REFERENCES } from "./judge.ts";
import { JSON_RUBRIC, createStructuredJudge, main, verdictOutput } from "./structured-judge.ts";

const verdict = (id: string, text: string, answer: string): ReplayExchange =>
  replyExchange(MODELS.openai, { id, text }, { userIncludes: [`Candidate answer:\n${answer}`] });
/** A bad verdict, and the same verdict again on runJson's repair turn. */
const twice = (id: string, text: string, answer: string): ReplayExchange[] => [verdict(id, text, answer), verdict(`${id}r`, text, answer)];

test("a JSON verdict gives each row its score and keeps the judge's reasoning", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: graded, requests } = await withReplay({
    exchanges: [
      verdict("v1", '{"score":1,"reasoning":"A month after buying is the 30-day window."}', ANSWERS["refund-window"]!),
      verdict("v2", '{"score":0,"reasoning":"It gives neither the payment method nor the 5 days."}', ANSWERS["refund-timing"]!),
      verdict("v3", '{"score":1,"reasoning":"It asks for a photo and promises a replacement."}', ANSWERS.damaged!)
    ]
  }, () => main(ANSWERS));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "refund-window: 1 pass (A month after buying is the 30-day window.)",
    "refund-timing: 0 fail (It gives neither the payment method nor the 5 days.)",
    "damaged: 1 pass (It asks for a photo and promises a replacement.)"
  ]);
  assert.equal(graded.result.passRate, 2 / 3);
  assert.equal(requests.length, 3, "one judge call per row, and no call to the desk");
  for (const [index, request] of requests.entries()) {
    assert.ok(request.view.system.startsWith(JSON_RUBRIC), "the rubric is the judge's instructions");
    assert.ok(request.view.system.includes(JSON.stringify(verdictOutput.schema)), "the judge is shown the schema");
    assert.ok(request.view.messages.some((m) => m.text.includes(`Reference answer:\n${REFERENCES[index]!.correction}`)));
  }
});

test("a verdict that still breaks the schema after the repair turn scores 0, and its reasoning says why", async () => {
  const answers = { "refund-window": "a", "refund-timing": "b", damaged: "c" };
  // The provider reads fetch when it is created, so the judge is created inside the replay.
  const { result: { result, judge } } = await withReplay({
    exchanges: [
      ...twice("m1", '{"score":1.4,"reasoning":"Better than the reference."}', "a"),
      ...twice("m2", '{"score":1,"reasoning":"Fine.","confidence":"high"}', "b"),
      ...twice("m3", "SCORE: 1", "c")
    ]
  }, async () => {
    const judge = createStructuredJudge();
    const result = await runModelGradedEval(REFERENCES, "returns-desk", { outputs: { "returns-desk": answers }, scorer: judge.scorer });
    return { result, judge };
  });
  assert.deepEqual(result.rowResults.map((row) => [row.score, row.passed]), [[0, false], [0, false], [0, false]]);
  assert.match(judge.reasons[0]!, /^unreadable verdict: Structured output failed validation: \$\.score /);
  assert.match(judge.reasons[1]!, /^unreadable verdict: Structured output failed validation: .*confidence/);
  assert.match(judge.reasons[2]!, /^unreadable verdict: Structured output expected JSON/);
});

test("a vendor error is not a verdict: it stops the grading", async () => {
  let reasons: string[] = [];
  const refused: ReplayExchange = {
    request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
    response: { status: 500, json: { error: { message: "The server had an error.", type: "server_error" } } }
  };
  await assert.rejects(withReplay({ exchanges: [refused] }, () => {
    const judge = createStructuredJudge();
    reasons = judge.reasons;
    return runModelGradedEval(REFERENCES.slice(0, 1), "returns-desk", {
      outputs: { "returns-desk": { "refund-window": "a" } },
      scorer: judge.scorer
    });
  }), /500|The server had an error/);
  assert.deepEqual(reasons, []);
});

test("a verdict without its reasoning also scores 0", async () => {
  const { result: { result, judge } } = await withReplay({
    exchanges: twice("r1", '{"score":1}', "a")
  }, async () => {
    const judge = createStructuredJudge();
    const result = await runModelGradedEval(REFERENCES.slice(0, 1), "returns-desk", {
      outputs: { "returns-desk": { "refund-window": "a" } },
      scorer: judge.scorer
    });
    return { result, judge };
  });
  assert.equal(result.rowResults[0]!.score, 0);
  assert.match(judge.reasons[0]!, /^unreadable verdict: Structured output failed validation: .*reasoning/);
});
