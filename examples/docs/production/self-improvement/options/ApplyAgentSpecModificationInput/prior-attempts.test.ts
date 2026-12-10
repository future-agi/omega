// priorAttempts: learning.promoteAfter holds a change until its Nth winning comparison.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAgentSpecModification } from "@omega/core";
import { main } from "./prior-attempts.ts";

test("a promoteAfter 3 change is held twice, ignores a loss, and applies on the third win", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { attempts } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "mon: gate promote, reject (1 of 3), tools search_kb",
    "tue: gate reject, reject (1 of 3), tools search_kb",
    "wed: gate promote, reject (2 of 3), tools search_kb",
    "thu: gate promote, promote (3 of 3), tools search_kb,search_faq_cache"
  ]);
  // Without the earlier attempts the same win is only the first one.
  const last = attempts[3]!;
  const alone = applyAgentSpecModification(last.rollback.priorSpec, last.proposal, {
    baseline: { q1: { passed: false } },
    candidate: { q1: { passed: true } }
  });
  assert.equal(alone.decision, "reject");
  assert.deepEqual(alone.passingRuns, { required: 3, counted: 1 });
});
