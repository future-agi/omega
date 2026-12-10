// No query: decay order. A query: the relevant old memory wins at the default weight 120. A tiny
// semanticWeight gives the ranking back to decay.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./embedder-and-query.ts";

test("the query's cosine re-ranks only when both embedder and query are given", async () => {
  assert.deepEqual(await main(), {
    noQuery: "There is cake in the break room.",
    withQuery: "The crash-loop runbook is in the ops wiki.",
    lowWeight: "There is cake in the break room."
  });
});
