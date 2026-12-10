// A society that forms itself: bids assign roles (one candidate may win two), fitness rises over three
// generations as proposals move tasks to members who did them well, and a specialist is admitted only
// when its duty check passes when run; the refusal is recorded in the same ledger.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./forms-itself.ts";

export const EXPECTED = [
  "formed by 9 bids: profile=ana, fix-query=ben, load-test=ben",
  "generation 1: fitness 0.3333; moves: fix-query ben -> cy; weakest: ben",
  "specialist dee: admitted, decision promote",
  "specialist eve: refused, decision reject",
  "generation 2: fitness 0.6667; moves: load-test ben -> dee; weakest: ben",
  "generation 3: fitness 1; moves: none; weakest: ben"
];

test("roles by bids, rising fitness, and specialists admitted on executed proof", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { formed, fitness, ledger, registry, society } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(formed.plan.status, "formed");
  assert.equal(formed.bidsRequested, 9, "three candidates bid for each of three roles");
  assert.ok(fitness[0]! < fitness[1]! && fitness[1]! < fitness[2]!, "fitness rises every generation");
  assert.deepEqual(registry.list().map((entry) => entry.record.id), ["dee"], "only dee is persisted");
  assert.deepEqual(ledger.list().map((entry) => entry.decision.decision), ["promote", "reject"]);
  assert.equal(ledger.verifyChain().valid, true, "the decisions sit in a hash-chained ledger");
  assert.deepEqual(society.workflow.map((step) => step.memberId), ["ana", "cy", "dee"]);
});
