// RunBuildLoopOptions: a covering tool at a 0.5 success rate is routed to improve by default, to use
// with a lower threshold or when it has too few calls; compose and forge decisions carry the glue
// reference, gap reason, codegen reference and metadata; forging the gap turns the next decision to use.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./decide-then-build.ts";

test("thresholds, proposals and acting on a forge decision", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'fetch_log: 1/2 ok, ewma 354 ms, contexts ["checkout incident"]',
    "default: improve",
    "improvementThreshold 0.4: use",
    "minObservedInvocations 3: use",
    "compose: pipe:fetch_log|count_errors",
    "composeTool when one tool covers the need: null",
    'forge: reason=No incident tracker tool. ref=tools/open_incident.ts metadata={"ticket":"OPS-12"} ' +
      "verified=false",
    "forged: adopted=true",
    "next decision: use"
  ]);
});
