// signal stops the tree at once (no port starts after it aborts); budget.maxCalls, maxTokens and maxNodes stop it
// fail-closed and the result names the limit; usage counts every port call, on the root and on the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./control.ts";

test("signal and budget", async () => {
  const result = await main();
  assert.deepEqual(result.open, {
    verified: true, reason: null, usage: { calls: 14, tokens: 0, nodes: 5 }, rootUsage: { calls: 14, tokens: 0 }
  });
  assert.deepEqual(result.stopped, { result: "AbortError: the user pressed stop", solves: 2 });
  assert.deepEqual(result.fewCalls, {
    verified: false, reason: "tree budget spent: maxCalls 4", usage: { calls: 4, tokens: 0, nodes: 1 }, rootUsage: { calls: 4, tokens: 0 }
  });
  assert.equal(result.fewTokens.reason, "tree budget spent: maxTokens 250");
  assert.equal(result.fewTokens.usage.tokens, 300);
  assert.deepEqual(result.fewNodes, {
    verified: false, reason: "tree budget spent: maxNodes 3", usage: { calls: 5, tokens: 0, nodes: 1 }, rootUsage: { calls: 5, tokens: 0 }
  });
});
