// budgetDefaults merge under each process budget field by field; killOnExceeded: false records a
// pressure event instead of killing; maxWallMs is enforced by a timer as well as at recordSpend.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./budget-defaults.ts";

test("merged budgets, a non-fatal breach, and a wall limit enforced by a timer", async (t) => {
  const result = await main();
  t.after(() => rmSync(result.root, { recursive: true, force: true }));

  assert.deepEqual(result.tokens, { status: "killed", budget: { maxCostUsd: 1, maxTokens: 1000, maxWallMs: 50 } });
  assert.deepEqual(result.flagged, { status: "stopped", value: "kept running", pressure: 1 });
  assert.deepEqual(result.slowSilent, {
    status: "killed",
    error: "Agent process killed: wall-clock budget of 50 ms exceeded."
  }, "200 ms past a 50 ms wall budget: the timer kills it without any recordSpend");
});
