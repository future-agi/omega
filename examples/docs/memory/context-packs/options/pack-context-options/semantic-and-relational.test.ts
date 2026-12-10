// Decay alone puts the fresh, irrelevant memory first; a cosine or a graph proximity lifts the old,
// relevant one above it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./semantic-and-relational.ts";

test("semantic and relational inputs add to the decay score", async () => {
  const runbook = "The crash-loop runbook is in the wiki.";
  const cake = "There is cake in the break room.";
  assert.deepEqual(await main(), {
    decayOnly: [cake, runbook],
    semantic: [runbook, cake],
    relational: [runbook, cake]
  });
});
