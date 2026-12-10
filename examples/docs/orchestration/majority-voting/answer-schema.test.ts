// ada and bo give the same object with its keys in a different order: one key, two votes. cy lists
// the same labels in another order, which is a different answer. di's reply is not valid JSON for
// the schema, so di is a failure and the majority is 2 of the 3 successful votes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRoutedReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./answer-schema.ts";

const replies: Record<string, string> = {
  ada: '{"verdict":"approve","labels":["docs","ci"]}',
  bo: '{"labels":["docs","ci"],"verdict":"approve"}',
  cy: '{"verdict":"approve","labels":["ci","docs"]}',
  di: "Looks good to me."
};

test("a structured vote compares canonical JSON", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODELS.openai, (view) => {
    const id = Object.keys(replies).find((name) => view.system.includes(`You are ${name}.`))!;
    return { text: replies[id]! };
  }, main);
  assert.equal(requests.length, 4);
  assert.deepEqual(result.winner, { verdict: "approve", labels: ["docs", "ci"] });
  assert.equal(result.decidedBy, "majority");
  assert.deepEqual({ ...result.counts }, {
    '{"labels":["docs","ci"],"verdict":"approve"}': 2,
    '{"labels":["ci","docs"],"verdict":"approve"}': 1
  });
  assert.deepEqual(result.failures.map((failure) => failure.agentId), ["di"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'winner: {"verdict":"approve","labels":["docs","ci"]} (majority)',
    'ada: {"labels":["docs","ci"],"verdict":"approve"}',
    'bo: {"labels":["docs","ci"],"verdict":"approve"}',
    'cy: {"labels":["ci","docs"],"verdict":"approve"}',
    "failed: di"
  ]);
});
