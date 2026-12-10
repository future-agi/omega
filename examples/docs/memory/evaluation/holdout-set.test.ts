// The held-out set has nine items in five categories; its corpus repeats the junk lessons and keeps
// the other tenant's two records apart; isolation questions are scored as negatives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./holdout-set.ts";

test("the held-out set's composition", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { dataset, byCategory } = await main();
  assert.equal(dataset.questions.length, 9);
  assert.deepEqual([...byCategory.keys()], ["graph-join", "policy-application", "supersession", "isolation", "junk-resistance"]);
  assert.deepEqual([...byCategory.get("supersession")!.requires], ["inference"]);
  assert.ok(dataset.questions.filter((question) => question.questionType === "isolation").every((question) => question.abstention === true));
  assert.equal(log.mock.calls[0]!.arguments[0], "omega-mem-holdout/v1: 9 items, 44 records");
});
