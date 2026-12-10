// A producer with the grader's id is a self-authored grade: rejected unless
// allowSelfAuthoredGrader. A command that declares benchmark-gold use is rejected unless
// allowBenchmarkGold; the private-data rule does not apply when nothing declares private data.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./evidence.ts";

test("each policy switch lets through only the evidence it names", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(result.strict, {
    decision: "reject codes=[self_authored_grader,benchmark_gold_used]",
    benchmarkGold: "fail",
    privateData: "not_applicable"
  });
  assert.deepEqual(result.selfGradingAllowed, {
    decision: "reject codes=[benchmark_gold_used]",
    benchmarkGold: "fail",
    privateData: "not_applicable"
  });
  assert.deepEqual(result.everythingAllowed, {
    decision: "promote codes=[]",
    benchmarkGold: "pass",
    privateData: "not_applicable"
  });
});
