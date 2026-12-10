// Formation: the default three roles, declared roles, a provider that bids the same for everyone
// (ties go to the first candidate), and a role-bidding model that prefers Cy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./roles.ts";

test("roles, emergenceProvider and roleBiddingModel decide who fills each role", async () => {
  const result = await main();
  // Only "gathers" in Ana's capabilities matches a default role; implementer and critic are ties, won by the first candidate.
  assert.deepEqual(result.defaults, ["ana=researcher", "ana=implementer", "ana=critic"]);
  assert.deepEqual(result.declared, ["ana=researcher", "cy=reviewer"]);
  assert.deepEqual(result.flat, ["ana=researcher", "ana=reviewer"], "a tie goes to the first candidate");
  assert.deepEqual(result.modelFormed, ["cy=researcher", "cy=reviewer"]);
});
