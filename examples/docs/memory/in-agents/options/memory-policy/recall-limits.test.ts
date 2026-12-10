// topK caps the records the search returns; contextBudget keeps records while their estimated tokens
// fit, and reports the rest as omitted in the system prompt, even when none fits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { answer, MODEL } from "../../replies.ts";
import { main } from "./recall-limits.ts";

test("topK and contextBudget bound what recall puts in front of the model", async () => {
  // All four facts match. topK: 2 keeps two, so that run's recall first asks the model which to keep, and
  // the reply names the two that recall ranked highest. The other runs keep every match: no extra call.
  const select = replyExchange(MODEL, { id: "select", text: "[m1]\n[m2]" }, {
    userIncludes: ["Choose the 2 memories most useful for answering the question."]
  });
  const exchanges = [answer("01", "Check the rules first."), select, answer("02", "Check the rules first."), answer("03", "Check the rules first.")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.all.memoriesRecalled?.length, 4);
  assert.equal(result.topTwo.memoriesRecalled?.length, 2);
  assert.equal(result.budget.memoriesRecalled, undefined, "no record fits a 20-token budget");
  assert.doesNotMatch(requests[0]!.view.system, /Omitted memories/);
  assert.doesNotMatch(requests[2]!.view.system, /Omitted memories/);
  assert.match(requests[3]!.view.system, /Memory context:\nOmitted memories due to budget: 4$/);
});
