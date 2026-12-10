// The keyless test `omega hub check` runs: pages are found by meaning, answers cite them, an unrelated
// question gets an honest "not covered", and a taken-down page is gone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ask, demo } from "./main.ts";
import { buildIndex, search, takeDown } from "./search.ts";

test("search ranks the page that matches the question first", () => {
  const index = buildIndex();
  assert.equal(search(index, "approval for an expense over $500")[0]?.id, "expenses");
  assert.equal(search(index, "flights and hotels for a trip")[0]?.id, "travel");
  assert.deepEqual(search(index, "dog photograph xylophone"), []);
});

test("the agent cites a page, refuses to guess and forgets a taken-down page", async () => {
  const index = buildIndex();
  assert.match(await ask(index, "How early do I book a flight?"), /\[travel\]$/);
  assert.match(await ask(index, "Can I bring my dog to the office?"), /does not cover that/);
  assert.equal(takeDown(index, "expenses"), true);
  assert.match(await ask(index, "Do I need approval for an expense of $800?"), /does not cover that/);
  assert.equal((await demo()).length, 9);
});
