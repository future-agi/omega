// With the default normalize these three answers are three different keys and the vote is a
// three-way tie. Keyed by first word, two of them are "approve": a majority.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRoutedReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./normalize.ts";

const replies: Record<string, string> = { ada: "Approve.", bo: "approve, with nits", cy: "Reject: no tests" };

test("normalize keys answers by their first word", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODELS.openai, (view) => {
    const id = Object.keys(replies).find((name) => view.system.includes(`You are ${name}.`))!;
    return { text: replies[id]! };
  }, main);
  assert.equal(result.winner, "Approve.");
  assert.equal(result.decidedBy, "majority");
  assert.deepEqual(result.votes.map((vote) => vote.key), ["approve", "approve", "reject"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'winner: "Approve." (majority)',
    'counts: {"approve":2,"reject":1}'
  ]);
});
