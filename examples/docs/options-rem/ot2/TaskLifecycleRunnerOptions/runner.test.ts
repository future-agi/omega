// runId reaches every hook; hooks run in order at the points they select; onEvent sees every event
// and an exception it throws is ignored; now is the clock for durations and deadlines, so a gate past
// its deadline is skipped and denies; a duplicate id or a gate at pre-solve throws at creation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./runner.ts";

test("what each runner option does", async () => {
  const result = await main();
  assert.deepEqual(result.seen, ["sum-run-1 verdict 2+3", "sum-run-1 verdict 2+3"]);
  assert.equal(result.first, true);
  assert.deepEqual(result.second, { allowed: false, evidence: ["hook deadline exceeded at 1000"] });
  assert.deepEqual(result.events, [
    "1 audit activated 0ms",
    "2 audit completed 250ms",
    "3 reviewer activated 0ms",
    "4 reviewer completed 250ms",
    "5 audit activated 0ms",
    "6 audit completed 250ms",
    "7 reviewer skipped 0ms"
  ]);
  assert.equal(result.recorded, 7, "a throwing onEvent does not stop events being recorded");
  assert.equal(result.duplicate, 'duplicate organ hook id: "audit"');
  assert.equal(
    result.gateTooEarly,
    'invalid organ hook "reviewer": gate hooks are only legal at certify/verdict, got: pre-solve'
  );
});
