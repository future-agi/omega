// The keyless test `omega hub check` runs: an invented quote is refused, the retry with the real quote is
// verified, every facet ends with a verified claim and the report cites only verified ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import { scriptedModel } from "@omega/core/testing";
import { PAGES, checkClaim, investigate, planFacets, report } from "./main.ts";

test("the claim check reads the page, not the researcher", () => {
  const cost = PAGES[1]!;
  assert.equal(checkClaim(cost.url, "Battery buses cut running costs by 20 percent.", "20 percent").ok, false);
  assert.equal(checkClaim(cost.url, cost.text, "A battery bus costs 20 percent less to run than a diesel bus.").ok, true);
  assert.equal(checkClaim(cost.url, cost.text, "A battery bus costs 50 percent less to run.").ok, false);
});

test("one invented quote is refused and retried; the report holds verified claims only", async () => {
  const result = await investigate();
  assert.deepEqual(result.claims.filter((claim) => !claim.verified).map((claim) => claim.facet), ["cost"]);
  assert.deepEqual(result.accepted.sort(), ["cost", "fleet", "grid", "winter"]);
  assert.equal(report(result).length, 4);
  assert.ok(report(result).every((line) => /\[norhaven\.example\/\w+\]$/.test(line)));
});

test("a planner reply with prose around a code fence still parses", async () => {
  const model = scriptedModel({ id: "chatty", turns: ['Here is the plan:\n```json\n{"facets":[{"id":"fleet","question":"How many buses?"}]}\n```\nGood luck!'] });
  assert.deepEqual(await planFacets(model, "Should Norhaven electrify?"), [{ id: "fleet", question: "How many buses?" }]);
});

test("a numeric facet id from a live planner becomes a string", async () => {
  const model = scriptedModel({ id: "numbers", turns: ['{"facets":[{"id":1,"question":"How many buses?"}]}'] });
  assert.deepEqual(await planFacets(model, "q"), [{ id: "1", question: "How many buses?" }]);
});
